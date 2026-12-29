/**
 * CASH FLOW — la caja central de efectivo físico del dueño (0133, 4/10/2026)
 * ============================================================================
 * Todo el efectivo que le LLEGA al dueño (los sobres de cada cierre de caja de
 * los locales, otros ingresos) y el que SACA (retiros, depósitos, y en la
 * parte 2 pagos a proveedores y gastos). La suma del libro es el saldo en mano.
 *
 * Reglas que protegen la plata (todas del lado del servidor):
 *   · Todo lo que mueve dinero pide `confirmado: true` (la pantalla confirma
 *     dos veces) y se graba en UNA transacción con la fila candada (`for
 *     update`): dos clics seguidos no controlan dos veces el mismo sobre ni
 *     sacan dos veces la misma plata.
 *   · Los sobres se controlan UNA vez (índice único vigente en la base). Si lo
 *     contado no coincide con lo enviado, la diferencia queda con su motivo y
 *     con el cajero que armó el sobre.
 *   · Nada se borra: se ANULA con motivo, quién y cuándo, y sigue a la vista.
 *   · NADA deja el efectivo en negativo, en ningún momento de la historia: ni
 *     un egreso (tampoco uno con fecha atrasada: se mira el efectivo de ESE
 *     día), ni deshacer un sobre o anular un ingreso que ya se gastó. Lo que
 *     está en sobres sin controlar no cuenta hasta controlarlo.
 *   · Lo que nace acá (pagos a proveedor, gastos) solo se anula acá: Gastos y
 *     Proveedores lo rechazan (ver `vinculo.ts`).
 *   · El arranque (fecha + saldo inicial) solo se cambia mientras no haya
 *     movimientos: después, la historia no se reescribe.
 *
 * La llave `gerencia.cashflow`: hasta el 9/11/2026 solo el superadmin; desde
 * entonces está en el catálogo y se tilda en el rol.
 */
import {
  BadRequestException, Body, ConflictException, Controller, Get, Inject, Injectable, Module, NotFoundException,
  Param, ParseIntPipe, Patch, Post, Put, Query,
} from '@nestjs/common';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { Auth, Permiso, type Sesion } from '../auth/auth.decoradores';
import { DRIZZLE, Database } from '../db/drizzle';
import {
  cajaSesiones, cashflowCaja, cashflowConceptos, cashflowConteos, cashflowMovimientos, cashflowSobres, gastoCategorias,
  gastos, proveedorImputaciones, proveedorPagos, proveedores, sucursales,
} from '../db/schema';
import { CajaModule, CajaService, DENOMINACIONES } from '../caja/caja.module';
import { TURNO_TARDE_DESDE } from '../inventario/inventario.service';
import { type EstadoTurno, estadoTurno } from './planilla';
import { armarConciliacion, consultarConciliacion } from './conciliacion';
import { cerrarHastaSql } from '../caja/plazo';
import { DescuentoFleteDto, ImputacionDto, NotaAplicadaDto, PagosModule, PagosProveedorService } from '../pagos/pagos.module';
import { GastosModule, GastosService } from '../gastos/gastos.module';
import type { OpcionesCashflow } from './vinculo';
import { esConceptoAdelanto, esConceptoCambio, esConceptoDeposito, esConceptoSueldo, exigirConcepto, exigirProveedor, medioAlProveedor } from './conceptos';
import { empleadoDelMovimiento } from '../personal/personal';
import {
  MarcaDto, PERMISO_CASHFLOW, cambiarUmbral, cuantasPendientes, listarCajas, marcarCaja, marcarDesdePantalla, resolverCaja, umbralControlar,
} from './a-controlar';

/** La puerta autorizada: el Cash Flow deshace en Pagos y Gastos lo que nació acá. */
const DESDE_CF: OpcionesCashflow = { desdeCashflow: true };


const ZONA = 'America/Argentina/Buenos_Aires';
const money = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100;
const MAX_IMPORTE = 100_000_000_000;
/** Un día que EXISTE ('2026-02-30' no): la forma y el calendario. */
const esDia = (v: unknown): v is string => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
/** 'AAAA-MM-DD' del instante en hora argentina. */
const diaAr = (d: Date) => d.toLocaleDateString('sv-SE', { timeZone: ZONA });
const hoyAr = () => diaAr(new Date());
/** Un día argentino, como rango sobre una columna timestamptz (usa el índice). */
const desdeDia = (col: string, p: string) => sql.raw(`${col} >= ('${p}'::date::timestamp at time zone '${ZONA}')`);
const hastaDia = (col: string, p: string) => sql.raw(`${col} < (('${p}'::date + 1)::timestamp at time zone '${ZONA}')`);
const esUnico = (e: any) => e?.code === '23505' || e?.cause?.code === '23505';
/** De dónde puede venir un movimiento, para filtrar los reportes (el saldo inicial no es un movimiento del período). */
const ORIGENES_REPORTE = ['sobre', 'concepto', 'pago_proveedor', 'gasto', 'conteo'];
const pesos = (n: number) => `$${money(n).toLocaleString('es-AR')}`;
const diaVisible = (p: string) => `${p.slice(8, 10)}/${p.slice(5, 7)}/${p.slice(0, 4)}`;
/**
 * El instante de un movimiento: hoy → ahora; un día anterior → el FINAL de ese
 * día (hora argentina, sin horario de verano): así lo que entró ese día ya
 * cuenta y lo que entró después no. El arranque va al COMIENZO de su día.
 */
/**
 * QUIÉN ES EL CAJERO DE UN TURNO: el que lo cerró (`cerrado_por`, 0229: se
 * elige al cerrar con PIN; los viejos, el que firmó el cierre por envío); si
 * no hay, el que abrió. Los joins van juntos (alias `cs` = caja_sesiones) y se leen
 * con `coalesce(uc.nombre, ua.nombre, '')`: Sobres y la planilla del día dicen
 * el mismo nombre.
 */
const CAJERO_DEL_TURNO = sql`
  left join usuarios ua on ua.id = cs.usuario_id
  left join usuarios uc on uc.id = cs.cerrado_por`;

const instanteDe = (dia: string) => (dia === hoyAr() ? new Date() : new Date(`${dia}T23:59:59-03:00`));
const inicioDelDia = (dia: string) => new Date(`${dia}T00:00:00-03:00`);

/**
 * Billetes por denominación (+ monedas y otros) → lo contado. La misma regla
 * para «Contar mi caja» y para el control a ciegas de un sobre.
 */
function contarBilletes(billetesIn: unknown, otrosIn: unknown) {
  const billetes: Record<string, number> = {};
  let suma = 0;
  if (billetesIn != null && (typeof billetesIn !== 'object' || Array.isArray(billetesIn))) throw new BadRequestException('Los billetes no tienen un formato válido.');
  for (const [d, n] of Object.entries((billetesIn as Record<string, unknown>) ?? {})) {
    const den = Number(d); const cant = Number(n);
    if (!(DENOMINACIONES as readonly number[]).includes(den)) throw new BadRequestException(`No existe el billete de $${d}.`);
    if (!Number.isInteger(cant) || cant < 0 || cant > 100000) throw new BadRequestException(`La cantidad de billetes de $${den.toLocaleString('es-AR')} no es válida.`);
    if (cant > 0) { billetes[String(den)] = cant; suma += den * cant; }
  }
  const otros = money(otrosIn ?? 0);
  if (otros < 0 || otros > MAX_IMPORTE) throw new BadRequestException('Las monedas y otros no son un importe válido.');
  return { billetes, otros, contado: money(suma + otros) };
}
/* Las reglas de los conceptos viven aparte: la caja de los locales usa las mismas (0192). */
export { esConceptoCambio, esConceptoDeposito } from './conceptos';

const TIPOS = ['ingreso', 'egreso'] as const;
const CLASES = ['gasto', 'movimiento'] as const;

/* ------------------------------ DTOs ------------------------------ */
class InicioDto {
  @IsString() fechaInicio!: string;
  @IsNumber() @Min(0) @Max(MAX_IMPORTE) saldoInicial!: number;
  @IsBoolean() confirmado!: boolean;
}
class ControlarSobreDto {
  /** Lo contado a mano. Si vienen `billetes`, manda la suma de los billetes (control a ciegas). */
  @IsOptional() @IsNumber() @Min(0) @Max(MAX_IMPORTE) contado?: number;
  @IsOptional() billetes?: Record<string, number>;
  @IsOptional() @IsNumber() @Min(0) @Max(MAX_IMPORTE) otros?: number;
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
  @IsBoolean() confirmado!: boolean;
  /** Con el tilde «Mandar a Cajas a controlar» (0145): el turno queda marcado en la misma transacción. */
  @IsOptional() @ValidateNested() @Type(() => MarcaDto) aControlar?: MarcaDto;
}
/** Marcar un turno desde una pantalla que ya registró su control (el control a mitad de turno). */
class MarcarCajaDto {
  @IsInt() cajaSesionId!: number;
  @IsOptional() @IsString() @MaxLength(300) nota?: string;
}
class ResolverCajaDto {
  @IsString() @MaxLength(500) resolucion!: string;
}
class UmbralDto {
  @IsNumber() @Min(0) @Max(100_000_000) umbral!: number;
}
class AnularDto {
  @IsString() @MaxLength(300) motivo!: string;
}
/** Un sobre que no corresponde: se resuelve con motivo, sin plata y sin faltante al cajero. */
class DescartarSobreDto {
  @IsString() @MaxLength(300) motivo!: string;
  @IsBoolean() confirmado!: boolean;
}
class ConceptoDto {
  @IsOptional() @IsString() @MaxLength(60) nombre?: string;
  @IsOptional() @IsIn(TIPOS as unknown as string[]) tipo?: 'ingreso' | 'egreso';
  @IsOptional() @IsIn(CLASES as unknown as string[]) clase?: 'gasto' | 'movimiento';
  @IsOptional() @IsInt() gastoCategoriaId?: number | null;
  @IsOptional() @IsBoolean() activo?: boolean;
  @IsOptional() @IsInt() @Min(0) @Max(100000) orden?: number;
  /** 0192: dónde se ofrece (al menos uno) y si la descripción es obligatoria. */
  @IsOptional() @IsBoolean() enCashflow?: boolean;
  @IsOptional() @IsBoolean() enCaja?: boolean;
  @IsOptional() @IsBoolean() pideDetalle?: boolean;
  /** 0226: el egreso se puede aplicar a un proveedor. */
  @IsOptional() @IsBoolean() aplicaProveedor?: boolean;
}
/** Una imputación del pago a proveedor: a qué factura (o gasto cargado) y cuánto. */
class ImputacionCfDto {
  @IsOptional() @IsInt() comprobanteId?: number;
  @IsOptional() @IsInt() gastoId?: number;
  @IsNumber() @Min(0.01) @Max(MAX_IMPORTE) importe!: number;
}
export class PagoProveedorDto {
  @IsInt() proveedorId!: number;
  @IsIn(['mercaderia', 'gastos']) destino!: 'mercaderia' | 'gastos';
  /** `transferencia` = efectivo por transferencia (0175): va siempre con `cambioPor`. */
  @IsIn(['efectivo', 'deposito', 'transferencia']) medio!: 'efectivo' | 'deposito' | 'transferencia';
  @IsOptional() @IsString() @MaxLength(80) cambioPor?: string;
  @IsNumber() @Min(0.01) @Max(MAX_IMPORTE) importe!: number;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ImputacionCfDto) imputaciones?: ImputacionCfDto[];
  @IsOptional() @IsString() @MaxLength(200) referencia?: string;
  @IsOptional() @IsString() @MaxLength(300) detalle?: string;
  @IsOptional() @IsString() fecha?: string;
  /** El egreso cargado desde «Sacar plata» con un concepto que se aplica a un proveedor (0226): queda con su concepto. */
  @IsOptional() @IsInt() conceptoId?: number;
  /**
   * DESDE EL ESTADO DE CUENTA DEL PROVEEDOR (11/12/2026, pedido del dueño: «asiento
   * el pago desde ahí y me olvido de darle salida en el Cash Flow»). El pago es el
   * mismo de esa pantalla —con sus fletes descontados, la parte que paga Coffit y
   * el aviso de pago repetido del día—; acá solo se suma el egreso de la caja central.
   */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => DescuentoFleteDto)
  fletes?: DescuentoFleteDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => NotaAplicadaDto)
  notas?: NotaAplicadaDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => ImputacionDto)
  parteCoffit?: ImputacionDto[];
  @IsOptional() @IsInt() cuentaCoffitId?: number;
  @IsOptional() @IsString() @MaxLength(80) cuentaCoffitAMano?: string;
  /** Avisar (409) si ya hay un pago igual hoy, como el pago del estado de cuenta; `confirmarDuplicado` es el «sí, es otro». */
  @IsOptional() @IsBoolean() controlarDuplicado?: boolean;
  @IsOptional() @IsBoolean() confirmarDuplicado?: boolean;
  @IsBoolean() confirmado!: boolean;
}
/** Un egreso ya cargado que se aplica a un proveedor: el importe y la fecha son los del egreso. */
class AplicarProveedorDto {
  @IsInt() proveedorId!: number;
  @IsIn(['mercaderia', 'gastos']) destino!: 'mercaderia' | 'gastos';
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ImputacionCfDto) imputaciones?: ImputacionCfDto[];
  @IsOptional() @IsString() @MaxLength(200) referencia?: string;
  @IsOptional() @IsString() @MaxLength(300) detalle?: string;
  @IsBoolean() confirmado!: boolean;
}
/** Las imputaciones del pago: solo las del destino elegido y con importe; nunca más que el pago. */
function imputacionesDe(dto: { destino: 'mercaderia' | 'gastos'; imputaciones?: ImputacionCfDto[] }, importe: number) {
  const imputaciones = (dto.imputaciones ?? []).map((i) => ({
    comprobanteId: dto.destino === 'mercaderia' ? i.comprobanteId : undefined,
    gastoId: dto.destino === 'gastos' ? i.gastoId : undefined,
    importe: money(i.importe),
  })).filter((i) => (i.comprobanteId || i.gastoId) && i.importe > 0);
  const aplicado = money(imputaciones.reduce((a, i) => a + i.importe, 0));
  if (aplicado > importe + 0.009) throw new BadRequestException(`Lo aplicado a documentos (${aplicado.toLocaleString('es-AR')}) supera el importe del pago (${importe.toLocaleString('es-AR')}).`);
  return imputaciones;
}
/** «Contar mi caja»: los billetes por denominación (+ monedas y otros) y si la diferencia se ajusta en el libro. */
class ConteoDto {
  @IsOptional() billetes?: Record<string, number>;
  @IsOptional() @IsNumber() @Min(0) @Max(MAX_IMPORTE) otros?: number;
  @IsOptional() @IsBoolean() ajustar?: boolean;
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
  /** Con sobres sin controlar, ajustar exige decir que esos sobres NO están en lo contado. */
  @IsOptional() @IsBoolean() sobresAparte?: boolean;
  @IsBoolean() confirmado!: boolean;
}
class MovimientoDto {
  @IsIn(TIPOS as unknown as string[]) tipo!: 'ingreso' | 'egreso';
  @IsInt() conceptoId!: number;
  @IsNumber() @Min(0) @Max(MAX_IMPORTE) importe!: number;
  @IsOptional() @IsString() fecha?: string;
  @IsOptional() @IsString() @MaxLength(300) detalle?: string;
  /** Efectivo por transferencia (0191): quién transfirió y a qué cuenta. Van juntos y solo en un egreso. */
  @IsOptional() @IsString() @MaxLength(80) cambioPor?: string;
  @IsOptional() @IsString() @MaxLength(120) cambioCuenta?: string;
  /** 0221: el empleado, obligatorio con un concepto de adelanto o de pago de sueldo. */
  @IsOptional() @IsInt() personalId?: number;
  /** El mes que se paga ('AAAA-MM'), obligatorio con un concepto de pago de sueldo. */
  @IsOptional() @IsString() sueldoMes?: string;
  /** Un depósito que fue a una cuenta nuestra y no a un proveedor (29/12/2026). */
  @IsOptional() @IsBoolean() aMiCuenta?: boolean;
  @IsBoolean() confirmado!: boolean;
}

@Injectable()
export class CashflowService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly pagos: PagosProveedorService,
    private readonly gastos: GastosService,
    private readonly cajas: CajaService,
  ) {}

  /** La caja (una sola fila) o null si todavía no arrancó. */
  private async caja(db: any = this.db) {
    const [c] = await db.select().from(cashflowCaja).limit(1);
    return c ?? null;
  }

  /** La suma del libro: ingresos − egresos vigentes. */
  private async saldo(db: any = this.db): Promise<number> {
    const [r] = await db.select({
      s: sql<number>`coalesce(sum(case when ${cashflowMovimientos.tipo} = 'ingreso' then ${cashflowMovimientos.importe} else -${cashflowMovimientos.importe} end), 0)`,
    }).from(cashflowMovimientos).where(isNull(cashflowMovimientos.anuladoEn));
    return money(r?.s);
  }

  /**
   * EL PISO DEL EFECTIVO (auditoría 5/10): lo MENOS que hubo en mano desde
   * `desde` en adelante, con el libro vigente (sin el movimiento `excluirId`,
   * cuando lo que se mide es anularlo). Un egreso atrasado o deshacer un
   * ingreso restan desde ese momento: si el piso no alcanza, algún día el
   * efectivo habría quedado en negativo. Una sola consulta (suma acumulada).
   */
  private async piso(db: any, desde: Date, excluirId?: number): Promise<{ minimo: number; dia: string }> {
    const r = await db.execute(sql`
      with b as (
        select id, fecha, sum(case when tipo = 'ingreso' then importe else -importe end) over (order by fecha, id) as s
        from cashflow_movimientos where anulado_en is null ${excluirId ? sql`and id <> ${excluirId}` : sql``}
      ),
      antes as (select s from b where fecha < ${desde} order by fecha desc, id desc limit 1),
      despues as (select s, fecha from b where fecha >= ${desde} order by s, fecha limit 1)
      select coalesce((select s from antes), 0) as antes, (select s from despues) as min, (select fecha from despues) as "fechaMin"`);
    const x: any = r.rows[0] ?? {};
    const antes = money(x.antes);
    if (x.min == null || antes <= money(x.min)) return { minimo: antes, dia: diaAr(desde) };
    return { minimo: money(x.min), dia: diaAr(new Date(x.fechaMin)) };
  }

  /**
   * Un EGRESO de `importe` con fecha `dia`: hoy alcanza con el saldo; atrasado
   * se mira el efectivo de ese día en adelante (lo que entró después no paga
   * para atrás). Corre con la caja candada.
   */
  private async exigirEfectivo(db: any, dia: string, instante: Date, importe: number, que: string) {
    if (dia === hoyAr()) {
      const saldo = await this.saldo(db);
      if (importe > saldo + 0.009) {
        throw new BadRequestException(`No hay tanto efectivo en mano: el saldo es ${pesos(saldo)} y ${que} es de ${pesos(importe)}. Lo que está en sobres sin controlar no cuenta hasta que lo controles.`);
      }
      return;
    }
    await this.exigirPiso(db, instante, importe, (falta, d) =>
      `Con fecha ${diaVisible(dia)} no alcanza el efectivo: el ${diaVisible(d)} la caja quedaría en −${pesos(falta)}. Lo que entró después no paga para atrás: poné la fecha real o una posterior.`);
  }

  /** Corta si sacar `menos` desde `desde` deja el efectivo en negativo algún día; `texto` arma el porqué. */
  private async exigirPiso(db: any, desde: Date, menos: number, texto: (falta: number, dia: string) => string, excluirId?: number) {
    const p = await this.piso(db, desde, excluirId);
    const queda = money(p.minimo - menos);
    if (queda < -0.009) throw new BadRequestException(texto(-queda, p.dia));
  }

  /** Los sobres de los locales cerrados desde el arranque que todavía nadie controló: plata en tránsito. */
  private async pendientes(db: any, fechaInicio: string) {
    const r = await db.execute(sql`
      select count(*)::int as n, coalesce(sum(cs.envio_efectivo), 0) as total
      from caja_sesiones cs
      where cs.estado = 'cerrada' and cs.envio_efectivo > 0
        and ${desdeDia('cs.cierre', fechaInicio)}
        and not exists (select 1 from cashflow_sobres s where s.caja_sesion_id = cs.id and s.anulado_en is null)`);
    const p: any = r.rows[0] ?? {};
    return { sobres: Number(p.n) || 0, total: money(p.total) };
  }

  /* ------------------------------ Arranque ------------------------------ */

  async inicio(dto: InicioDto, usuarioId: number | null) {
    if (dto.confirmado !== true) throw new BadRequestException('Confirmá el arranque.');
    if (!esDia(dto.fechaInicio)) throw new BadRequestException('La fecha de arranque tiene que ser un día válido (AAAA-MM-DD).');
    if (dto.fechaInicio > hoyAr()) throw new BadRequestException('La fecha de arranque no puede ser futura.');
    const saldo = money(dto.saldoInicial);
    await this.db.transaction(async (tx) => {
      const [actual] = await tx.select().from(cashflowCaja).limit(1).for('update');
      /* Con movimientos registrados (controles de sobres, egresos), la historia
       * no se reescribe: el saldo inicial es el punto de partida de todos ellos. */
      const [n] = await tx.select({ n: sql<number>`count(*)::int` }).from(cashflowMovimientos)
        .where(and(isNull(cashflowMovimientos.anuladoEn), sql`${cashflowMovimientos.origen} <> 'saldo_inicial'`));
      if (Number(n?.n) > 0) {
        throw new BadRequestException('Ya hay movimientos registrados: el arranque no se puede cambiar. Si hace falta corregir el efectivo en mano, registrá un ingreso o un egreso con su motivo.');
      }
      if (actual) {
        await tx.update(cashflowCaja).set({ fechaInicio: dto.fechaInicio, saldoInicial: saldo, abiertaEn: new Date(), abiertaPor: usuarioId })
          .where(eq(cashflowCaja.id, actual.id));
      } else {
        await tx.insert(cashflowCaja).values({ fechaInicio: dto.fechaInicio, saldoInicial: saldo, abiertaPor: usuarioId });
      }
      /* El saldo inicial es un movimiento más del libro: así la suma del libro ES el saldo. */
      await tx.update(cashflowMovimientos)
        .set({ anuladoEn: new Date(), anuladoPor: usuarioId, anuladoMotivo: 'Arranque cambiado' })
        .where(and(eq(cashflowMovimientos.origen, 'saldo_inicial'), isNull(cashflowMovimientos.anuladoEn)));
      await tx.insert(cashflowMovimientos).values({
        /* Al COMIENZO del día: lo que se registre con esa fecha va después. */
        fecha: inicioDelDia(dto.fechaInicio), tipo: 'ingreso', origen: 'saldo_inicial', importe: saldo,
        detalle: 'Saldo inicial (efectivo contado al arrancar)', usuarioId,
      });
    });
    /* Recién DESPUÉS de grabar: el resumen lee por otra conexión y dentro de
     * la transacción todavía no veía la caja (respondía «sin arrancar»). */
    return this.resumen();
  }

  /* ------------------------------ Resumen ------------------------------ */

  /**
   * Las cajas de los locales que pasaron su último día para cerrar (0214: el
   * día de cierre que fijó cada turno al abrir; la de todos los días, desde el
   * día siguiente al que abrió). Es un cierre olvidado: el sobre no llega.
   */
  private async cajasAbiertas() {
    const r = await this.db.execute(sql`
      select cs.id, cs.sucursal_id as "sucursalId", su.nombre as sucursal, cs.apertura, u.nombre as usuario,
        ${cerrarHastaSql('cs')}::text as "cerrarHasta",
        (${hoyAr()}::date - ${cerrarHastaSql('cs')})::int as "diasVencida"
      from caja_sesiones cs join sucursales su on su.id = cs.sucursal_id left join usuarios u on u.id = cs.usuario_id
      where cs.estado = 'abierta' and ${cerrarHastaSql('cs')} < ${hoyAr()}::date
      order by cs.apertura`);
    return r.rows;
  }

  /** Lo que sondea el banner del ERP cada tanto: liviano a propósito (una consulta chica). */
  async alertas() {
    return { cajasAbiertas: await this.cajasAbiertas() };
  }

  async resumen() {
    const caja = await this.caja();
    const abiertas = await this.cajasAbiertas();
    if (!caja) return { caja: null, cajasAbiertas: abiertas };

    const mes = hoyAr().slice(0, 7);
    const [[saldoRow], [mesRow], enTransito] = await Promise.all([
      this.db.select({
        s: sql<number>`coalesce(sum(case when ${cashflowMovimientos.tipo} = 'ingreso' then ${cashflowMovimientos.importe} else -${cashflowMovimientos.importe} end), 0)`,
      }).from(cashflowMovimientos).where(isNull(cashflowMovimientos.anuladoEn)),
      this.db.select({
        ingresos: sql<number>`coalesce(sum(${cashflowMovimientos.importe}) filter (where ${cashflowMovimientos.tipo} = 'ingreso' and ${cashflowMovimientos.origen} <> 'saldo_inicial'), 0)`,
        egresos: sql<number>`coalesce(sum(${cashflowMovimientos.importe}) filter (where ${cashflowMovimientos.tipo} = 'egreso'), 0)`,
      }).from(cashflowMovimientos).where(and(
        isNull(cashflowMovimientos.anuladoEn),
        desdeDia('fecha', `${mes}-01`),
      )),
      this.pendientes(this.db, caja.fechaInicio),
    ]);
    return {
      caja,
      saldo: money(saldoRow?.s),
      enTransito,
      mes: { periodo: mes, ingresos: money(mesRow?.ingresos), egresos: money(mesRow?.egresos) },
      cajasAbiertas: abiertas,
      ultimos: await this.movimientos({ limite: 8 }),
      conteos: await this.conteos(5),
      /** Turnos marcados para controlar, sin resolver (0145): el número de la pestaña. */
      aControlar: await cuantasPendientes(this.db),
    };
  }

  /* ------------------------------ Contar mi caja ------------------------------ */

  conteos(limite = 50) {
    return this.db.execute(sql`
      select c.id, c.fecha, c.billetes, c.otros, c.contado, c.esperado, c.diferencia, c.ajustado, c.motivo, c.en_transito as "enTransito", u.nombre as usuario
      from cashflow_conteos c left join usuarios u on u.id = c.usuario_id
      order by c.id desc limit ${Math.min(Math.max(Number(limite) || 50, 1), 500)}`).then((r) => r.rows.map((x: any) => ({
      ...x, otros: money(x.otros), contado: money(x.contado), esperado: money(x.esperado), diferencia: money(x.diferencia), enTransito: money(x.enTransito),
    })));
  }

  /**
   * «CONTAR MI CAJA»: lo contado (billetes + monedas/otros) contra el saldo del
   * libro. El conteo queda siempre; si hay diferencia y se pide ajustar, el
   * ajuste es un movimiento del libro (ingreso si sobró, egreso si faltó) con
   * su motivo, para que el saldo vuelva a ser lo que hay en la mano.
   */
  async contar(dto: ConteoDto, usuarioId: number | null) {
    if (dto.confirmado !== true) throw new BadRequestException('Confirmá el conteo.');
    const { billetes, otros, contado } = contarBilletes(dto.billetes, dto.otros);
    const motivo = String(dto.motivo ?? '').trim();
    return this.db.transaction(async (tx) => {
      const [caja] = await tx.select().from(cashflowCaja).limit(1).for('update');
      if (!caja) throw new BadRequestException('Primero arrancá el Cash Flow con la fecha y el saldo inicial.');
      const [esperado, pend] = await Promise.all([this.saldo(tx), this.pendientes(tx, caja.fechaInicio)]);
      const diferencia = money(contado - esperado);
      const hayDif = Math.abs(diferencia) > 0.009;
      const ajustar = hayDif && dto.ajustar === true;
      if (ajustar) {
        if (!motivo) throw new BadRequestException(`Contaste ${pesos(contado)} y el libro dice ${pesos(esperado)}: para ajustar, escribí el motivo de la diferencia.`);
        /* Un conteo en $0 no ajusta: vaciar la caja es un egreso con su concepto, no un error de conteo. */
        if (contado <= 0) throw new BadRequestException('Contaste $0: no se ajusta la caja a cero con un conteo. Si sacaste la plata, registralo como egreso con su concepto.');
        /* LA TRAMPA DE LA AUDITORÍA: un sobre sin controlar en el cajón se cuenta
         * como «sobrante»; ajustado, al controlarlo la plata entra dos veces. */
        if (pend.sobres > 0 && dto.sobresAparte !== true) {
          throw new BadRequestException(`Tenés ${pend.sobres} sobre${pend.sobres === 1 ? '' : 's'} sin controlar por ${pesos(pend.total)}. Controlalos primero, o confirmá que NO están en lo que contaste: si no, esa plata entraría dos veces.`);
        }
      }
      const [c] = await tx.insert(cashflowConteos).values({
        billetes, otros, contado, esperado, diferencia, ajustado: ajustar, motivo, usuarioId, enTransito: pend.total,
      }).returning();
      if (ajustar) {
        await tx.insert(cashflowMovimientos).values({
          tipo: diferencia > 0 ? 'ingreso' : 'egreso', origen: 'conteo', importe: money(Math.abs(diferencia)), conteoId: c.id, usuarioId,
          detalle: `Ajuste por conteo: contado ${pesos(contado)}, el libro decía ${pesos(esperado)} · ${motivo}`,
        });
      }
      return { ok: true, conteoId: c.id, contado, esperado, diferencia, ajustado: ajustar, enTransito: pend, saldo: await this.saldo(tx) };
    });
  }

  /* ------------------------------ Reporte ------------------------------ */

  /**
   * El período en números: saldo al inicio y al fin, ingresos/egresos por
   * concepto, los sobres por sucursal, las diferencias por cajero y la serie
   * por día / semana / mes. Todo sale del libro y de los sobres: no hay
   * tablas resumen que puedan quedar viejas.
   */
  async reporte(q: { desde?: string; hasta?: string; tipo?: string; origen?: string; conceptoId?: string | number; sucursalId?: string | number }) {
    const caja = await this.caja();
    const hoy = hoyAr();
    const desde = esDia(q.desde) ? q.desde : `${hoy.slice(0, 7)}-01`;
    const hasta = esDia(q.hasta) ? q.hasta : hoy;
    if (hasta < desde) throw new BadRequestException('«Hasta» es anterior a «desde».');
    const dias = Math.round((Date.parse(`${hasta}T12:00:00Z`) - Date.parse(`${desde}T12:00:00Z`)) / 86_400_000) + 1;
    if (dias > 1100) throw new BadRequestException('El período puede ser de hasta 3 años.');
    const paso = dias <= 45 ? 'day' : dias <= 200 ? 'week' : 'month';
    if (!caja) return { caja: null, desde, hasta };
    /*
     * FILTROS (9/10/2026, pedido del dueño): ingresos o egresos, de dónde vino
     * (sobres, conceptos, pagos a proveedor, gastos, conteos), un concepto y un
     * local (este, solo para los sobres). Alcanzan a los totales, la serie y el
     * «Por concepto». El efectivo al inicio y al fin es de la caja ENTERA: con
     * filtros no se recorta (la pantalla lo dice), y los bloques de sobres solo
     * aplican cuando el filtro puede incluir sobres.
     */
    const tipo = (TIPOS as readonly string[]).includes(String(q.tipo)) ? String(q.tipo) : '';
    const origen = ORIGENES_REPORTE.includes(String(q.origen)) ? String(q.origen) : '';
    const conceptoId = Number.isInteger(Number(q.conceptoId)) && Number(q.conceptoId) > 0 ? Number(q.conceptoId) : 0;
    const sucursalId = Number.isInteger(Number(q.sucursalId)) && Number(q.sucursalId) > 0 ? Number(q.sucursalId) : 0;
    const filtrado = !!(tipo || origen || conceptoId || sucursalId);
    const filtro = sql.join([
      sql`true`,
      ...(tipo ? [sql`m.tipo = ${tipo}`] : []),
      ...(origen ? [sql`m.origen = ${origen}`] : []),
      ...(conceptoId ? [sql`m.concepto_id = ${conceptoId}`] : []),
      ...(sucursalId ? [sql`exists (select 1 from cashflow_sobres fs join caja_sesiones fcs on fcs.id = fs.caja_sesion_id where fs.id = m.sobre_id and fcs.sucursal_id = ${sucursalId})`] : []),
    ], sql` and `);
    const conSobres = tipo !== 'egreso' && !conceptoId && (!origen || origen === 'sobre');
    const sucSobres = sucursalId ? sql`and cs.sucursal_id = ${sucursalId}` : sql``;
    const vivo = sql`m.anulado_en is null`;
    const [antes, periodo, porConcepto, serie, sobresSuc, cajeros] = await Promise.all([
      this.db.execute(sql`select coalesce(sum(case when m.tipo = 'ingreso' then m.importe else -m.importe end), 0) as s
        from cashflow_movimientos m where ${vivo} and m.fecha < ('${sql.raw(desde)}'::date::timestamp at time zone '${sql.raw(ZONA)}')`),
      this.db.execute(sql`select
          coalesce(sum(m.importe) filter (where m.tipo = 'ingreso' and m.origen <> 'saldo_inicial'), 0) as ingresos,
          coalesce(sum(m.importe) filter (where m.tipo = 'ingreso' and m.origen = 'saldo_inicial'), 0) as "saldoInicial",
          coalesce(sum(m.importe) filter (where m.tipo = 'egreso'), 0) as egresos,
          count(*) filter (where m.origen <> 'saldo_inicial')::int as movimientos
        from cashflow_movimientos m where ${vivo} and ${filtro} and ${desdeDia('m.fecha', desde)} and ${hastaDia('m.fecha', hasta)}`),
      this.db.execute(sql`select m.tipo, m.origen, coalesce(c.nombre, '') as concepto,
          coalesce(sum(m.importe), 0) as importe, count(*)::int as cantidad
        from cashflow_movimientos m left join cashflow_conceptos c on c.id = m.concepto_id
        where ${vivo} and ${filtro} and m.origen <> 'saldo_inicial' and ${desdeDia('m.fecha', desde)} and ${hastaDia('m.fecha', hasta)}
        group by 1, 2, 3 order by 1, 4 desc`),
      this.db.execute(sql`select to_char(date_trunc('${sql.raw(paso)}', m.fecha at time zone '${sql.raw(ZONA)}'), 'YYYY-MM-DD') as periodo,
          coalesce(sum(m.importe) filter (where m.tipo = 'ingreso' and m.origen <> 'saldo_inicial'), 0) as ingresos,
          coalesce(sum(m.importe) filter (where m.tipo = 'egreso'), 0) as egresos
        from cashflow_movimientos m
        where ${vivo} and ${filtro} and ${desdeDia('m.fecha', desde)} and ${hastaDia('m.fecha', hasta)}
        group by 1 order by 1`),
      this.db.execute(sql`select su.id as "sucursalId", su.nombre as sucursal,
          count(*)::int as sobres, count(s.id)::int as controlados,
          count(*) filter (where s.descartado)::int as descartados,
          coalesce(sum(cs.envio_efectivo) filter (where s.descartado), 0) as "descartadoImporte",
          coalesce(sum(cs.envio_efectivo) filter (where s.descartado is not true), 0) as enviado,
          coalesce(sum(s.contado), 0) as contado, coalesce(sum(s.diferencia), 0) as diferencia
        from caja_sesiones cs join sucursales su on su.id = cs.sucursal_id
        left join cashflow_sobres s on s.caja_sesion_id = cs.id and s.anulado_en is null
        where ${conSobres ? sql`true` : sql`false`} and cs.estado = 'cerrada' and cs.envio_efectivo > 0 and ${desdeDia('cs.cierre', caja.fechaInicio)}
          and ${desdeDia('cs.cierre', desde)} and ${hastaDia('cs.cierre', hasta)} ${sucSobres}
        group by 1, 2 order by 2`),
      this.db.execute(sql`select coalesce(uc.id, ua.id) as "usuarioId", coalesce(uc.nombre, ua.nombre, 'Sin cajero') as cajero,
          count(*)::int as sobres, count(*) filter (where abs(s.diferencia) > 0.009)::int as "conDiferencia",
          coalesce(sum(s.diferencia), 0) as diferencia,
          coalesce(sum(s.diferencia) filter (where s.diferencia < 0), 0) as faltantes,
          coalesce(sum(s.diferencia) filter (where s.diferencia > 0), 0) as sobrantes
        from cashflow_sobres s join caja_sesiones cs on cs.id = s.caja_sesion_id
        left join usuarios ua on ua.id = cs.usuario_id
        left join usuarios uc on uc.id = cs.cerrado_por
        where ${conSobres ? sql`true` : sql`false`} and s.anulado_en is null and not s.descartado and ${desdeDia('cs.cierre', desde)} and ${hastaDia('cs.cierre', hasta)} ${sucSobres}
        group by 1, 2 order by 5 asc`),
    ]);
    const p: any = periodo.rows[0] ?? {};
    const saldoInicio = money((antes.rows[0] as any)?.s);
    const ingresos = money(p.ingresos); const egresos = money(p.egresos); const saldoInicial = money(p.saldoInicial);
    return {
      caja, desde, hasta, paso: paso === 'day' ? 'dia' : paso === 'week' ? 'semana' : 'mes', filtrado, conSobres,
      saldoInicio, saldoInicial, ingresos, egresos, movimientos: Number(p.movimientos) || 0,
      saldoFin: money(saldoInicio + saldoInicial + ingresos - egresos),
      porConcepto: porConcepto.rows.map((x: any) => ({ ...x, importe: money(x.importe) })),
      serie: serie.rows.map((x: any) => ({ periodo: x.periodo, ingresos: money(x.ingresos), egresos: money(x.egresos) })),
      sobresPorSucursal: sobresSuc.rows.map((x: any) => ({ ...x, enviado: money(x.enviado), contado: money(x.contado), diferencia: money(x.diferencia), descartadoImporte: money(x.descartadoImporte) })),
      porCajero: cajeros.rows.map((x: any) => ({ ...x, diferencia: money(x.diferencia), faltantes: money(x.faltantes), sobrantes: money(x.sobrantes) })),
    };
  }

  /**
   * CONCILIACIÓN DE EFECTIVO de un mes (4/11/2026): de lo cobrado en efectivo
   * a lo contado en el Cash Flow, turno por turno. Ver `conciliacion.ts`.
   * El mes en curso llega hasta hoy.
   */
  async conciliacion(q: { mes?: string; sucursalId?: string | number }) {
    const hoy = hoyAr();
    const mes = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(q.mes)) ? String(q.mes) : hoy.slice(0, 7);
    if (mes > hoy.slice(0, 7)) throw new BadRequestException('Ese mes todavía no empezó.');
    const desde = `${mes}-01`;
    const [a, m] = mes.split('-').map(Number);
    const finMes = new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10);
    const enCurso = finMes >= hoy;
    const hasta = enCurso ? hoy : finMes;
    const sucursalId = Number.isInteger(Number(q.sucursalId)) && Number(q.sucursalId) > 0 ? Number(q.sucursalId) : 0;
    const [caja, datos] = await Promise.all([this.caja(), consultarConciliacion(this.db, desde, hasta, sucursalId, CAJERO_DEL_TURNO)]);
    const fechaInicio = caja?.fechaInicio ?? null;
    return {
      mes, desde, hasta, enCurso, sucursalId: sucursalId || null, cashflowDesde: fechaInicio,
      ...armarConciliacion(datos.turnos, fechaInicio, datos.ventasMes),
      detalle: datos.detalleMov,
      sinCaja: datos.sinCaja,
    };
  }

  /* ------------------------------ Sobres ------------------------------ */

  /**
   * Los sobres desde el arranque: pendientes (sin control vigente) o
   * controlados. El cajero es quien CERRÓ (firma el control de cierre); si no
   * hay, quien abrió. «Pagos del local» son los egresos en efectivo de ese
   * turno (pagos a proveedor, gastos, retiros): informativos, no restan de la
   * caja central porque esa plata nunca llegó al sobre.
   */
  async sobres(q: { estado?: string; desde?: string; hasta?: string; sucursalId?: string; cajaSesionId?: number }) {
    const caja = await this.caja();
    if (!caja) return [];
    const estado = q.estado === 'controlados' ? 'controlados' : 'pendientes';
    const cond: any[] = [
      sql`cs.estado = 'cerrada' and cs.envio_efectivo > 0`,
      desdeDia('cs.cierre', caja.fechaInicio),
      estado === 'controlados' ? sql`s.id is not null` : sql`s.id is null`,
    ];
    if (esDia(q.desde)) cond.push(desdeDia('cs.cierre', q.desde));
    if (esDia(q.hasta)) cond.push(hastaDia('cs.cierre', q.hasta));
    const suc = Number(q.sucursalId);
    if (Number.isInteger(suc) && suc > 0) cond.push(sql`cs.sucursal_id = ${suc}`);
    if (q.cajaSesionId) cond.push(sql`cs.id = ${q.cajaSesionId}`);
    const r = await this.db.execute(sql`
      select cs.id as "cajaSesionId", cs.sucursal_id as "sucursalId", su.nombre as sucursal, cs.cierre, cs.apertura,
        cs.envio_efectivo as enviado, cs.billetes_envio as "billetesEnvio", cs.fondo_queda as "fondoQueda",
        cs.declarado_efectivo as "contadoCajero", cs.sistema_efectivo as "esperadoCajero", cs.diferencia as "diferenciaCajero",
        coalesce(uc.nombre, ua.nombre, '') as cajero,
        s.id as "sobreId", s.contado, s.diferencia, s.motivo, s.controlado_en as "controladoEn", up.nombre as "controladoPor",
        s.descartado, s.billetes as "billetesContados", s.otros as "otrosContados",
        coalesce(pl.total, 0) as "pagosLocal", coalesce(pl.detalle, '[]'::json) as "pagosLocalDetalle"
      from caja_sesiones cs
      join sucursales su on su.id = cs.sucursal_id
      ${CAJERO_DEL_TURNO}
      left join cashflow_sobres s on s.caja_sesion_id = cs.id and s.anulado_en is null
      left join usuarios up on up.id = s.controlado_por
      left join lateral (
        select sum(cm.importe) as total,
          json_agg(json_build_object('motivo', cm.motivo, 'importe', cm.importe) order by cm.id) as detalle
        from caja_movimientos cm where cm.caja_sesion_id = cs.id and cm.tipo = 'egreso' and cm.anulado_en is null
      ) pl on true
      where ${sql.join(cond, sql` and `)}
      order by cs.cierre desc
      limit 300`);
    return r.rows.map((x: any) => ({
      ...x,
      enviado: money(x.enviado), contado: x.contado == null ? null : money(x.contado), otrosContados: money(x.otrosContados),
      diferencia: x.diferencia == null ? null : money(x.diferencia), pagosLocal: money(x.pagosLocal),
    }));
  }

  /**
   * LA PLANILLA DEL DÍA (19/10/2026, pedido del dueño): cada local activo con
   * sus turnos de caja de ese día y en qué quedó cada uno (`estadoTurno`). Un
   * local sin turno ese día figura «sin caja». Un turno abierto de un día
   * anterior aparece también en los días siguientes, hasta hoy: es justo el
   * que hay que ver. El de VARIOS días (0212) aparece en todos los que abarcó,
   * también ya cerrado: esos días el local no figura «sin caja». Dos consultas
   * (locales y turnos), sin N+1.
   */
  async planilla(diaIn?: string) {
    const hoy = hoyAr();
    const dia = esDia(diaIn) ? diaIn : hoy;
    if (dia > hoy) throw new BadRequestException('La planilla es de hoy para atrás.');
    const [caja, sucs, r] = await Promise.all([
      this.caja(),
      this.db.select({ id: sucursales.id, nombre: sucursales.nombre }).from(sucursales)
        .where(eq(sucursales.activa, true)).orderBy(asc(sucursales.nombre)),
      this.db.execute(sql`
        select cs.id, cs.sucursal_id as "sucursalId", cs.estado, cs.apertura, cs.cierre,
          (cs.apertura at time zone ${ZONA})::date::text as "aperturaDia",
          (cs.cierre at time zone ${ZONA})::date::text as "cierreDia",
          (cs.cerrar_hasta is not null) as programada, ${cerrarHastaSql('cs')}::text as "cerrarHasta",
          extract(hour from cs.apertura at time zone ${ZONA}) < ${TURNO_TARDE_DESDE} as manana,
          coalesce(cs.envio_efectivo, 0) as envio, cs.fondo_queda as "fondoQueda", cs.diferencia as "diferenciaCajero",
          coalesce(uc.nombre, ua.nombre, '') as cajero,
          s.id as "sobreId", s.contado, s.diferencia as "diferenciaSobre", coalesce(s.descartado, false) as descartado,
          s.controlado_en as "controladoEn",
          exists (select 1 from cajas_a_controlar ac where ac.caja_sesion_id = cs.id and ac.resuelta_en is null) as "aControlar",
          (select json_build_object('hora', cc.fecha, 'contado', cc.contado_efectivo, 'diferencia', cc.diferencia, 'quien', coalesce(uq.nombre, ''))
             from caja_controles cc left join usuarios uq on uq.id = cc.usuario_id
             where cc.caja_sesion_id = cs.id and cc.arqueo_dia and (cc.fecha at time zone ${ZONA})::date = ${dia}::date
             order by cc.fecha desc limit 1) as "arqueoDia"
        from caja_sesiones cs
        ${CAJERO_DEL_TURNO}
        left join cashflow_sobres s on s.caja_sesion_id = cs.id and s.anulado_en is null
        where (${desdeDia('cs.apertura', dia)} and ${hastaDia('cs.apertura', dia)})
          or (cs.estado = 'abierta' and ${hastaDia('cs.apertura', dia)})
          or (cs.cerrar_hasta is not null and ${hastaDia('cs.apertura', dia)} and ${desdeDia('cs.cierre', dia)})
        order by cs.apertura`),
    ]);
    const fechaInicio = caja?.fechaInicio ?? null;
    /* Instantes en ISO: el formato de la base («2026-10-18 08:05:00-03») no lo lee cualquier navegador de celular. */
    const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
    const turnosDe = new Map<number, any[]>();
    const abiertasHoy: any[] = [];
    for (const x of r.rows as any[]) {
      const envio = money(x.envio);
      const t = {
        id: Number(x.id), estado: estadoTurno({ ...x, envio }, fechaInicio),
        turno: x.manana ? 'mañana' : 'tarde', apertura: iso(x.apertura), cierre: iso(x.cierre),
        /** Abierta desde un día anterior: el día que abrió. */
        deOtroDia: x.aperturaDia !== dia ? x.aperturaDia : null,
        /** De un local con días de cierre (0214): abarca todos los días hasta que se cierra. */
        programada: !!x.programada,
        cerrarHasta: x.cerrarHasta,
        /** Abierta y ese día ya había pasado su último día para cerrar: el cierre olvidado. */
        vencida: x.estado === 'abierta' && x.cerrarHasta < dia,
        cajero: x.cajero, envio, fondoQueda: x.fondoQueda == null ? null : money(x.fondoQueda),
        diferenciaCajero: x.estado === 'cerrada' ? money(x.diferenciaCajero) : null,
        contado: x.contado == null ? null : money(x.contado),
        diferenciaSobre: x.diferenciaSobre == null ? null : money(x.diferenciaSobre),
        controladoEn: iso(x.controladoEn), aControlar: !!x.aControlar,
        /** El arqueo de la noche de ese día, si la caja no cerraba ese día (18/11/2026). */
        arqueoDia: x.arqueoDia
          ? { hora: iso(x.arqueoDia.hora), contado: money(x.arqueoDia.contado), diferencia: money(x.arqueoDia.diferencia), quien: x.arqueoDia.quien }
          : null,
      };
      const l = turnosDe.get(Number(x.sucursalId));
      if (l) l.push(t); else turnosDe.set(Number(x.sucursalId), [t]);
      if (dia === hoy && x.estado === 'abierta') abiertasHoy.push(t);
    }
    await this.efectivoAhora(abiertasHoy);
    const locales = sucs.map((su) => ({ ...su, turnos: turnosDe.get(su.id) ?? [] }));
    const todos = locales.flatMap((l) => l.turnos);
    const cuenta = (e: EstadoTurno) => todos.filter((t) => t.estado === e);
    const sinRendir = cuenta('sin_rendir');
    return {
      dia, hoy, cashflowDesde: fechaInicio, locales,
      resumen: {
        abiertas: cuenta('abierta').length,
        /** De esas, las que pasaron su último día para cerrar: el cierre olvidado. */
        olvidadas: cuenta('abierta').filter((t) => t.vencida).length,
        sinRendir: sinRendir.length, sinRendirTotal: money(sinRendir.reduce((a, t) => a + t.envio, 0)),
        rendidas: cuenta('rendida').length + cuenta('no_corresponde').length,
        sinCaja: locales.filter((l) => !l.turnos.length).length,
        /** Hoy: el efectivo que tendría que haber en las cajas abiertas (sin los sobres, que van aparte). */
        efectivoEnLocales: dia === hoy ? money(abiertasHoy.reduce((a, t) => a + (t.ahora?.esperado ?? 0), 0)) : null,
      },
    };
  }

  /**
   * LO QUE TIENE QUE HABER AHORA EN CADA CAJA ABIERTA (26/11/2026, pedido del
   * dueño: «hay cajas que hacen cierre una vez por semana, ¿dónde veo lo que
   * tienen en efectivo en el momento?»). Es el MISMO «efectivo esperado» del
   * arqueo del turno (fondo + cobrado en efectivo + ingresos − egresos), sacado
   * de `CajaService.arqueo` para que los dos números no puedan diferir. Al lado,
   * lo que contaron en el último arqueo de la noche, si hubo. Solo se mira: no
   * mueve el Cash Flow. Solo hoy: el «ahora» de un día pasado no existe.
   */
  private async efectivoAhora(turnos: any[]) {
    if (!turnos.length) return;
    const ids = turnos.map((t) => t.id);
    const [arqueos, ultimos] = await Promise.all([
      Promise.all(ids.map((id) => this.cajas.arqueo(id))),
      this.db.execute(sql`
        select distinct on (cc.caja_sesion_id) cc.caja_sesion_id as id, cc.fecha, cc.contado_efectivo as contado, coalesce(u.nombre, '') as quien
          from caja_controles cc left join usuarios u on u.id = cc.usuario_id
         where cc.arqueo_dia and cc.caja_sesion_id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})
         order by cc.caja_sesion_id, cc.fecha desc`),
    ]);
    const ultimoDe = new Map((ultimos.rows as any[]).map((x) => [Number(x.id), x]));
    turnos.forEach((t, i) => {
      const u = ultimoDe.get(t.id);
      t.ahora = {
        esperado: money(arqueos[i].esperadoEfectivo ?? 0),
        ultimoArqueo: u ? { fecha: new Date(u.fecha).toISOString(), contado: money(u.contado), quien: u.quien } : null,
      };
    });
  }

  /**
   * El turno que se resuelve, candado y validado: existe, cerró por envío con
   * efectivo, es posterior al arranque y nadie lo resolvió todavía. Es la misma
   * puerta para controlarlo y para marcarlo «no corresponde».
   */
  private async sobreParaResolver(tx: any, cajaSesionId: number) {
    const caja = await this.caja(tx);
    if (!caja) throw new BadRequestException('Primero arrancá el Cash Flow con la fecha y el saldo inicial.');
    const [cs] = await tx.select({
      id: cajaSesiones.id, estado: cajaSesiones.estado, cierre: cajaSesiones.cierre, envio: cajaSesiones.envioEfectivo,
      sucursalId: cajaSesiones.sucursalId,
    }).from(cajaSesiones).where(eq(cajaSesiones.id, cajaSesionId)).limit(1).for('update');
    if (!cs) throw new NotFoundException('Ese turno de caja no existe.');
    if (cs.estado !== 'cerrada' || cs.envio == null || !cs.cierre) throw new BadRequestException('Ese turno no tiene un sobre: no se cerró por envío.');
    if (money(cs.envio) <= 0) throw new BadRequestException('Ese cierre no envió efectivo: no hay sobre que controlar.');
    if (diaAr(cs.cierre) < caja.fechaInicio) throw new BadRequestException(`Ese sobre es anterior al arranque del Cash Flow (${diaVisible(caja.fechaInicio)}).`);
    const [ya] = await tx.select({ id: cashflowSobres.id }).from(cashflowSobres)
      .where(and(eq(cashflowSobres.cajaSesionId, cajaSesionId), isNull(cashflowSobres.anuladoEn))).limit(1);
    if (ya) throw new ConflictException('Ese sobre ya está resuelto (controlado o «no corresponde»). Si hay que corregirlo, deshacelo con su motivo.');
    const [su] = await tx.select({ nombre: sucursales.nombre }).from(sucursales).where(eq(sucursales.id, cs.sucursalId)).limit(1);
    return { cs, enviado: money(cs.envio), sucursal: su?.nombre ?? '' };
  }

  async controlar(cajaSesionId: number, dto: ControlarSobreDto, usuarioId: number | null) {
    if (dto.confirmado !== true) throw new BadRequestException('Confirmá el control del sobre.');
    /* A CIEGAS, billete por billete (auditoría 5/10): si vienen billetes, lo
     * contado es su suma — el número que mande la pantalla no manda. */
    const porBilletes = dto.billetes != null;
    if (!porBilletes && dto.contado == null) throw new BadRequestException('Contá el sobre: cargá los billetes.');
    const conteo = porBilletes ? contarBilletes(dto.billetes, dto.otros) : { billetes: {}, otros: 0, contado: money(dto.contado) };
    const motivo = String(dto.motivo ?? '').trim();
    try {
      return await this.db.transaction(async (tx) => {
        const { cs, enviado, sucursal } = await this.sobreParaResolver(tx, cajaSesionId);
        const contado = conteo.contado;
        const diferencia = money(contado - enviado);
        if (contado <= 0) throw new BadRequestException('Contaste $0: si el sobre no llegó o ya estaba en tu saldo inicial, usá «No corresponde».');
        if (Math.abs(diferencia) > 0.009 && !motivo) {
          throw new BadRequestException(`Contaste ${pesos(contado)} y el sobre dice ${pesos(enviado)}: escribí el motivo de la diferencia.`);
        }
        const [s] = await tx.insert(cashflowSobres).values({
          cajaSesionId, enviado, contado, diferencia, motivo, controladoPor: usuarioId, billetes: conteo.billetes, otros: conteo.otros,
        }).returning();
        await tx.insert(cashflowMovimientos).values({
          tipo: 'ingreso', origen: 'sobre', importe: contado, sobreId: s.id, usuarioId,
          detalle: `Sobre ${sucursal} · cierre ${diaVisible(diaAr(cs.cierre!))}`,
        });
        if (dto.aControlar) await marcarCaja(tx, { cajaSesionId, origen: 'sobre', nota: dto.aControlar.nota, usuarioId });
        return { ok: true, sobreId: s.id, enviado, contado, diferencia, saldo: await this.saldo(tx) };
      });
    } catch (e) {
      if (esUnico(e)) throw new ConflictException('Ese sobre ya está controlado.');
      throw e;
    }
  }

  /**
   * «NO CORRESPONDE» (auditoría 5/10): un sobre que no va a entrar a la caja
   * — ya estaba contado en el saldo inicial, se perdió (con su denuncia), es un
   * duplicado. Sale de «en tránsito» con su motivo, SIN plata y SIN cargarle un
   * faltante al cajero (no entra en las diferencias por cajero). Se deshace
   * como cualquier control.
   */
  async descartarSobre(cajaSesionId: number, dto: DescartarSobreDto, usuarioId: number | null) {
    if (dto.confirmado !== true) throw new BadRequestException('Confirmá que el sobre no corresponde.');
    const motivo = String(dto.motivo ?? '').trim();
    if (motivo.length < 5) throw new BadRequestException('Escribí por qué el sobre no corresponde (por ejemplo: «ya estaba en el saldo inicial»).');
    try {
      return await this.db.transaction(async (tx) => {
        const { enviado } = await this.sobreParaResolver(tx, cajaSesionId);
        const [s] = await tx.insert(cashflowSobres).values({
          cajaSesionId, enviado, contado: 0, diferencia: 0, motivo, controladoPor: usuarioId, descartado: true,
        }).returning();
        return { ok: true, sobreId: s.id, saldo: await this.saldo(tx) };
      });
    } catch (e) {
      if (esUnico(e)) throw new ConflictException('Ese sobre ya está resuelto.');
      throw e;
    }
  }

  async anularSobre(id: number, dto: AnularDto, usuarioId: number | null) {
    const motivo = String(dto.motivo ?? '').trim();
    if (!motivo) throw new BadRequestException('Escribí por qué se deshace el control.');
    return this.db.transaction(async (tx) => {
      /* El candado de la caja primero (el mismo de los egresos): deshacer y sacar a la vez no se cruzan. */
      await tx.select({ id: cashflowCaja.id }).from(cashflowCaja).limit(1).for('update');
      const [s] = await tx.select().from(cashflowSobres).where(eq(cashflowSobres.id, id)).limit(1).for('update');
      if (!s) throw new NotFoundException('Ese control no existe.');
      if (s.anuladoEn) throw new BadRequestException('Ese control ya estaba deshecho.');
      const [mov] = await tx.select({ id: cashflowMovimientos.id, fecha: cashflowMovimientos.fecha }).from(cashflowMovimientos)
        .where(and(eq(cashflowMovimientos.sobreId, id), isNull(cashflowMovimientos.anuladoEn))).limit(1);
      /* Si esa plata ya se gastó, deshacerlo dejaría el efectivo en negativo. */
      if (mov) {
        await this.exigirPiso(tx, mov.fecha, 0, (falta, dia) =>
          `Ese sobre ya se usó: deshacer su control deja el efectivo en −${pesos(falta)} (el ${diaVisible(dia)}). Si el conteo estuvo mal, corregí la diferencia con «Contar mi caja».`, mov.id);
      }
      const ahora = new Date();
      await tx.update(cashflowSobres).set({ anuladoEn: ahora, anuladoPor: usuarioId, anuladoMotivo: motivo }).where(eq(cashflowSobres.id, id));
      if (mov) {
        await tx.update(cashflowMovimientos).set({ anuladoEn: ahora, anuladoPor: usuarioId, anuladoMotivo: `Control del sobre deshecho: ${motivo}` })
          .where(eq(cashflowMovimientos.id, mov.id));
      }
      return { ok: true, saldo: await this.saldo(tx) };
    });
  }

  /* ------------------------------ Conceptos ------------------------------ */

  async conceptos() {
    const filas = await this.db.select({
      id: cashflowConceptos.id, nombre: cashflowConceptos.nombre, tipo: cashflowConceptos.tipo, clase: cashflowConceptos.clase,
      gastoCategoriaId: cashflowConceptos.gastoCategoriaId, activo: cashflowConceptos.activo, orden: cashflowConceptos.orden,
      gastoCategoria: gastoCategorias.nombre,
      enCashflow: cashflowConceptos.enCashflow, enCaja: cashflowConceptos.enCaja, pideDetalle: cashflowConceptos.pideDetalle,
      aplicaProveedor: cashflowConceptos.aplicaProveedor,
      usos: sql<number>`(select count(*)::int from cashflow_movimientos m where m.concepto_id = ${cashflowConceptos.id})`,
      usosCaja: sql<number>`(select count(*)::int from caja_movimientos m where m.concepto_id = ${cashflowConceptos.id})`,
    }).from(cashflowConceptos)
      .leftJoin(gastoCategorias, eq(gastoCategorias.id, cashflowConceptos.gastoCategoriaId))
      .orderBy(asc(cashflowConceptos.tipo), asc(cashflowConceptos.orden), asc(cashflowConceptos.nombre));
    /* El de adelanto de sueldo pide el empleado (0221); el de pago de sueldo, también el mes: la pantalla lo sabe por acá. */
    return filas.map((c) => ({ ...c, esAdelanto: esConceptoAdelanto(c), esSueldo: esConceptoSueldo(c) }));
  }

  private async validarConcepto(dto: ConceptoDto, actual?: any) {
    const nombre = String(dto.nombre ?? actual?.nombre ?? '').trim().replace(/\s+/g, ' ');
    if (!nombre) throw new BadRequestException('El concepto necesita un nombre.');
    const tipo = dto.tipo ?? actual?.tipo;
    if (!TIPOS.includes(tipo)) throw new BadRequestException('El tipo es ingreso o egreso.');
    const clase = dto.clase ?? actual?.clase ?? 'movimiento';
    if (clase === 'gasto' && tipo !== 'egreso') throw new BadRequestException('Un concepto de gasto es siempre un egreso.');
    let gastoCategoriaId: number | null = dto.gastoCategoriaId === undefined ? (actual?.gastoCategoriaId ?? null) : dto.gastoCategoriaId;
    if (clase !== 'gasto') gastoCategoriaId = null;
    if (gastoCategoriaId != null) {
      const [cat] = await this.db.select({ id: gastoCategorias.id }).from(gastoCategorias).where(eq(gastoCategorias.id, gastoCategoriaId)).limit(1);
      if (!cat) throw new BadRequestException('Esa categoría de gasto no existe.');
    }
    /* Dónde se ofrece (0192): la misma lista sirve al Cash Flow y a la caja de los locales. */
    const enCashflow = dto.enCashflow ?? actual?.enCashflow ?? true;
    const enCaja = dto.enCaja ?? actual?.enCaja ?? true;
    if (!enCashflow && !enCaja) throw new BadRequestException('El concepto tiene que usarse en algún lado: en el Cash Flow, en la caja de los locales o en los dos.');
    if (enCaja && esConceptoCambio(nombre)) throw new BadRequestException('Un cambio por efectivo por transferencia se usa solo en el Cash Flow (pide quién y a qué cuenta).');
    /* Se aplica a un proveedor (0226): solo un egreso que es movimiento de plata (un gasto ya va a Gastos). */
    const aplicaProveedor = dto.aplicaProveedor ?? actual?.aplicaProveedor ?? false;
    if (aplicaProveedor && (tipo !== 'egreso' || clase !== 'movimiento')) {
      throw new BadRequestException('Solo un egreso que es movimiento de plata se aplica a un proveedor: un gasto ya se carga en Gastos.');
    }
    if (aplicaProveedor && esConceptoCambio(nombre)) throw new BadRequestException('El efectivo por transferencia ya tiene su propia forma de ir a un proveedor («Le transfirió a un proveedor»).');
    return {
      nombre, tipo, clase, gastoCategoriaId, activo: dto.activo ?? actual?.activo ?? true, orden: dto.orden ?? actual?.orden ?? 0,
      enCashflow, enCaja, pideDetalle: dto.pideDetalle ?? actual?.pideDetalle ?? false, aplicaProveedor,
    };
  }

  async crearConcepto(dto: ConceptoDto) {
    const v = await this.validarConcepto(dto);
    try {
      const [c] = await this.db.insert(cashflowConceptos).values(v).returning();
      return c;
    } catch (e) {
      if (esUnico(e)) throw new ConflictException(`Ya hay un concepto llamado «${v.nombre}».`);
      throw e;
    }
  }

  async editarConcepto(id: number, dto: ConceptoDto) {
    const [actual] = await this.db.select().from(cashflowConceptos).where(eq(cashflowConceptos.id, id)).limit(1);
    if (!actual) throw new NotFoundException('Ese concepto no existe.');
    const v = await this.validarConcepto(dto, actual);
    /* Con movimientos registrados el tipo no cambia: un egreso no se vuelve ingreso por detrás. */
    if (v.tipo !== actual.tipo || v.clase !== actual.clase) {
      /* Usado en el Cash Flow o en la caja de un local (0192): cualquiera de los dos lo traba. */
      const r = await this.db.execute(sql`select (select count(*) from cashflow_movimientos where concepto_id = ${id})
        + (select count(*) from caja_movimientos where concepto_id = ${id}) as n`);
      if (Number((r.rows[0] as any)?.n) > 0) throw new BadRequestException('Ese concepto ya tiene movimientos: no se le cambia el tipo ni la clase. Desactivalo y creá otro.');
    }
    try {
      const [c] = await this.db.update(cashflowConceptos).set(v).where(eq(cashflowConceptos.id, id)).returning();
      return c;
    } catch (e) {
      if (esUnico(e)) throw new ConflictException(`Ya hay un concepto llamado «${v.nombre}».`);
      throw e;
    }
  }

  /* ------------------------------ Movimientos ------------------------------ */

  async movimientos(q: { desde?: string; hasta?: string; tipo?: string; origen?: string; conceptoId?: string | number; sucursalId?: string | number; anulados?: string; limite?: number; fechaDe?: string; cambio?: string }) {
    const cond: any[] = [];
    if (q.anulados !== '1') cond.push(sql`m.anulado_en is null`);
    /*
     * DOS FECHAS DISTINTAS (9/10/2026, pedido del dueño): la del movimiento es
     * cuándo entró a tu caja (un sobre: el día que lo controlaste); la de la
     * CAJA es el cierre del turno del local. Con `fechaDe=caja` el rango mira el
     * cierre del turno, y entonces solo hay sobres: «los sobres del 7».
     */
    const porCaja = q.fechaDe === 'caja';
    const col = porCaja ? 'cs.cierre' : 'm.fecha';
    if (porCaja) cond.push(sql`m.sobre_id is not null`);
    if (esDia(q.desde)) cond.push(desdeDia(col, q.desde));
    if (esDia(q.hasta)) cond.push(hastaDia(col, q.hasta));
    if (q.tipo && (TIPOS as readonly string[]).includes(q.tipo)) cond.push(sql`m.tipo = ${q.tipo}`);
    if (q.origen) cond.push(sql`m.origen = ${String(q.origen)}`);
    /* Solo lo que salió como efectivo por transferencia (0191). */
    if (q.cambio === '1') cond.push(sql`m.cambio_por is not null`);
    const cid = Number(q.conceptoId);
    if (Number.isInteger(cid) && cid > 0) cond.push(sql`m.concepto_id = ${cid}`);
    const suc = Number(q.sucursalId);
    if (Number.isInteger(suc) && suc > 0) cond.push(sql`cs.sucursal_id = ${suc}`);
    const limite = Math.min(Math.max(Number(q.limite) || 500, 1), 2000);
    const r = await this.db.execute(sql`
      select m.id, m.fecha, m.tipo, m.origen, m.importe, m.detalle, m.concepto_id as "conceptoId", c.nombre as concepto, c.aplica_proveedor as "aplicaProveedor",
        m.sobre_id as "sobreId", s.caja_sesion_id as "cajaSesionId", su.nombre as sucursal, s.diferencia as "sobreDiferencia", cs.cierre as "cierreCaja",
        m.pago_id as "pagoId", m.gasto_id as "gastoId", u.nombre as usuario,
        pr.nombre as proveedor, pp.medio, coalesce(m.cambio_por, pp.cambio_por) as "cambioPor", m.cambio_cuenta as "cambioCuenta", pp.referencia, pp.aplicado as "pagoAplicado", g.descripcion as "gastoDescripcion", gc.nombre as "gastoCategoria",
        m.anulado_en as "anuladoEn", m.anulado_motivo as "anuladoMotivo", ua.nombre as "anuladoPor"
      from cashflow_movimientos m
      left join cashflow_conceptos c on c.id = m.concepto_id
      left join proveedor_pagos pp on pp.id = m.pago_id
      left join proveedores pr on pr.id = pp.proveedor_id
      left join gastos g on g.id = m.gasto_id
      left join gasto_categorias gc on gc.id = g.categoria_id
      left join cashflow_sobres s on s.id = m.sobre_id
      left join caja_sesiones cs on cs.id = s.caja_sesion_id
      left join sucursales su on su.id = cs.sucursal_id
      left join usuarios u on u.id = m.usuario_id
      left join usuarios ua on ua.id = m.anulado_por
      ${cond.length ? sql`where ${sql.join(cond, sql` and `)}` : sql``}
      order by ${porCaja ? sql`cs.cierre desc, m.id desc` : sql`m.fecha desc, m.id desc`}
      limit ${limite}`);
    return r.rows.map((x: any) => ({ ...x, importe: money(x.importe), sobreDiferencia: x.sobreDiferencia == null ? null : money(x.sobreDiferencia) }));
  }

  async crearMovimiento(dto: MovimientoDto, sesion: Sesion) {
    const usuarioId = sesion?.usuarioId ?? null;
    if (dto.confirmado !== true) throw new BadRequestException('Confirmá el movimiento.');
    const importe = money(dto.importe);
    if (importe <= 0) throw new BadRequestException('El importe tiene que ser mayor a cero.');
    const fecha = dto.fecha ?? hoyAr();
    if (!esDia(fecha)) throw new BadRequestException('La fecha tiene que ser un día válido.');
    if (fecha > hoyAr()) throw new BadRequestException('La fecha no puede ser futura.');
    /*
     * EFECTIVO POR TRANSFERENCIA (0191, pedido del dueño): el efectivo se le da
     * a alguien y esa persona transfiere (a tu cuenta, o para pagar un gasto).
     * Para la caja es un egreso de efectivo como cualquier otro; queda quién
     * hizo la transferencia y a qué cuenta fue. Un pago a proveedor así va por
     * «Pagar a un proveedor» (`pagarProveedor`), que lo deja en su cuenta.
     */
    const cambioPor = String(dto.cambioPor ?? '').trim();
    const cambioCuenta = String(dto.cambioCuenta ?? '').trim();
    const esCambio = !!(cambioPor || cambioCuenta);
    if (esCambio) {
      if (dto.tipo !== 'egreso') throw new BadRequestException('El efectivo por transferencia es una salida de plata.');
      if (!cambioPor) throw new BadRequestException('Escribí quién hizo la transferencia (a quién le diste el efectivo).');
      if (!cambioCuenta) throw new BadRequestException('Escribí a qué cuenta transfirió (por ejemplo, tu cuenta del banco).');
    }
    return this.db.transaction(async (tx) => {
      /* El candado es la fila de la caja: dos egresos a la vez no pueden pasar
       * los dos el control del saldo. */
      const [caja] = await tx.select().from(cashflowCaja).limit(1).for('update');
      if (!caja) throw new BadRequestException('Primero arrancá el Cash Flow con la fecha y el saldo inicial.');
      if (fecha < caja.fechaInicio) throw new BadRequestException(`La fecha es anterior al arranque del Cash Flow (${caja.fechaInicio}).`);
      const [c] = await tx.select().from(cashflowConceptos).where(eq(cashflowConceptos.id, dto.conceptoId)).limit(1);
      if (!c) throw new NotFoundException('Ese concepto no existe.');
      if (!c.enCashflow) throw new BadRequestException(`«${c.nombre}» es solo para la caja de los locales: elegí otro concepto.`);
      const escrito = exigirConcepto(c, dto.tipo, dto.detalle);
      exigirProveedor(c, dto.aMiCuenta);
      const { personalId, detalle, sueldoMes } = await empleadoDelMovimiento(tx, c, dto.personalId, escrito, dto.sueldoMes);
      const esGasto = c.clase === 'gasto';
      /* Un depósito es el efectivo que llevás vos al banco: no es la transferencia de otro. */
      if (esCambio && esConceptoDeposito(c.nombre)) throw new BadRequestException(`«${c.nombre}» es un depósito: sale en efectivo. Para un cambio por transferencia elegí otro concepto.`);
      if (!esCambio && c.tipo === 'egreso' && esConceptoCambio(c.nombre)) throw new BadRequestException(`«${c.nombre}» es un cambio: escribí quién hizo la transferencia y a qué cuenta.`);
      const instante = instanteDe(fecha);
      if (dto.tipo === 'egreso') await this.exigirEfectivo(tx, fecha, instante, importe, 'el egreso');
      const [m] = await tx.insert(cashflowMovimientos).values({
        fecha: instante,
        tipo: dto.tipo, origen: esGasto ? 'gasto' : 'concepto', importe, conceptoId: c.id, detalle, personalId, sueldoMes, usuarioId,
        cambioPor: esCambio ? cambioPor : null, cambioCuenta: esCambio ? cambioCuenta : null,
      }).returning();
      /*
       * EL CONCEPTO DE GASTO CREA EL GASTO EN GASTOS (decisión del dueño): sin
       * factura (recibo, letra X, sin IVA), con su rubro, pagado en el acto en
       * efectivo. Así aparece en rentabilidad y no se carga dos veces. Si el
       * alta del gasto falla, esta transacción se deshace y el egreso no queda.
       * Por cambio (0191) el gasto queda pagado por transferencia, con quién la hizo.
       */
      if (esGasto) {
        const g: any = await this.gastos.crear({
          fecha, tipoDoc: 'recibo', letra: 'X', categoriaId: c.gastoCategoriaId!, descripcion: detalle || c.nombre,
          condicionPago: 'contado', neto: importe, iva: 0, observaciones: 'Registrado desde Cash Flow (efectivo del dueño)',
          usuarioId: usuarioId ?? undefined,
          pagoInmediato: esCambio
            ? { importe, medio: 'transferencia', fecha, cambioPor, referencia: `A ${cambioCuenta}` }
            : { importe, medio: 'efectivo', fecha },
        } as any, sesion, { desdeCashflow: true });
        const [imp] = await tx.select({ pagoId: proveedorImputaciones.pagoId }).from(proveedorImputaciones)
          .where(eq(proveedorImputaciones.gastoId, g.id)).limit(1);
        await tx.update(cashflowMovimientos).set({ gastoId: g.id, pagoId: imp?.pagoId ?? null }).where(eq(cashflowMovimientos.id, m.id));
      }
      return { ok: true, id: m.id, saldo: await this.saldo(tx) };
    });
  }

  /* ------------------------------ Pago a proveedor ------------------------------ */

  /**
   * Los proveedores (no hay baja lógica en la tabla), para elegir a quién se le
   * paga. `deudaGastos` (21/11/2026): lo que se les debe en gastos cargados —
   * la misma regla que los pendientes que se tildan al pagar—, para ofrecer los
   * proveedores de gastos en «Sacar plata» con su deuda a la vista.
   * `aFavorGastos`: lo que ya se le pagó para gastos y todavía no se aplicó a
   * ninguno (pagos a cuenta): antes de pagarle de nuevo, hay que verlo.
   * Las subconsultas nombran `"proveedores"."id"` literal: con la columna de
   * drizzle sale sin la tabla y se compara contra el id del gasto.
   */
  async proveedoresActivos() {
    const filas = await this.db.select({
      id: proveedores.id, nombre: proveedores.nombre, proveeMercaderia: proveedores.proveeMercaderia, proveeGastos: proveedores.proveeGastos,
      deudaGastos: sql<number>`(select coalesce(sum(g.total - g.pagado), 0) from gastos g
        where g.proveedor_id = "proveedores"."id" and g.estado <> 'anulado' and g.total - g.pagado > 0.009)`,
      aFavorGastos: sql<number>`(select coalesce(sum(pp.importe - pp.aplicado), 0) from proveedor_pagos pp
        where pp.proveedor_id = "proveedores"."id" and pp.estado = 'activo' and pp.destino = 'gastos' and pp.importe - pp.aplicado > 0.009)`,
    }).from(proveedores).orderBy(asc(proveedores.nombre));
    return filas.map((p) => ({ ...p, deudaGastos: money(Number(p.deudaGastos)), aFavorGastos: money(Number(p.aFavorGastos)) }));
  }

  /** Las facturas (o los gastos cargados) de ese proveedor que todavía deben plata: lo que se tilda al pagar. */
  pendientesDe(proveedorId: number, destino?: string) {
    return this.pagos.documentosPendientes(proveedorId, destino === 'gastos' ? 'gastos' : 'mercaderia');
  }

  gastoCategorias() {
    return this.db.select({ id: gastoCategorias.id, nombre: gastoCategorias.nombre, tipo: gastoCategorias.tipo })
      .from(gastoCategorias).where(eq(gastoCategorias.activa, true)).orderBy(asc(gastoCategorias.orden), asc(gastoCategorias.nombre));
  }

  /**
   * EL PAGO A PROVEEDOR SALE DE LA CAJA CENTRAL. Es el MISMO pago de siempre
   * (`pagos.crear`: queda en la cuenta del proveedor, aplicado a las facturas
   * tildadas, con su medio efectivo o depósito), más el egreso en el libro.
   * No lleva turno de caja: la plata sale de la mano del dueño, no del cajón
   * de un local. Un depósito también resta: es efectivo que se lleva al banco.
   */
  async pagarProveedor(dto: PagoProveedorDto, sesion: Sesion) {
    if (dto.confirmado !== true) throw new BadRequestException('Confirmá el pago.');
    const importe = money(dto.importe);
    if (importe <= 0) throw new BadRequestException('El importe tiene que ser mayor a cero.');
    const fecha = dto.fecha ?? hoyAr();
    if (!esDia(fecha)) throw new BadRequestException('La fecha tiene que ser un día válido.');
    if (fecha > hoyAr()) throw new BadRequestException('La fecha no puede ser futura.');
    const imputaciones = imputacionesDe(dto, importe);
    const prov = await this.proveedor(dto.proveedorId);
    const usuarioId = sesion?.usuarioId ?? null;
    const detalle = String(dto.detalle ?? '').trim();
    /* Efectivo por transferencia (0175): sale efectivo y el proveedor recibe la transferencia de quien hizo el cambio. */
    const cambioPor = String(dto.cambioPor ?? '').trim();
    if (dto.medio === 'transferencia' && !cambioPor) throw new BadRequestException('Escribí quién hizo la transferencia (a quién le diste el efectivo).');
    if (dto.medio !== 'transferencia' && cambioPor) throw new BadRequestException('Quién hizo el cambio va solo con «Efectivo por transferencia».');
    return this.db.transaction(async (tx) => {
      const [caja] = await tx.select().from(cashflowCaja).limit(1).for('update');
      if (!caja) throw new BadRequestException('Primero arrancá el Cash Flow con la fecha y el saldo inicial.');
      if (fecha < caja.fechaInicio) throw new BadRequestException(`La fecha es anterior al arranque del Cash Flow (${caja.fechaInicio}).`);
      /* El egreso cargado desde «Sacar plata» se queda con su concepto (16/10/2026; desde 0226, cualquiera que se aplique a un proveedor). */
      if (dto.conceptoId != null) {
        const [c] = await tx.select().from(cashflowConceptos).where(eq(cashflowConceptos.id, dto.conceptoId)).limit(1);
        if (!c || c.tipo !== 'egreso' || !c.activo || !c.enCashflow || !c.aplicaProveedor) {
          throw new BadRequestException('Ese concepto no se aplica a un proveedor: tildalo en Configuración › Conceptos o elegí otro.');
        }
        const medio = medioAlProveedor(c.nombre);
        if (dto.medio !== medio) throw new BadRequestException(`«${c.nombre}» se le paga al proveedor ${medio === 'deposito' ? 'como depósito' : 'en efectivo'}.`);
      }
      const instante = instanteDe(fecha);
      await this.exigirEfectivo(tx, fecha, instante, importe, 'el pago');
      const [m] = await tx.insert(cashflowMovimientos).values({
        fecha: instante, conceptoId: dto.conceptoId ?? null,
        tipo: 'egreso', origen: 'pago_proveedor', importe, usuarioId, cambioPor: cambioPor || null,
        detalle: `Pago a ${prov.nombre} (${dto.medio === 'deposito' ? 'depósito' : cambioPor ? `efectivo por transferencia · ${cambioPor}` : 'efectivo'})${detalle ? ` · ${detalle}` : ''}`,
      }).returning();
      /* El pago de siempre. Si falla, esta transacción se deshace y el egreso no queda. */
      const pago = await this.crearPago(prov, {
        ...dto, importe, fecha, detalle, imputaciones, cambioPor,
        extra: {
          fletes: dto.fletes?.length ? dto.fletes : undefined,
          notas: dto.notas?.length ? dto.notas : undefined,
          parteCoffit: dto.parteCoffit?.length ? dto.parteCoffit : undefined,
          cuentaCoffitId: dto.cuentaCoffitId, cuentaCoffitAMano: dto.cuentaCoffitAMano,
          confirmarDuplicado: dto.confirmarDuplicado,
        },
        controlarDuplicado: dto.controlarDuplicado === true,
      }, sesion);
      await tx.update(cashflowMovimientos).set({ pagoId: pago.id }).where(eq(cashflowMovimientos.id, m.id));
      return { ok: true, id: m.id, pagoId: pago.id, saldo: await this.saldo(tx) };
    });
  }

  private async proveedor(id: number) {
    const [prov] = await this.db.select({ id: proveedores.id, nombre: proveedores.nombre }).from(proveedores).where(eq(proveedores.id, id)).limit(1);
    if (!prov) throw new NotFoundException('Ese proveedor no existe.');
    return prov;
  }

  /** El pago de siempre (`pagos.crear`): queda en la cuenta del proveedor, aplicado a lo tildado. */
  private crearPago(prov: { id: number }, p: {
    destino: 'mercaderia' | 'gastos'; medio: 'efectivo' | 'deposito' | 'transferencia'; importe: number; fecha: string;
    referencia?: string; detalle: string; imputaciones: ReturnType<typeof imputacionesDe>; cambioPor?: string;
    /** Lo que trae el pago del estado de cuenta (fletes, parte de Coffit, «sí, es otro pago»). */
    extra?: Record<string, unknown>; controlarDuplicado?: boolean;
  }, sesion: Sesion): Promise<any> {
    return this.pagos.crear({
      proveedorId: prov.id, destino: p.destino, importe: p.importe, medio: p.medio, fecha: p.fecha,
      referencia: String(p.referencia ?? '').trim() || undefined,
      concepto: `Cash Flow${p.detalle ? `: ${p.detalle}` : ''}`,
      usuarioId: sesion?.usuarioId ?? undefined,
      imputaciones: p.imputaciones.length ? p.imputaciones : undefined,
      cambioPor: p.cambioPor || undefined,
      ...(p.extra ?? {}),
    } as any, sesion.sucursalId, true, false, { controlarDuplicado: p.controlarDuplicado === true });
  }

  /**
   * UN EGRESO YA CARGADO SE APLICA A UN PROVEEDOR (16/10/2026 el depósito;
   * desde 0226 todo concepto tildado «se aplica a un proveedor»). La plata ya
   * salió de la caja: no se vuelve a sacar. Se crea el pago (depósito o
   * efectivo según el concepto, con el importe y el día del egreso, aplicado a
   * lo tildado; lo que sobra queda a cuenta) y el egreso pasa a ser ese pago:
   * anularlo después lo desaplica y lo anula en la cuenta del proveedor.
   */
  async aplicarAProveedor(id: number, dto: AplicarProveedorDto, sesion: Sesion) {
    if (dto.confirmado !== true) throw new BadRequestException('Confirmá el pago.');
    const prov = await this.proveedor(dto.proveedorId);
    const detalle = String(dto.detalle ?? '').trim();
    return this.db.transaction(async (tx) => {
      await tx.select({ id: cashflowCaja.id }).from(cashflowCaja).limit(1).for('update');
      const [m] = await tx.select().from(cashflowMovimientos).where(eq(cashflowMovimientos.id, id)).limit(1).for('update');
      if (!m) throw new NotFoundException('Ese movimiento no existe.');
      if (m.anuladoEn) throw new BadRequestException('Ese movimiento está anulado.');
      if (m.origen !== 'concepto' || m.tipo !== 'egreso' || !m.conceptoId) throw new BadRequestException('Ese movimiento ya no es un egreso suelto: actualizá la pantalla.');
      const [c] = await tx.select({ nombre: cashflowConceptos.nombre, aplicaProveedor: cashflowConceptos.aplicaProveedor })
        .from(cashflowConceptos).where(eq(cashflowConceptos.id, m.conceptoId)).limit(1);
      if (!c?.aplicaProveedor) throw new BadRequestException('Ese concepto no se aplica a un proveedor: tildalo en Configuración › Conceptos.');
      const medio = medioAlProveedor(c.nombre);
      const importe = money(m.importe);
      const imputaciones = imputacionesDe(dto, importe);
      const pago = await this.crearPago(prov, { ...dto, medio, importe, fecha: diaAr(m.fecha), detalle, imputaciones }, sesion);
      await tx.update(cashflowMovimientos).set({
        origen: 'pago_proveedor', pagoId: pago.id,
        detalle: [`Pago a ${prov.nombre} (${medio === 'deposito' ? 'depósito' : 'efectivo'})`, m.detalle, detalle].filter(Boolean).join(' · '),
      }).where(eq(cashflowMovimientos.id, id));
      return { ok: true, id, pagoId: pago.id, saldo: await this.saldo(tx) };
    });
  }

  /** Deshace un pago de proveedor: desaplica sus imputaciones y lo anula (el camino de siempre, en orden). */
  private async anularPago(pagoId: number, motivo: string) {
    const imps = await this.db.select({ id: proveedorImputaciones.id }).from(proveedorImputaciones).where(eq(proveedorImputaciones.pagoId, pagoId));
    for (const i of imps) await this.pagos.desimputar(i.id, DESDE_CF);
    /* Un pago SIN proveedor (el de un gasto suelto) no puede quedar a cuenta
     * de nadie: desaplicarlo ya lo anula. Solo se anula acá si sigue vivo. */
    const [p] = await this.db.select({ estado: proveedorPagos.estado }).from(proveedorPagos).where(eq(proveedorPagos.id, pagoId)).limit(1);
    if (p && p.estado !== 'anulado') await this.pagos.anular(pagoId, `Cash Flow: ${motivo}`, DESDE_CF);
  }

  async anularMovimiento(id: number, dto: AnularDto, usuarioId: number | null) {
    const motivo = String(dto.motivo ?? '').trim();
    if (!motivo) throw new BadRequestException('Escribí por qué se anula.');
    return this.db.transaction(async (tx) => {
      /* El candado de la caja primero (el mismo de los egresos y de deshacer sobres). */
      await tx.select({ id: cashflowCaja.id }).from(cashflowCaja).limit(1).for('update');
      const [m] = await tx.select().from(cashflowMovimientos).where(eq(cashflowMovimientos.id, id)).limit(1).for('update');
      if (!m) throw new NotFoundException('Ese movimiento no existe.');
      if (m.anuladoEn) throw new BadRequestException('Ese movimiento ya estaba anulado.');
      /* Cada origen se anula por su camino: el sobre desde su control, el
       * saldo inicial desde el arranque. El pago a proveedor y el gasto se
       * deshacen PRIMERO por su circuito (desaplicar + anular el pago, anular
       * el gasto); si eso falla, el egreso sigue vigente y el saldo no miente. */
      if (!['concepto', 'pago_proveedor', 'gasto', 'conteo'].includes(m.origen)) throw new BadRequestException('Ese movimiento no se anula desde acá: es el saldo inicial o un sobre.');
      /* Anular un INGRESO ya gastado dejaría el efectivo en negativo. */
      if (m.tipo === 'ingreso') {
        await this.exigirPiso(tx, m.fecha, 0, (falta, dia) =>
          `Esa plata ya se usó: anular este ingreso deja el efectivo en −${pesos(falta)} (el ${diaVisible(dia)}). Anulá primero los egresos que la usaron, o corregí con «Contar mi caja».`, m.id);
      }
      if (m.origen === 'pago_proveedor' && m.pagoId) await this.anularPago(m.pagoId, motivo);
      if (m.origen === 'gasto') {
        if (m.pagoId) await this.anularPago(m.pagoId, motivo);
        /* Si el gasto ya estaba anulado (antes del candado de la auditoría se
         * podía desde Gastos), el egreso igual se anula: no queda trabado. */
        if (m.gastoId) {
          const [g] = await tx.select({ estado: gastos.estado }).from(gastos).where(eq(gastos.id, m.gastoId)).limit(1);
          if (g && g.estado !== 'anulado') await this.gastos.anular(m.gastoId, `Cash Flow: ${motivo}`, DESDE_CF);
        }
      }
      await tx.update(cashflowMovimientos).set({ anuladoEn: new Date(), anuladoPor: usuarioId, anuladoMotivo: motivo }).where(eq(cashflowMovimientos.id, id));
      return { ok: true, saldo: await this.saldo(tx) };
    });
  }
}

@Controller('cashflow')
@Permiso(PERMISO_CASHFLOW)
export class CashflowController {
  constructor(private readonly svc: CashflowService, @Inject(DRIZZLE) private readonly db: Database) {}

  @Get('resumen') resumen() { return this.svc.resumen(); }
  @Get('alertas') alertas() { return this.svc.alertas(); }
  @Get('reporte') reporte(@Query() q: any) { return this.svc.reporte(q ?? {}); }
  @Get('conteos') conteos(@Query('limite') limite?: string) { return this.svc.conteos(Number(limite) || 50); }
  @Post('conteos') contar(@Body() dto: ConteoDto, @Auth() s: Sesion) { return this.svc.contar(dto, s?.usuarioId ?? null); }
  @Put('inicio') inicio(@Body() dto: InicioDto, @Auth() s: Sesion) { return this.svc.inicio(dto, s?.usuarioId ?? null); }

  @Get('sobres') sobres(@Query() q: any) { return this.svc.sobres(q ?? {}); }
  @Get('planilla') planilla(@Query('dia') dia?: string) { return this.svc.planilla(dia); }
  @Get('conciliacion') conciliacion(@Query() q: any) { return this.svc.conciliacion(q ?? {}); }
  @Post('sobres/:cajaSesionId/controlar')
  controlar(@Param('cajaSesionId', ParseIntPipe) id: number, @Body() dto: ControlarSobreDto, @Auth() s: Sesion) {
    return this.svc.controlar(id, dto, s?.usuarioId ?? null);
  }
  @Post('sobres/:cajaSesionId/descartar')
  descartar(@Param('cajaSesionId', ParseIntPipe) id: number, @Body() dto: DescartarSobreDto, @Auth() s: Sesion) {
    return this.svc.descartarSobre(id, dto, s?.usuarioId ?? null);
  }
  @Post('sobres/:id/anular')
  anularSobre(@Param('id', ParseIntPipe) id: number, @Body() dto: AnularDto, @Auth() s: Sesion) {
    return this.svc.anularSobre(id, dto, s?.usuarioId ?? null);
  }

  /* Cajas a controlar (0145). Las rutas fijas antes que `:id`. */
  @Get('a-controlar') aControlar(@Query('resueltas') resueltas?: string) { return listarCajas(this.db, resueltas === '1'); }
  @Get('a-controlar/umbral') async umbral() { return { umbral: await umbralControlar(this.db) }; }
  @Patch('a-controlar/umbral') cambiarUmbral(@Body() dto: UmbralDto) { return cambiarUmbral(this.db, dto.umbral); }
  @Post('a-controlar') marcar(@Body() dto: MarcarCajaDto, @Auth() s: Sesion) { return marcarDesdePantalla(this.db, dto, s?.usuarioId ?? null); }
  @Post('a-controlar/:id/resolver')
  resolver(@Param('id', ParseIntPipe) id: number, @Body() dto: ResolverCajaDto, @Auth() s: Sesion) {
    return resolverCaja(this.db, id, dto.resolucion, s?.usuarioId ?? null);
  }

  @Get('conceptos') conceptos() { return this.svc.conceptos(); }
  @Post('conceptos') crearConcepto(@Body() dto: ConceptoDto) { return this.svc.crearConcepto(dto); }
  @Patch('conceptos/:id') editarConcepto(@Param('id', ParseIntPipe) id: number, @Body() dto: ConceptoDto) { return this.svc.editarConcepto(id, dto); }

  @Get('movimientos') movimientos(@Query() q: any) { return this.svc.movimientos(q ?? {}); }
  @Post('movimientos') crearMovimiento(@Body() dto: MovimientoDto, @Auth() s: Sesion) { return this.svc.crearMovimiento(dto, s); }

  @Get('proveedores') proveedores() { return this.svc.proveedoresActivos(); }
  @Get('proveedores/:id/pendientes') pendientes(@Param('id', ParseIntPipe) id: number, @Query('destino') destino?: string) { return this.svc.pendientesDe(id, destino); }
  @Get('gasto-categorias') gastoCategorias() { return this.svc.gastoCategorias(); }
  @Post('pagos') pagar(@Body() dto: PagoProveedorDto, @Auth() s: Sesion) { return this.svc.pagarProveedor(dto, s); }
  @Post('movimientos/:id/aplicar-proveedor')
  aplicarAProveedor(@Param('id', ParseIntPipe) id: number, @Body() dto: AplicarProveedorDto, @Auth() s: Sesion) {
    return this.svc.aplicarAProveedor(id, dto, s);
  }
  @Post('movimientos/:id/anular')
  anularMovimiento(@Param('id', ParseIntPipe) id: number, @Body() dto: AnularDto, @Auth() s: Sesion) {
    return this.svc.anularMovimiento(id, dto, s?.usuarioId ?? null);
  }
}

@Module({
  imports: [PagosModule, GastosModule, CajaModule],
  controllers: [CashflowController],
  providers: [CashflowService],
  exports: [CashflowService],
})
export class CashflowModule {}
