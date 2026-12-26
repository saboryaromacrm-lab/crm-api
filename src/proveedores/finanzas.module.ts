/**
 * FINANZAS DEL PROVEEDOR (0068) — compromisos, echeqs y estado de cuenta
 * ============================================================================
 * Las tres vitrinas del módulo Proveedores que giran alrededor de la deuda.
 * La deuda MISMA no vive acá: nace en `comprobantes` y `gastos` y se cancela
 * en `proveedor_pagos` — este módulo la mira, la promete y la explica.
 *
 *  · COMPROMISOS ("Cuentas corrientes"): el vencimiento como entidad. Se
 *    listan los que NO son echeq — el echeq tiene su propia vitrina, y
 *    mostrarlo en las dos duplicaría gestión y contadores (regla heredada de
 *    la app externa, donde era un LIKE sobre el nombre de la forma; acá es
 *    el dato `echeqId`).
 *  · ECHEQS: la cartera propia. "Cobrado" no es una etiqueta: ejecuta el
 *    pago real (imputado a las facturas que cubre) vía PagosProveedorService,
 *    que corre el puente y cierra los compromisos. El que nace con la factura
 *    espera PENDIENTE DE CONFIRMAR (0204): se confirma con los datos del papel
 *    o se dice que no se hizo, y entonces la deuda vuelve a Cuentas
 *    corrientes. El hecho a mano se imputa a una o varias facturas (0205).
 *  · ESTADO DE CUENTA: el mayor DEBE/HABER por proveedor (facturas,
 *    liquidaciones y ND al debe; NC y pagos al haber; gastos al debe;
 *    ajustes con signo), el saldo con la MISMA fórmula que `cuenta()` de
 *    pagos + ajustes, la antigüedad FIFO, la conciliación y el saldo
 *    proyectado (saldo − compromisos pendientes).
 *
 * El botón "Pagar" de un compromiso exige el MEDIO REAL (la promesa decía
 * "cta cte", la plata sale por transferencia o efectivo de caja) y crea un
 * pago común y corriente del sistema — con su candado de caja, su arqueo y
 * su bandeja. Nada de plata se mueve por un camino nuevo.
 */
import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Inject, Injectable, Module,
  NotFoundException, Param, ParseIntPipe, Patch, Post, Query,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches,
  MaxLength, Min, ValidateNested,
} from 'class-validator';
import { and, desc, eq, gte, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { Auth, Permiso, type Sesion } from '../auth/auth.decoradores';
import { esJefe, tienePermiso } from '../auth/auth.guard';
import { DRIZZLE, Database } from '../db/drizzle';
import { etiquetaDoc } from '../common/documentos';
import { hoyAr, segunCorte, sinIvaHasta, ZONA_AR } from '../cafeteria/cuenta';
import {
  comprobantes, cuentaDisponiblePagos, cuentasDisponibles, cuentasPropias, facturacionesMes, facturacionesMesFacturas, gastos, pagoFormas,
  proveedorAjustes, proveedorCompromisos, proveedorCuentas, proveedorEcheqs, proveedorImputaciones, proveedorPagos, proveedores, sucursales,
  usuarios,
} from '../db/schema';
import { nombreMes } from './facturas-mes.module';
import { FormaPagoDto, PagosModule, PagosProveedorService, exigirFechaPago } from '../pagos/pagos.module';
import { juntarDestinos, origenesPorPapel, type DestinoPago } from '../pagos/destinos';
import { nombreCuentaSql } from '../pagos/cuentas-propias';
import { TOPE_REDONDEO } from '../pagos/redondeo';
import { AuditoriaModule, AuditoriaService } from '../auditoria/auditoria.module';
import { exigirFueraDeConciliado } from '../common/conciliacion';
import { FINAL_DEL_RENGLON, FINAL_DE_LA_ENTREGA } from '../gastos/fletes';
import { DiferenciasModule, DiferenciasService } from './diferencias.module';
import {
  ECHEQ_EN_CARTERA, ECHEQ_VIVOS, deudaACuentaCorriente, faltaCompromiso, imputarEcheqTx, sinFacturaEcheq,
} from './echeqs';

const money = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.009;

/**
 * VER NO ES PAGAR (27/9/2026). Las secciones Cuentas corrientes, Echeqs y
 * Estados de cuenta se abrían con su permiso de lectura, y ese mismo permiso
 * alcanzaba para PAGAR un compromiso, cobrar un echeq (que registra el pago
 * real) o cargar un ajuste que baja la deuda sin plata. El día que se arme un
 * rol "solo consulta", ese rol podía mover plata. Lo que mueve plata o deuda
 * pide además un permiso de pagos — el mismo par que usa Pagos a proveedores.
 */
const PERMISOS_MUEVEN_PLATA = ['compras.pagos', 'gastos.pagos_proveedor'];
const SOLO_FECHA = /^\d{4}-\d{2}-\d{2}$/;

/** Medianoche de HOY en hora del servidor — la misma convención T00:00:00 de
 *  todo el sistema (fechaLocal): las dos puntas de la comparación viven en el
 *  mismo huso y los "días restantes" no se corren de noche. */
const hoy0 = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const fecha0 = (s: string) => new Date(`${String(s).slice(0, 10)}T00:00:00`);
const aIso = (d: Date) => {
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const diasHasta = (venc: Date) => Math.round((venc.getTime() - hoy0().getTime()) / 86400000);

/* --------------------------------- DTOs --------------------------------- */

class CompromisoManualDto {
  @IsInt() proveedorId!: number;
  @IsNumber() @Min(0.01) importe!: number;
  @Matches(SOLO_FECHA, { message: 'El vencimiento va como AAAA-MM-DD.' }) fechaVenc!: string;
  @IsOptional() @Matches(SOLO_FECHA, { message: 'La emisión va como AAAA-MM-DD.' }) fechaEmision?: string;
  @IsOptional() @IsString() @MaxLength(300) obs?: string;
}

class EditarCompromisoDto {
  @IsOptional() @IsNumber() @Min(0.01) importe?: number;
  @IsOptional() @Matches(SOLO_FECHA) fechaVenc?: string;
  @IsOptional() @Matches(SOLO_FECHA) fechaEmision?: string;
  @IsOptional() @IsString() @MaxLength(300) obs?: string;
}

/** El pago REAL de un compromiso: la promesa decía "cta cte"; acá se dice con
 *  qué salió la plata de verdad (un medio simple, o el split multi-forma). */
class PagarCompromisoDto {
  @IsOptional() @IsIn(['efectivo', 'transferencia', 'deposito', 'cheque', 'echeq', 'otro']) medio?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => FormaPagoDto)
  formas?: FormaPagoDto[];
  @IsOptional() @Matches(SOLO_FECHA) fecha?: string;
  @IsOptional() @IsInt() cajaSesionId?: number;
  @IsOptional() @IsString() @MaxLength(200) referencia?: string;
  @IsOptional() @IsString() @MaxLength(300) obs?: string;
  /** De qué cuenta propia salió la transferencia de un solo medio (0207); en partes, lo dice cada una. */
  @IsOptional() @IsInt() cuentaPropiaId?: number;
  /** O de otra cuenta, escrita a mano (0215). */
  @IsOptional() @IsString() @MaxLength(80) cuentaAMano?: string;
}

/** LAS FACTURAS QUE CUBRE UN ECHEQ (0205): la lista entera; 0 o ausente la saca. */
class ImputacionEcheqDto {
  @IsInt() comprobanteId!: number;
  @IsNumber() @Min(0) importe!: number;
}
class ImputarEcheqDto {
  @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => ImputacionEcheqDto)
  facturas!: ImputacionEcheqDto[];
}

class EcheqDto {
  @IsOptional() @IsString() @MaxLength(40) numero?: string;
  @IsOptional() @IsString() @MaxLength(100) banco?: string;
  @IsOptional() @IsNumber() @Min(0.01) importe?: number;
  @IsOptional() @Matches(SOLO_FECHA) fechaEmision?: string;
  @IsOptional() @Matches(SOLO_FECHA) fechaVenc?: string;
  @IsOptional() @IsInt() proveedorId?: number;
  /** A un no proveedor (0201): el nombre, escrito a mano. */
  @IsOptional() @IsString() @MaxLength(120) destinatario?: string;
  @IsOptional() @IsString() @MaxLength(2000) obs?: string;
  /** Hecho desde «Pagarle» (28/10/2026): las facturas que cubre desde que nace. */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => ImputacionEcheqDto)
  facturas?: ImputacionEcheqDto[];
}

/** Borrar un ajuste pide el porqué: queda en Auditoría junto con lo que decía. */
class BorrarAjusteDto {
  @IsString({ message: 'Escribí por qué se borra el ajuste.' })
  @Matches(/\S/, { message: 'Escribí por qué se borra el ajuste.' })
  motivo!: string; // el largo se recorta al guardar: sin motivo, un solo mensaje claro
}

/** CONFIRMAR EL ECHEQ AUTOMÁTICO (0204): los datos del papel que se hizo de verdad. */
class ConfirmarEcheqDto {
  @IsString() @MaxLength(40) numero!: string;
  @IsString() @MaxLength(100) banco!: string;
  @IsNumber() @Min(0.01) importe!: number;
  @Matches(SOLO_FECHA, { message: 'La fecha de cobro va como AAAA-MM-DD.' }) fechaVenc!: string;
  @IsOptional() @Matches(SOLO_FECHA, { message: 'La emisión va como AAAA-MM-DD.' }) fechaEmision?: string;
  @IsOptional() @IsString() @MaxLength(2000) obs?: string;
}

class EstadoEcheqDto {
  @IsIn(['emitido', 'entregado', 'cobrado', 'anulado']) estado!: string;
}

class AjusteDto {
  @IsInt() proveedorId!: number;
  /** Siempre positivo; `tipo` pone el signo (debe suma deuda, haber la resta). */
  @IsNumber() @Min(0.01) monto!: number;
  @IsIn(['debe', 'haber']) tipo!: 'debe' | 'haber';
  @IsString() @MaxLength(500) motivo!: string;
  @IsOptional() @Matches(SOLO_FECHA) fecha?: string;
}

/* ------------------------------- Servicio ------------------------------- */

@Injectable()
export class FinanzasProveedorService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly pagos: PagosProveedorService,
    private readonly audit: AuditoriaService,
    private readonly diferencias: DiferenciasService,
  ) {}

  /* ==================================================================== *
   * Compromisos
   * ==================================================================== */

  /**
   * Lo que suma y resta en la cuenta de cada proveedor (o de uno): la base del
   * saldo. Una sola definición para el estado de cuenta y Cuentas corrientes.
   */
  private async movimientosCuenta(proveedorId?: number) {
    const de = (col: any) => (proveedorId ? eq(col, proveedorId) : undefined);
    const [compAgg, gastoAgg, pagoAgg, ajusteAgg] = await Promise.all([
      this.db.select({
        proveedorId: comprobantes.proveedorId,
        deuda: sql<number>`coalesce(sum(case when ${comprobantes.tipo} in ('factura','liquidacion','nota_debito') then ${comprobantes.total} when ${comprobantes.tipo} = 'nota_credito' then -${comprobantes.total} else 0 end), 0)`,
      }).from(comprobantes)
        .where(and(eq(comprobantes.estado, 'confirmado'), de(comprobantes.proveedorId)))
        .groupBy(comprobantes.proveedorId),
      this.db.select({
        proveedorId: gastos.proveedorId,
        deuda: sql<number>`coalesce(sum(${gastos.total}), 0)`,
        impagaDesde: sql<string | null>`min(${gastos.fecha}) filter (where ${gastos.total} - ${gastos.pagado} > ${EPS})`,
      }).from(gastos)
        .where(and(ne(gastos.estado, 'anulado'), sql`${gastos.proveedorId} is not null`, de(gastos.proveedorId)))
        .groupBy(gastos.proveedorId),
      this.db.select({
        proveedorId: proveedorPagos.proveedorId,
        pagado: sql<number>`coalesce(sum(${proveedorPagos.importe}), 0)`,
        ultimoPago: sql<string | null>`max(${proveedorPagos.fecha})`,
      }).from(proveedorPagos)
        .where(and(eq(proveedorPagos.estado, 'activo'), sql`${proveedorPagos.proveedorId} is not null`, de(proveedorPagos.proveedorId)))
        .groupBy(proveedorPagos.proveedorId),
      this.db.select({
        proveedorId: proveedorAjustes.proveedorId,
        ajustes: sql<number>`coalesce(sum(${proveedorAjustes.importe}), 0)`,
      }).from(proveedorAjustes).where(de(proveedorAjustes.proveedorId)).groupBy(proveedorAjustes.proveedorId),
    ]);
    const porId = <T extends { proveedorId: number | null }>(xs: T[]) =>
      new Map(xs.filter((x) => x.proveedorId != null).map((x) => [x.proveedorId as number, x]));
    const comp = porId(compAgg); const gasto = porId(gastoAgg); const pago = porId(pagoAgg); const ajuste = porId(ajusteAgg);
    const partes = (id: number) => ({
      mercaderia: money(Number(comp.get(id)?.deuda) || 0),
      gastos: money(Number(gasto.get(id)?.deuda) || 0),
      pagado: money(Number(pago.get(id)?.pagado) || 0),
      ajustes: money(Number(ajuste.get(id)?.ajustes) || 0),
    });
    return {
      comp, gasto, pago, ajuste, partes,
      saldo: (id: number) => {
        const x = partes(id);
        return money(x.mercaderia + x.gastos + x.ajustes - x.pagado);
      },
    };
  }

  /**
   * LO QUE YA ESTÁ PAGADO A CUENTA (3/11/2026, pedido del dueño: «en Cuentas
   * corrientes me tiene que mostrar la deuda que tengo con el proveedor»).
   *
   * Lo que falta de cada vencimiento sale de su factura (`faltaCompromiso`),
   * que solo ve los pagos aplicados a ESA factura. Un pago a cuenta (el del
   * Cash Flow, uno sin facturas tildadas) o un ajuste bajan el saldo del
   * proveedor pero no tocan ninguna factura, y Cuentas corrientes seguía
   * mostrando la deuda entera. Regla: lo que el proveedor tiene en Cuentas
   * corrientes no puede pasar de lo que de verdad se le debe (su saldo, menos
   * lo que ya está en echeqs). Lo que sobra está cubierto por lo pagado a
   * cuenta, y cubre primero lo que vence antes, como el estado de cuenta.
   * Es un cálculo, no una marca: si se anula ese pago, la deuda vuelve sola.
   *
   * Devuelve cada vencimiento pendiente con lo que de verdad falta.
   */
  private async pendientesConCuenta(proveedorId?: number) {
    const [ks, mov] = await Promise.all([
      this.db.select({
        id: proveedorCompromisos.id, proveedorId: proveedorCompromisos.proveedorId,
        echeqId: proveedorCompromisos.echeqId, fechaVenc: proveedorCompromisos.fechaVenc, falta: faltaCompromiso,
      }).from(proveedorCompromisos)
        .where(and(eq(proveedorCompromisos.pagado, false), proveedorId ? eq(proveedorCompromisos.proveedorId, proveedorId) : undefined))
        .orderBy(proveedorCompromisos.fechaVenc, proveedorCompromisos.id),
      this.movimientosCuenta(proveedorId),
    ]);
    const porProv = new Map<number, typeof ks>();
    for (const k of ks) porProv.set(k.proveedorId, [...(porProv.get(k.proveedorId) ?? []), k]);
    const res = new Map<number, { proveedorId: number; echeqId: number | null; fechaVenc: Date; falta: number; cubierto: number }>();
    for (const [prov, lista] of porProv) {
      const comunes = lista.filter((k) => k.echeqId == null);
      const enEcheqs = lista.filter((k) => k.echeqId != null).reduce((a, k) => a + Number(k.falta), 0);
      const tope = Math.max(0, money(mov.saldo(prov) - enEcheqs));
      let aCuenta = Math.max(0, money(comunes.reduce((a, k) => a + Number(k.falta), 0) - tope));
      for (const k of lista) {
        const falta = money(Number(k.falta));
        const cubierto = k.echeqId == null ? money(Math.min(falta, aCuenta)) : 0;
        aCuenta = money(aCuenta - cubierto);
        res.set(k.id, { proveedorId: prov, echeqId: k.echeqId, fechaVenc: k.fechaVenc, falta: money(falta - cubierto), cubierto });
      }
    }
    return res;
  }

  /** La fila con lo que de verdad falta y lo que ya cubre lo pagado a cuenta (`cubiertoACuenta`). */
  private conCuenta<T extends { id: number; pagado: boolean; falta: number }>(f: T, pend: Map<number, { falta: number; cubierto: number }>) {
    const p = f.pagado ? undefined : pend.get(f.id);
    return p ? { ...f, falta: p.falta, cubiertoACuenta: p.cubierto } : { ...f, cubiertoACuenta: 0 };
  }

  private selectCompromiso() {
    return {
      id: proveedorCompromisos.id,
      proveedorId: proveedorCompromisos.proveedorId,
      proveedorNombre: sql<string>`coalesce(${proveedores.nombre}, '')`,
      comprobanteId: proveedorCompromisos.comprobanteId,
      compTipo: comprobantes.tipo,
      compLetra: comprobantes.letra,
      compPv: comprobantes.puntoVenta,
      compNumero: comprobantes.numero,
      importe: proveedorCompromisos.importe,
      /** Lo que todavía falta (ver `faltaCompromiso`): en el pendiente es lo que se muestra y se paga. */
      falta: faltaCompromiso,
      fechaEmision: proveedorCompromisos.fechaEmision,
      fechaVenc: proveedorCompromisos.fechaVenc,
      origen: proveedorCompromisos.origen,
      /** El echeq que paga esta parte (0205), o null: deuda común de Cuentas corrientes. */
      echeqId: proveedorCompromisos.echeqId,
      cuota: proveedorCompromisos.cuota,
      cuotas: proveedorCompromisos.cuotas,
      pagado: proveedorCompromisos.pagado,
      pagoId: proveedorCompromisos.pagoId,
      obs: proveedorCompromisos.obs,
      /** El estado y el número de su echeq: el estado de cuenta dice «pendiente de confirmar» o «Echeq N° …». */
      echeqEstado: sql<string | null>`(select e.estado::text from proveedor_echeqs e where e.id = proveedor_compromisos.echeq_id)`,
      echeqNumero: sql<string | null>`(select e.numero from proveedor_echeqs e where e.id = proveedor_compromisos.echeq_id)`,
    };
  }

  private mapCompromiso(f: any) {
    return {
      ...f,
      comprobanteEtiqueta: f.comprobanteId && f.compTipo
        ? etiquetaDoc({ tipo: f.compTipo, letra: f.compLetra, puntoVenta: f.compPv, numero: f.compNumero, id: f.comprobanteId })
        : '',
      diasRest: f.fechaVenc ? diasHasta(f.fechaVenc) : null,
      diasPlazo: f.fechaVenc && f.fechaEmision
        ? Math.round((f.fechaVenc.getTime() - f.fechaEmision.getTime()) / 86400000)
        : null,
      compTipo: undefined, compLetra: undefined, compPv: undefined, compNumero: undefined,
    };
  }

  /** La vitrina "Cuentas corrientes": compromisos que NO son echeq. */
  async listarCompromisos(q: { filtro?: string; proveedorId?: number }) {
    const conds: any[] = [isNull(proveedorCompromisos.echeqId)];
    const hoy = hoy0();
    const filtro = q.filtro || 'pendientes';
    if (filtro === 'pendientes') conds.push(eq(proveedorCompromisos.pagado, false));
    else if (filtro === 'vencidos') {
      conds.push(eq(proveedorCompromisos.pagado, false), lt(proveedorCompromisos.fechaVenc, hoy));
    } else if (filtro === 'semana') {
      conds.push(eq(proveedorCompromisos.pagado, false), gte(proveedorCompromisos.fechaVenc, hoy));
      conds.push(lt(proveedorCompromisos.fechaVenc, new Date(hoy.getTime() + 8 * 86400000)));
    } else if (filtro === 'mes') {
      conds.push(eq(proveedorCompromisos.pagado, false));
      conds.push(gte(proveedorCompromisos.fechaVenc, new Date(hoy.getFullYear(), hoy.getMonth(), 1)));
      conds.push(lt(proveedorCompromisos.fechaVenc, new Date(hoy.getFullYear(), hoy.getMonth() + 1, 1)));
    } else if (filtro === 'futuros') {
      conds.push(eq(proveedorCompromisos.pagado, false), gte(proveedorCompromisos.fechaVenc, new Date(hoy.getTime() + 86400000)));
    } else if (filtro === 'pagados') conds.push(eq(proveedorCompromisos.pagado, true));
    // 'todos': sin filtro por pagado
    if (q.proveedorId) conds.push(eq(proveedorCompromisos.proveedorId, q.proveedorId));

    const [crudas, pend] = await Promise.all([
      this.db.select(this.selectCompromiso())
        .from(proveedorCompromisos)
        .leftJoin(proveedores, eq(proveedores.id, proveedorCompromisos.proveedorId))
        .leftJoin(comprobantes, eq(comprobantes.id, proveedorCompromisos.comprobanteId))
        .where(and(...conds))
        .orderBy(proveedorCompromisos.fechaVenc, proveedorCompromisos.id)
        .limit(500),
      this.pendientesConCuenta(q.proveedorId),
    ]);
    // Los pendientes muestran solo lo que todavía se debe; «Todos» muestra también lo ya cubierto.
    const filas = crudas.map((f) => this.conCuenta(f, pend))
      .filter((f) => f.pagado || filtro === 'todos' || f.falta > EPS);
    return {
      filas: filas.map((f) => this.mapCompromiso(f)),
      total: filas.length,
      totalImporte: money(filas.reduce((a, f) => a + (f.pagado ? f.importe : f.falta), 0)),
    };
  }

  /** Las alarmas de la sección y del sidebar (excluye echeqs — tienen las suyas), con lo pagado a cuenta descontado. */
  async statsCompromisos() {
    const hoy = hoy0().getTime();
    const dia = 86400000;
    const ks = [...(await this.pendientesConCuenta()).values()].filter((k) => k.echeqId == null && k.falta > EPS);
    const suma = (pred: (t: number) => boolean) => {
      const xs = ks.filter((k) => pred(k.fechaVenc.getTime()));
      return { n: xs.length, monto: money(xs.reduce((a, k) => a + k.falta, 0)) };
    };
    return {
      vencidos: suma((t) => t < hoy),
      prox3: suma((t) => t >= hoy && t < hoy + 4 * dia),
      semana: suma((t) => t >= hoy && t < hoy + 8 * dia),
      total: suma(() => true),
    };
  }

  async getCompromiso(id: number) {
    const [f] = await this.db.select(this.selectCompromiso())
      .from(proveedorCompromisos)
      .leftJoin(proveedores, eq(proveedores.id, proveedorCompromisos.proveedorId))
      .leftJoin(comprobantes, eq(comprobantes.id, proveedorCompromisos.comprobanteId))
      .where(eq(proveedorCompromisos.id, id)).limit(1);
    if (!f) throw new NotFoundException('Compromiso inexistente.');
    return this.mapCompromiso(this.conCuenta(f, f.pagado ? new Map() : await this.pendientesConCuenta(f.proveedorId)));
  }

  /** El vencimiento no puede ser anterior a la emisión (27/9/2026). */
  private exigirOrdenFechas(emision: Date, venc: Date) {
    const e = new Date(emision); e.setHours(0, 0, 0, 0);
    if (venc.getTime() < e.getTime()) {
      throw new BadRequestException('El vencimiento no puede ser anterior a la fecha de emisión.');
    }
  }

  /**
   * LA CUOTA NO SUPERA LO QUE DEBE SU FACTURA (27/9/2026). Se podía subir la
   * cuota de una factura de $1.000 a $99.999 y las alertas de vencimientos y el
   * saldo proyectado pasaban a mentir. Lo pendiente de todas sus cuotas no
   * puede pasar del saldo vivo de la factura (con sus notas descontadas).
   * Devuelve lo que la factura deja libre para esta cuota (saldo − las otras).
   * Las otras cuentan por lo que todavía deben (7/11/2026): pagada la factura en
   * parte, la cuota anterior ya no pide su importe entero, y confirmar el echeq
   * pendiente de la siguiente por lo que muestra no tiene que rebotar.
   */
  private async exigirTopeCuotas(comprobanteId: number, proveedorId: number, compromisoId: number, nuevo: number) {
    const docs = await this.pagos.documentosPendientes(proveedorId, 'mercaderia');
    const doc = docs.find((d: any) => d.tipo === 'comprobante' && d.docId === comprobanteId);
    const saldo = money(doc?.saldo ?? 0);
    const [r] = await this.db.select({ t: sql<number>`coalesce(sum(${faltaCompromiso}), 0)` })
      .from(proveedorCompromisos).where(and(
        eq(proveedorCompromisos.comprobanteId, comprobanteId),
        eq(proveedorCompromisos.pagado, false),
        ne(proveedorCompromisos.id, compromisoId),
      ));
    const otras = money(Number(r?.t) || 0);
    if (money(otras + nuevo) - saldo > EPS) {
      throw new BadRequestException(
        `La factura debe ${saldo.toFixed(2)} y sus otras cuotas pendientes suman ${otras.toFixed(2)}: `
        + `esta cuota puede ser de hasta ${Math.max(0, money(saldo - otras)).toFixed(2)}.`,
      );
    }
    return money(saldo - otras);
  }

  async crearCompromisoManual(dto: CompromisoManualDto) {
    const [prov] = await this.db.select({ id: proveedores.id }).from(proveedores)
      .where(eq(proveedores.id, dto.proveedorId)).limit(1);
    if (!prov) throw new BadRequestException('Proveedor inválido.');
    this.exigirOrdenFechas(dto.fechaEmision ? fecha0(dto.fechaEmision) : new Date(), fecha0(dto.fechaVenc));
    const [k] = await this.db.insert(proveedorCompromisos).values({
      proveedorId: dto.proveedorId,
      importe: money(dto.importe),
      fechaEmision: dto.fechaEmision ? fecha0(dto.fechaEmision) : new Date(),
      fechaVenc: fecha0(dto.fechaVenc),
      origen: 'manual',
      obs: (dto.obs ?? '').trim(),
    }).returning();
    return this.getCompromiso(k.id);
  }

  async editarCompromiso(id: number, dto: EditarCompromisoDto) {
    const k = await this.getCompromiso(id);
    if (k.pagado) throw new BadRequestException('El compromiso ya se pagó: no se edita — la historia no se reescribe.');
    /* UN SOLO DATO (0204): el vencimiento de un echeq se cambia desde el echeq, que lleva al compromiso con él. */
    if (k.echeqId) {
      throw new BadRequestException('Este vencimiento es un echeq: se cambia desde Proveedores › Echeqs.');
    }
    if (dto.importe != null && k.comprobanteId) {
      await this.exigirTopeCuotas(k.comprobanteId, k.proveedorId, id, money(dto.importe));
    }
    if (dto.fechaVenc || dto.fechaEmision) {
      this.exigirOrdenFechas(
        dto.fechaEmision ? fecha0(dto.fechaEmision) : (k.fechaEmision ?? new Date()),
        dto.fechaVenc ? fecha0(dto.fechaVenc) : k.fechaVenc,
      );
    }
    await this.db.update(proveedorCompromisos).set({
      ...(dto.importe != null ? { importe: money(dto.importe) } : {}),
      ...(dto.fechaVenc ? { fechaVenc: fecha0(dto.fechaVenc) } : {}),
      ...(dto.fechaEmision ? { fechaEmision: fecha0(dto.fechaEmision) } : {}),
      ...(dto.obs !== undefined ? { obs: dto.obs.trim() } : {}),
    }).where(eq(proveedorCompromisos.id, id));
    return this.getCompromiso(id);
  }

  async borrarCompromiso(id: number) {
    const k = await this.getCompromiso(id);
    if (k.pagado) throw new BadRequestException('El compromiso ya se pagó: quedó como historia del pago.');
    /* La parte de un echeq hecho es un papel en el banco (0205): se cambia desde sus facturas. */
    if (k.echeqId && k.echeqEstado !== 'pendiente') {
      throw new BadRequestException('Este vencimiento es parte de un echeq: se cambia desde Proveedores › Echeqs › Facturas.');
    }
    await this.db.transaction(async (tx) => {
      /* El echeq que nació con este compromiso queda ANULADO, no huérfano: un
       * echeq "a completar" cuya promesa murió no espera nada. */
      if (k.echeqId) {
        await tx.update(proveedorEcheqs).set({ estado: 'anulado' })
          .where(and(eq(proveedorEcheqs.id, k.echeqId), eq(proveedorEcheqs.estado, 'pendiente')));
      }
      await tx.delete(proveedorCompromisos).where(eq(proveedorCompromisos.id, id));
    });
    return { ok: true };
  }

  /**
   * PAGAR un compromiso: crea el pago REAL del sistema —con su candado de
   * caja, su arqueo, su bandeja— imputado a la factura si la hay. El puente
   * de pagos cierra el compromiso si la factura queda saldada; para la CUOTA
   * (la factura sigue debiendo) lo cierra este método, que sabe cuál era.
   */
  async pagarCompromiso(id: number, dto: PagarCompromisoDto, auth: Sesion) {
    const k = await this.getCompromiso(id);
    if (k.pagado) throw new BadRequestException('Ese compromiso ya está pagado.');
    if (k.echeqId) {
      throw new BadRequestException('Este compromiso es un echeq: se cobra desde la cartera de Echeqs.');
    }
    if (k.falta <= EPS) {
      throw new BadRequestException(k.cubiertoACuenta > EPS
        ? 'Esa cuota ya está cubierta por lo que se le pagó a cuenta (o por un ajuste): no hay nada que pagar.'
        : 'Esa cuota ya está cubierta por lo que se le pagó a la factura: no hay nada que pagar.');
    }
    if (!dto.medio && !dto.formas?.length) {
      throw new BadRequestException('Indicá con qué medio REAL se pagó (la promesa decía cuenta corriente; la plata salió por algún lado).');
    }
    exigirFechaPago(dto.fecha, dto.formas);

    /*
     * LA CUOTA SE TOMA ANTES DE PAGAR (26/9/2026). Antes se miraba `pagado`,
     * se creaba el pago y recién después se marcaba: dos clics a la vez pasaban
     * los dos por el control y la cuota se pagaba DOS veces (probado: dos
     * pagos de $605 para una cuota de $605). Ahora el primero la marca con un
     * UPDATE condicional y el segundo ya no la encuentra libre. Si el pago
     * falla, se devuelve: una cuota no puede quedar "paga" sin su pago.
     */
    const tomada = await this.db.update(proveedorCompromisos).set({ pagado: true })
      .where(and(eq(proveedorCompromisos.id, id), eq(proveedorCompromisos.pagado, false)))
      .returning({ id: proveedorCompromisos.id });
    if (!tomada.length) {
      throw new BadRequestException('Esa cuota ya se pagó (o se está pagando en este momento). Actualizá la pantalla.');
    }
    try {
      return await this.pagarCompromisoTomado(k, id, dto, auth);
    } catch (e) {
      await this.db.update(proveedorCompromisos).set({ pagado: false, pagoId: null })
        .where(eq(proveedorCompromisos.id, id));
      throw e;
    }
  }

  /** El pago de una cuota YA TOMADA por `pagarCompromiso`. */
  private async pagarCompromisoTomado(k: any, id: number, dto: PagarCompromisoDto, auth: Sesion) {
    const concepto = `Compromiso #${k.id}`
      + (k.comprobanteEtiqueta ? ` · ${k.comprobanteEtiqueta}` : '')
      + (k.cuota ? ` · cuota ${k.cuota}/${k.cuotas}` : '')
      + (dto.obs?.trim() ? ` · ${dto.obs.trim()}` : '');
    const fecha = dto.fecha ?? aIso(new Date());

    let importePago = money(k.falta);
    let imputaciones: Array<{ comprobanteId: number; importe: number }> | undefined;
    if (k.comprobanteId) {
      /* El saldo VIVO de la factura (con sus notas descontadas): se paga lo
       * que la factura debe, no lo que el compromiso recuerda — una NC pudo
       * haber bajado la deuda después de pactar el vencimiento. */
      const pendientes = await this.pagos.documentosPendientes(k.proveedorId, 'mercaderia');
      const doc = pendientes.find((d: any) => d.tipo === 'comprobante' && d.docId === k.comprobanteId);
      const saldoDoc = doc ? money(doc.saldo) : 0;
      if (saldoDoc <= EPS) {
        // La factura ya estaba saldada por otro camino: cerrar sin mover plata
        // (la cuota ya quedó marcada al tomarla).
        return { ...(await this.getCompromiso(id)), aviso: 'La factura ya estaba saldada: el compromiso se cerró sin generar un pago nuevo.' };
      }
      importePago = Math.min(importePago, saldoDoc);
      imputaciones = [{ comprobanteId: k.comprobanteId, importe: importePago }];
    }

    const pago = await this.pagos.crear({
      proveedorId: k.proveedorId,
      ...(k.comprobanteId ? { destino: 'mercaderia' as const } : {}),
      importe: importePago,
      medio: dto.formas?.length ? undefined : dto.medio,
      formas: dto.formas,
      cuentaPropiaId: dto.cuentaPropiaId,
      cuentaAMano: dto.cuentaAMano,
      fecha,
      concepto,
      referencia: dto.referencia,
      cajaSesionId: dto.cajaSesionId,
      usuarioId: auth.usuarioId,
      imputaciones,
    } as any, auth.sucursalId, esJefe(auth), false, { cuotasTomadas: [id] });

    /* La CUOTA: si la factura sigue con saldo, el puente no lo cerró — lo
     * cierra este método, que es el único que sabe qué compromiso se pagó. */
    await this.db.update(proveedorCompromisos).set({ pagado: true, pagoId: pago.id })
      .where(eq(proveedorCompromisos.id, id));
    return { ...(await this.getCompromiso(id)), pago };
  }

  /* ==================================================================== *
   * Echeqs
   * ==================================================================== */

  private selectEcheq() {
    return {
      id: proveedorEcheqs.id,
      numero: proveedorEcheqs.numero,
      banco: proveedorEcheqs.banco,
      importe: proveedorEcheqs.importe,
      fechaEmision: proveedorEcheqs.fechaEmision,
      fechaVenc: proveedorEcheqs.fechaVenc,
      proveedorId: proveedorEcheqs.proveedorId,
      /** A nombre de quién: el proveedor o, si no es proveedor (0201), el nombre escrito a mano. */
      aNombreDe: sql<string>`coalesce(${proveedores.nombre}, ${proveedorEcheqs.destinatario})`,
      /** Lo que no cubre de ninguna factura (0205): al cobrarse queda a cuenta. */
      sinFactura: sinFacturaEcheq,
      pagoId: proveedorEcheqs.pagoId,
      estado: proveedorEcheqs.estado,
      obs: proveedorEcheqs.obs,
    };
  }

  /**
   * Las facturas que cubre cada echeq (0205): sus compromisos pendientes, con
   * lo que falta de cada una. Van en la fila: la cartera y el estado de cuenta
   * las muestran, y la ventana «Facturas» parte de acá.
   */
  private async conFacturas<T extends { id: number; fechaVenc: Date }>(filas: T[]) {
    const ids = filas.map((f) => f.id);
    const ks = ids.length ? await this.db.select({
      echeqId: proveedorCompromisos.echeqId,
      comprobanteId: proveedorCompromisos.comprobanteId,
      importe: proveedorCompromisos.importe,
      falta: faltaCompromiso,
      tipo: comprobantes.tipo, letra: comprobantes.letra, puntoVenta: comprobantes.puntoVenta, numero: comprobantes.numero,
    }).from(proveedorCompromisos)
      .innerJoin(comprobantes, eq(comprobantes.id, proveedorCompromisos.comprobanteId))
      .where(and(inArray(proveedorCompromisos.echeqId, ids), eq(proveedorCompromisos.pagado, false)))
      .orderBy(proveedorCompromisos.id) : [];
    return filas.map((f) => ({
      ...f,
      diasRest: diasHasta(f.fechaVenc),
      facturas: ks.filter((k) => k.echeqId === f.id).map((k) => ({
        comprobanteId: k.comprobanteId,
        etiqueta: etiquetaDoc({ tipo: k.tipo, letra: k.letra, puntoVenta: k.puntoVenta, numero: k.numero, id: k.comprobanteId! }),
        importe: k.importe,
        falta: k.falta,
      })),
    }));
  }

  /**
   * `proximos` (4/11/2026, pedido del dueño, para Proveedores › Echeqs): arriba
   * el próximo a debitarse y de ahí en adelante; al final los que ya pasaron su
   * fecha, el más viejo último. Sin importar el estado. Sin eso, por fecha de la
   * más vieja a la más nueva: el orden de quien elige un echeq para pagar.
   */
  async listarEcheqs(q: { filtro?: string; proveedorId?: number; buscar?: string; proximos?: boolean }) {
    const conds: any[] = [];
    const hoy = hoy0();
    const filtro = q.filtro || 'activos';
    /* Activos = todo lo que sigue vivo, el pendiente de confirmar incluido (0204) y marcado como tal.
     * Vencidos y la semana son lo que el banco debita: solo los hechos. */
    if (filtro === 'activos') conds.push(inArray(proveedorEcheqs.estado, ECHEQ_VIVOS));
    else if (filtro === 'pendientes') conds.push(eq(proveedorEcheqs.estado, 'pendiente'));
    /* Los hechos con plata que todavía no cubre ninguna factura: los que se ofrecen al cargar una (0205). */
    else if (filtro === 'disponibles') conds.push(inArray(proveedorEcheqs.estado, ECHEQ_EN_CARTERA), sql`${sinFacturaEcheq} > ${EPS}`);
    else if (filtro === 'vencidos') {
      conds.push(inArray(proveedorEcheqs.estado, ECHEQ_EN_CARTERA), lt(proveedorEcheqs.fechaVenc, hoy));
    } else if (filtro === 'semana') {
      conds.push(inArray(proveedorEcheqs.estado, ECHEQ_EN_CARTERA));
      conds.push(gte(proveedorEcheqs.fechaVenc, hoy), lt(proveedorEcheqs.fechaVenc, new Date(hoy.getTime() + 8 * 86400000)));
    } else if (filtro === 'cobrados') conds.push(eq(proveedorEcheqs.estado, 'cobrado'));
    else if (filtro === 'anulados') conds.push(eq(proveedorEcheqs.estado, 'anulado'));
    if (q.proveedorId) conds.push(eq(proveedorEcheqs.proveedorId, q.proveedorId));
    if (q.buscar?.trim()) {
      const like = `%${q.buscar.trim()}%`;
      conds.push(sql`(${proveedorEcheqs.numero} ILIKE ${like} OR ${proveedorEcheqs.banco} ILIKE ${like} OR ${proveedores.nombre} ILIKE ${like}
        OR ${proveedorEcheqs.destinatario} ILIKE ${like} OR ${proveedorEcheqs.obs} ILIKE ${like})`);
    }
    const filas = await this.db.select(this.selectEcheq())
      .from(proveedorEcheqs)
      .leftJoin(proveedores, eq(proveedores.id, proveedorEcheqs.proveedorId))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(...(q.proximos
        ? [sql`${proveedorEcheqs.fechaVenc} < ${hoy}`, sql`CASE WHEN ${proveedorEcheqs.fechaVenc} >= ${hoy} THEN ${proveedorEcheqs.fechaVenc} END`, desc(proveedorEcheqs.fechaVenc)]
        : [proveedorEcheqs.fechaVenc]), desc(proveedorEcheqs.id))
      .limit(500);
    return {
      filas: await this.conFacturas(filas),
      total: filas.length,
      totalImporte: money(filas.reduce((a, f) => a + f.importe, 0)),
    };
  }

  async statsEcheqs() {
    const hoy = hoy0();
    /* Solo los hechos: el pendiente de confirmar (0204) no es plata que se vaya a debitar — va aparte. */
    const activos = inArray(proveedorEcheqs.estado, ECHEQ_EN_CARTERA);
    const [r] = await this.db.select({
      activosN: sql<number>`count(*)::int`,
      activosM: sql<number>`coalesce(sum(${proveedorEcheqs.importe}), 0)`,
      vencidosN: sql<number>`count(*) filter (where ${proveedorEcheqs.fechaVenc} < ${hoy.toISOString()})::int`,
      vencidosM: sql<number>`coalesce(sum(${proveedorEcheqs.importe}) filter (where ${proveedorEcheqs.fechaVenc} < ${hoy.toISOString()}), 0)`,
      prox3N: sql<number>`count(*) filter (where ${proveedorEcheqs.fechaVenc} >= ${hoy.toISOString()} and ${proveedorEcheqs.fechaVenc} < ${new Date(hoy.getTime() + 4 * 86400000).toISOString()})::int`,
      prox3M: sql<number>`coalesce(sum(${proveedorEcheqs.importe}) filter (where ${proveedorEcheqs.fechaVenc} >= ${hoy.toISOString()} and ${proveedorEcheqs.fechaVenc} < ${new Date(hoy.getTime() + 4 * 86400000).toISOString()}), 0)`,
      /* La semana (22/10/2026, tarjeta del Dashboard): la misma ventana que el filtro «semana» del listado. */
      semanaN: sql<number>`count(*) filter (where ${proveedorEcheqs.fechaVenc} >= ${hoy.toISOString()} and ${proveedorEcheqs.fechaVenc} < ${new Date(hoy.getTime() + 8 * 86400000).toISOString()})::int`,
      semanaM: sql<number>`coalesce(sum(${proveedorEcheqs.importe}) filter (where ${proveedorEcheqs.fechaVenc} >= ${hoy.toISOString()} and ${proveedorEcheqs.fechaVenc} < ${new Date(hoy.getTime() + 8 * 86400000).toISOString()}), 0)`,
    }).from(proveedorEcheqs).where(activos);
    const porBanco = await this.db.select({
      banco: proveedorEcheqs.banco,
      n: sql<number>`count(*)::int`,
      monto: sql<number>`coalesce(sum(${proveedorEcheqs.importe}), 0)`,
    }).from(proveedorEcheqs).where(activos)
      .groupBy(proveedorEcheqs.banco)
      .orderBy(desc(sql`coalesce(sum(${proveedorEcheqs.importe}), 0)`))
      .limit(5);
    /* Los próximos a debitar (los vencidos sin marcar primero), para la tarjeta del Dashboard. */
    const proximos = await this.db.select(this.selectEcheq())
      .from(proveedorEcheqs)
      .leftJoin(proveedores, eq(proveedores.id, proveedorEcheqs.proveedorId))
      .where(activos)
      .orderBy(proveedorEcheqs.fechaVenc, proveedorEcheqs.id)
      .limit(6);
    const [pend] = await this.db.select({
      n: sql<number>`count(*)::int`,
      monto: sql<number>`coalesce(sum(${proveedorEcheqs.importe}), 0)`,
    }).from(proveedorEcheqs).where(eq(proveedorEcheqs.estado, 'pendiente'));
    /* COMPROMETIDO POR MES (28/10/2026, pedido del dueño): lo que va a debitar
     * cada mes, hechos y pendientes de confirmar por separado. Lo vencido sin
     * cobrar de meses anteriores todavía sale de la cuenta: va en el mes actual.
     *
     * DÍA POR DÍA (10/11/2026, pedido del dueño): cada mes trae sus días de
     * débito, y el mes actual también lo que ya se cobró, para ver qué falta. */
    const dia = sql<string>`to_char(${proveedorEcheqs.fechaVenc} at time zone 'America/Argentina/Buenos_Aires', 'YYYY-MM-DD')`;
    const clase = sql<'cobrado' | 'pendiente' | 'hecho'>`case ${proveedorEcheqs.estado} when 'cobrado' then 'cobrado' when 'pendiente' then 'pendiente' else 'hecho' end`;
    const mesActual = hoyAr().slice(0, 7);
    const dias = await this.db.select({
      dia, clase,
      n: sql<number>`count(*)::int`,
      monto: sql<number>`coalesce(sum(${proveedorEcheqs.importe}), 0)`,
    }).from(proveedorEcheqs)
      .where(or(
        inArray(proveedorEcheqs.estado, ECHEQ_VIVOS),
        and(eq(proveedorEcheqs.estado, 'cobrado'), sql`left(${dia}, 7) = ${mesActual}`),
      ))
      .groupBy(dia, clase).orderBy(dia, clase);
    const porMes = new Map<string, any>();
    for (const d of dias) {
      const mes = d.dia.slice(0, 7) < mesActual ? mesActual : d.dia.slice(0, 7);
      if (!porMes.has(mes)) {
        porMes.set(mes, { mes, hechos: { n: 0, monto: 0 }, pendientes: { n: 0, monto: 0 }, cobrados: { n: 0, monto: 0 }, atrasados: 0, dias: [] });
      }
      const m = porMes.get(mes);
      const n = Number(d.n) || 0;
      const monto = money(Number(d.monto) || 0);
      const tot = d.clase === 'cobrado' ? m.cobrados : d.clase === 'pendiente' ? m.pendientes : m.hechos;
      tot.n += n;
      tot.monto = money(tot.monto + monto);
      if (d.clase !== 'cobrado' && d.dia.slice(0, 7) < mesActual) m.atrasados += n;
      m.dias.push({ dia: d.dia, clase: d.clase, n, monto });
    }
    return {
      pendientes: { n: Number(pend?.n) || 0, monto: money(Number(pend?.monto) || 0) },
      activos: { n: Number(r?.activosN) || 0, monto: money(Number(r?.activosM) || 0) },
      vencidos: { n: Number(r?.vencidosN) || 0, monto: money(Number(r?.vencidosM) || 0) },
      prox3: { n: Number(r?.prox3N) || 0, monto: money(Number(r?.prox3M) || 0) },
      semana: { n: Number(r?.semanaN) || 0, monto: money(Number(r?.semanaM) || 0) },
      porBanco: porBanco.map((b) => ({ banco: b.banco, n: Number(b.n) || 0, monto: money(Number(b.monto) || 0) })),
      proximos: proximos.map((f) => ({ ...f, diasRest: diasHasta(f.fechaVenc) })),
      /** Por mes: hechos y pendientes (lo que falta debitar), `cobrados` (solo el
       *  mes actual), `atrasados` (de meses anteriores sin cobrar, en el actual) y
       *  `dias`: [{ dia 'YYYY-MM-DD', clase hecho|pendiente|cobrado, n, monto }]. */
      porMes: [...porMes.values()].sort((a, b) => a.mes.localeCompare(b.mes)),
    };
  }

  async getEcheq(id: number) {
    const [f] = await this.db.select(this.selectEcheq())
      .from(proveedorEcheqs)
      .leftJoin(proveedores, eq(proveedores.id, proveedorEcheqs.proveedorId))
      .where(eq(proveedorEcheqs.id, id)).limit(1);
    if (!f) throw new NotFoundException('Echeq inexistente.');
    const [e] = await this.conFacturas([f]);
    return e;
  }

  /**
   * El alta de un echeq hecho. Si viene de «Pagarle» al proveedor (28/10/2026),
   * trae las facturas tildadas y nace cubriéndolas, en la misma transacción: un
   * echeq a medio imputar no queda nunca.
   */
  async crearEcheq(dto: EcheqDto, usuarioId: number | null) {
    /* A un proveedor o, si no lo es (0201), a quien diga el nombre escrito a mano. */
    const destinatario = dto.proveedorId ? '' : (dto.destinatario ?? '').replace(/\s+/g, ' ').trim();
    if (!dto.proveedorId && !destinatario) throw new BadRequestException('Elegí el proveedor o escribí a nombre de quién va el echeq.');
    if (!dto.proveedorId && dto.facturas?.length) throw new BadRequestException('Solo el echeq a un proveedor cubre facturas.');
    if (!dto.fechaVenc) throw new BadRequestException('El echeq necesita su fecha de cobro.');
    if (!(Number(dto.importe) > 0)) throw new BadRequestException('El importe del echeq tiene que ser mayor a 0.');
    if (dto.proveedorId) {
      const [prov] = await this.db.select({ id: proveedores.id }).from(proveedores)
        .where(eq(proveedores.id, dto.proveedorId)).limit(1);
      if (!prov) throw new BadRequestException('Proveedor inválido.');
    }
    await this.exigirEcheqUnico(dto.numero, dto.banco);
    const id = await this.db.transaction(async (tx) => {
      const [e] = await tx.insert(proveedorEcheqs).values({
        numero: (dto.numero ?? '').trim(),
        banco: (dto.banco ?? '').trim(),
        importe: money(dto.importe!),
        fechaEmision: dto.fechaEmision ? fecha0(dto.fechaEmision) : new Date(),
        fechaVenc: fecha0(dto.fechaVenc!),
        proveedorId: dto.proveedorId || null,
        destinatario,
        obs: (dto.obs ?? '').trim(),
      }).returning();
      if (dto.facturas?.length) await this.repartirFacturas(tx, { ...e, proveedorId: dto.proveedorId!, facturas: [] }, dto.facturas, usuarioId);
      return e.id as number;
    });
    return this.getEcheq(id);
  }

  async editarEcheq(id: number, dto: EcheqDto) {
    const e = await this.getEcheq(id);
    if (e.estado === 'cobrado') throw new BadRequestException('El echeq ya se cobró: el pago quedó registrado y no se reescribe.');
    if (e.estado === 'anulado') throw new BadRequestException('Ese echeq está anulado: no se edita.');
    if (e.estado === 'pendiente') {
      throw new BadRequestException('Ese echeq todavía no está confirmado: sus datos se cargan con «Confirmar».');
    }
    if (e.pagoId && dto.importe != null && Math.abs(money(dto.importe) - e.importe) > EPS) {
      throw new BadRequestException(`El importe es el del pago #${e.pagoId}, que ya está registrado: no se cambia desde el echeq.`);
    }
    /* No baja de lo que ya cubre de sus facturas (0205): primero se le sacan facturas. */
    const cubre = money(e.importe - e.sinFactura);
    if (dto.importe != null && cubre - money(dto.importe) > EPS) {
      throw new BadRequestException(
        `El echeq cubre $ ${cubre.toFixed(2)} de sus facturas: no puede ser de menos. Primero sacale facturas con «Facturas».`,
      );
    }
    const fechaVenc = dto.fechaVenc ? fecha0(dto.fechaVenc) : null;
    if (fechaVenc || dto.fechaEmision) {
      this.exigirOrdenFechas(dto.fechaEmision ? fecha0(dto.fechaEmision) : e.fechaEmision, fechaVenc ?? e.fechaVenc);
    }
    if (dto.numero !== undefined || dto.banco !== undefined) {
      await this.exigirEcheqUnico(dto.numero ?? e.numero, dto.banco ?? e.banco, id);
    }
    /* El nombre del que no es proveedor se corrige; el proveedor de un echeq no se cambia. */
    const destinatario = dto.destinatario !== undefined && !e.proveedorId ? dto.destinatario.replace(/\s+/g, ' ').trim() : undefined;
    if (destinatario === '') throw new BadRequestException('Escribí a nombre de quién va el echeq.');
    await this.db.transaction(async (tx) => {
      await tx.update(proveedorEcheqs).set({
        ...(dto.numero !== undefined ? { numero: dto.numero.trim() } : {}),
        ...(dto.banco !== undefined ? { banco: dto.banco.trim() } : {}),
        ...(dto.importe != null ? { importe: money(dto.importe) } : {}),
        ...(dto.fechaEmision ? { fechaEmision: fecha0(dto.fechaEmision) } : {}),
        ...(fechaVenc ? { fechaVenc } : {}),
        ...(dto.obs !== undefined ? { obs: dto.obs.trim() } : {}),
        ...(destinatario !== undefined ? { destinatario } : {}),
      }).where(eq(proveedorEcheqs.id, id));
      /* UN SOLO DATO (0204): la fecha de cobro es el vencimiento de lo que cubre de cada factura. */
      if (fechaVenc) {
        await tx.update(proveedorCompromisos).set({ fechaVenc })
          .where(and(eq(proveedorCompromisos.echeqId, id), eq(proveedorCompromisos.pagado, false)));
      }
    });
    return this.getEcheq(id);
  }

  /**
   * El cambio de estado del echeq. 'cobrado' es EL momento contable: el banco
   * debitó — se crea el pago real (ver `cobrarEcheq`). Los demás estados son
   * seguimiento del papel.
   */
  async estadoEcheq(id: number, estado: string, auth: Sesion) {
    const e = await this.getEcheq(id);
    if (e.estado === estado) return e;
    if (e.estado === 'cobrado') {
      throw new BadRequestException('El echeq ya se cobró: si el pago está mal, se anula desde Pagos (eso lo devuelve a emitido).');
    }
    /*
     * ANULADO ES FINAL (27/9/2026). Antes un echeq anulado se podía pasar a
     * "cobrado" y generaba un pago real de $5.000 por un papel que ya no
     * existía. Si se anuló por error, se carga de nuevo.
     */
    if (e.estado === 'anulado') {
      throw new BadRequestException('Ese echeq está anulado: no vuelve a la cartera. Si se anuló por error, cargalo de nuevo.');
    }
    if (e.estado === 'pendiente') {
      throw new BadRequestException('Ese echeq todavía no está confirmado: primero confirmalo con sus datos reales, o marcá que no lo hiciste.');
    }
    if (estado === 'cobrado') {
      /* EL BANCO NO LO DEBITA ANTES DE SU FECHA: marcarlo cobrado antes
       * registraba un pago fechado en el futuro (probado: uno de 2031). */
      const diaVenc = new Date(e.fechaVenc); diaVenc.setHours(0, 0, 0, 0);
      if (diaVenc.getTime() > hoy0().getTime()) {
        throw new BadRequestException(
          `Ese echeq vence el ${aIso(new Date(e.fechaVenc)).split('-').reverse().join('/')}: el banco no lo debita antes. `
          + 'Se marca cobrado ese día o después.',
        );
      }
      if (e.pagoId) {
        await this.db.update(proveedorEcheqs).set({ estado: 'cobrado' }).where(eq(proveedorEcheqs.id, id));
        return this.getEcheq(id);
      }
      /* A un no proveedor (0201): el banco debitó y no hay cuenta corriente donde imputarlo. */
      if (!e.proveedorId) {
        await this.db.update(proveedorEcheqs).set({ estado: 'cobrado' }).where(eq(proveedorEcheqs.id, id));
        return this.getEcheq(id);
      }
      return this.cobrarEcheq(e, auth);
    }
    if (estado === 'anulado' && e.pagoId) {
      throw new BadRequestException(`Ese echeq ya tiene su pago (#${e.pagoId}): anulá primero el pago, desde el estado de cuenta del proveedor.`);
    }
    await this.db.transaction(async (tx) => {
      const [movido] = await tx.update(proveedorEcheqs).set({ estado: estado as any })
        .where(and(eq(proveedorEcheqs.id, id), eq(proveedorEcheqs.estado, e.estado)))
        .returning({ id: proveedorEcheqs.id });
      if (!movido) throw new BadRequestException('El echeq cambió mientras tanto. Actualizá la pantalla.');
      /* Anulado el papel, sus facturas siguen debiendo (0204): vuelven a Cuentas corrientes. */
      if (estado === 'anulado') await deudaACuentaCorriente(tx, id);
    });
    return this.getEcheq(id);
  }

  /**
   * EL BANCO DEBITÓ (0205): sale UN pago por el importe entero del echeq —lo
   * que de verdad salió del banco—, imputado a lo que todavía falta de cada
   * factura que cubre. Lo que sobra (era por más, o una factura se pagó por
   * otro lado) queda a cuenta del proveedor; en cuenta libre va solo a lo más
   * viejo. El echeq se toma antes de pagar, como la cuota: dos «Cobrar» a la
   * vez no pagan dos veces, y si el pago falla vuelve a la cartera. Sus partes
   * también se toman antes (7/11/2026): el puente las ve pagas y no le carga
   * este pago al echeq pendiente de otra cuota de la misma factura.
   */
  private async cobrarEcheq(e: any, auth: Sesion) {
    const [tomado] = await this.db.update(proveedorEcheqs).set({ estado: 'cobrado' })
      .where(and(eq(proveedorEcheqs.id, e.id), inArray(proveedorEcheqs.estado, ECHEQ_EN_CARTERA)))
      .returning({ id: proveedorEcheqs.id });
    if (!tomado) throw new BadRequestException('Ese echeq ya se cobró (o se está cobrando en este momento). Actualizá la pantalla.');
    const tomadas = (await this.db.update(proveedorCompromisos).set({ pagado: true })
      .where(and(eq(proveedorCompromisos.echeqId, e.id), eq(proveedorCompromisos.pagado, false)))
      .returning({ id: proveedorCompromisos.id })).map((k) => k.id);
    let queda = money(e.importe);
    const imputaciones: Array<{ comprobanteId: number; importe: number }> = [];
    for (const f of e.facturas) {
      const importe = money(Math.min(f.falta, queda));
      if (importe <= EPS) continue;
      imputaciones.push({ comprobanteId: f.comprobanteId, importe });
      queda = money(queda - importe);
    }
    let pago: any;
    try {
      pago = await this.pagos.crear({
        proveedorId: e.proveedorId,
        ...(imputaciones.length ? { destino: 'mercaderia' as const } : {}),
        importe: money(e.importe),
        medio: 'echeq',
        fecha: aIso(e.fechaVenc),
        concepto: `Cobro de echeq ${e.numero || `#${e.id}`}${e.banco ? ` (${e.banco})` : ''}`,
        usuarioId: auth.usuarioId,
        imputaciones,
      } as any, auth.sucursalId, esJefe(auth), false, { cuotasTomadas: tomadas, cobraEcheq: true });
    } catch (err) {
      await this.db.update(proveedorEcheqs).set({ estado: e.estado }).where(eq(proveedorEcheqs.id, e.id));
      if (tomadas.length) {
        await this.db.update(proveedorCompromisos).set({ pagado: false }).where(inArray(proveedorCompromisos.id, tomadas));
      }
      throw err;
    }
    /* Lo que cubría queda pago con este pago (la factura que quedó saldada ya la cerró el puente). */
    await this.db.transaction(async (tx) => {
      await tx.update(proveedorEcheqs).set({ pagoId: pago.id }).where(eq(proveedorEcheqs.id, e.id));
      if (tomadas.length) {
        await tx.update(proveedorCompromisos).set({ pagado: true, pagoId: pago.id }).where(inArray(proveedorCompromisos.id, tomadas));
      }
    });
    return this.getEcheq(e.id);
  }

  /**
   * LAS FACTURAS QUE CUBRE UN ECHEQ (0205, pedido del dueño: el echeq se hace
   * antes y la factura llega días después, y muchas veces uno cubre varias).
   * Se manda la lista entera —0 o ausente la saca— y queda así. En cada
   * factura el echeq toma el lugar de la promesa que había (ver `hacerLugar`).
   */
  async imputarEcheq(id: number, dto: ImputarEcheqDto, usuarioId: number | null) {
    const e = await this.getEcheq(id);
    if (!e.proveedorId) throw new BadRequestException('Ese echeq no es a un proveedor: no tiene facturas que cubrir.');
    if (!ECHEQ_EN_CARTERA.includes(e.estado)) {
      throw new BadRequestException(e.estado === 'pendiente'
        ? 'Ese echeq todavía no está confirmado: primero confirmalo con sus datos reales.'
        : 'Ese echeq ya no está en la cartera: sus facturas no se cambian.');
    }
    if (e.pagoId) throw new BadRequestException(`Ese echeq es del pago #${e.pagoId}: las facturas que paga son las de ese pago.`);
    await this.db.transaction((tx) => this.repartirFacturas(tx, { ...e, proveedorId: e.proveedorId! }, dto.facturas, usuarioId));
    return this.getEcheq(id);
  }

  /**
   * El reparto de un echeq entre facturas, dentro de la transacción de quien
   * llama: cambiar sus facturas, o el alta desde «Pagarle». `e.facturas` es lo
   * que cubre hoy.
   */
  private async repartirFacturas(
    tx: any, e: { id: number; proveedorId: number; importe: number; facturas: { comprobanteId: number | null; etiqueta: string; importe: number }[] },
    facturas: ImputacionEcheqDto[], usuarioId: number | null,
  ) {
    const id = e.id;
    const nuevo = new Map<number, number>();
    for (const f of facturas) nuevo.set(f.comprobanteId, money((nuevo.get(f.comprobanteId) ?? 0) + f.importe));
    const total = money([...nuevo.values()].reduce((a, n) => a + n, 0));
    if (total - e.importe > EPS) {
      throw new BadRequestException(`El echeq es de $ ${money(e.importe).toFixed(2)} y las facturas suman $ ${total.toFixed(2)}.`);
    }
    const docs = await this.pagos.documentosPendientes(e.proveedorId, 'mercaderia', tx);
    const etiqueta = (c: number) => e.facturas.find((f) => f.comprobanteId === c)?.etiqueta
      ?? docs.find((d: any) => d.tipo === 'comprobante' && d.docId === c)?.etiqueta ?? `comprobante #${c}`;
    const antes = new Map<number, number>(e.facturas.map((f) => [f.comprobanteId!, f.importe]));
    /* Primero lo que baja: lo que se le saca a una factura queda libre para otra en el mismo guardado. */
    const cambios = [...new Set([...antes.keys(), ...nuevo.keys()])]
      .map((c) => ({ c, ahora: nuevo.get(c) ?? 0, delta: (nuevo.get(c) ?? 0) - (antes.get(c) ?? 0) }))
      .sort((a, b) => a.delta - b.delta);
    for (const { c, ahora } of cambios) {
      if (ahora <= EPS) {
        await tx.delete(proveedorCompromisos).where(and(
          eq(proveedorCompromisos.echeqId, id), eq(proveedorCompromisos.comprobanteId, c), eq(proveedorCompromisos.pagado, false),
        ));
        continue;
      }
      const doc = docs.find((d: any) => d.tipo === 'comprobante' && d.docId === c);
      if (!doc) throw new BadRequestException(`${etiqueta(c)} ya no debe nada o no es de este proveedor. Actualizá la pantalla.`);
      await this.hacerLugar(tx, id, doc, ahora);
      await imputarEcheqTx(tx, { echeqId: id, proveedorId: e.proveedorId, comprobanteId: c, importe: ahora });
    }
    const legible = (m: Map<number, number>) => [...m].filter(([, n]) => n > EPS)
      .map(([c, n]) => `${etiqueta(c)} $ ${money(n).toFixed(2)}`).join(' · ') || 'ninguna';
    await this.audit.registrar([{
      entidad: 'proveedor', entidadId: e.proveedorId, ambito: 'Echeqs',
      campo: `Echeq #${id}: facturas que cubre`,
      antes: legible(antes),
      despues: legible(nuevo),
      usuarioId,
    }], tx);
  }

  /**
   * EL ECHEQ OCUPA EL LUGAR DE LA PROMESA QUE HABÍA (0205). Lo pendiente de una
   * factura nunca pasa de su saldo: si con esta parte del echeq se pasa, se
   * achica lo que había —la cuenta corriente, o el echeq automático que nadie
   * confirmó (que se cae si queda en cero)—, desde lo que vence último. Lo que
   * cubre otro echeq ya hecho es un papel en el banco y no se toca: si no hay
   * lugar, no se imputa.
   */
  private async hacerLugar(tx: any, echeqId: number, doc: { docId: number; etiqueta: string; saldo: number }, importe: number) {
    const otros = await tx.select({
      id: proveedorCompromisos.id,
      importe: proveedorCompromisos.importe,
      echeqId: proveedorCompromisos.echeqId,
      echeqEstado: sql<string | null>`(select e.estado::text from proveedor_echeqs e where e.id = proveedor_compromisos.echeq_id)`,
    }).from(proveedorCompromisos).where(and(
      eq(proveedorCompromisos.comprobanteId, doc.docId),
      eq(proveedorCompromisos.pagado, false),
      or(isNull(proveedorCompromisos.echeqId), ne(proveedorCompromisos.echeqId, echeqId)),
    )).orderBy(desc(proveedorCompromisos.fechaVenc), desc(proveedorCompromisos.id));
    const firme = (k: any) => !!k.echeqId && k.echeqEstado !== 'pendiente';
    const deOtros = money(otros.filter(firme).reduce((a: number, k: any) => a + k.importe, 0));
    const lugar = money(doc.saldo - deOtros);
    if (importe - lugar > EPS) {
      throw new BadRequestException(
        `${doc.etiqueta} debe $ ${money(doc.saldo).toFixed(2)}${deOtros > EPS ? ` y otros echeqs ya le cubren $ ${deOtros.toFixed(2)}` : ''}: `
        + `este puede cubrirle hasta $ ${Math.max(0, lugar).toFixed(2)}.`,
      );
    }
    let exceso = money(otros.reduce((a: number, k: any) => a + k.importe, 0) + importe - doc.saldo);
    for (const k of otros) {
      if (exceso <= EPS) break;
      if (firme(k)) continue;
      const queda = money(k.importe - Math.min(k.importe, exceso));
      exceso = money(exceso - (k.importe - queda));
      // Los centavos que el echeq no cubre no siguen como promesa (26/12/2026, ver `pagos/redondeo.ts`).
      if (queda < TOPE_REDONDEO) {
        await tx.delete(proveedorCompromisos).where(eq(proveedorCompromisos.id, k.id));
        if (k.echeqId) await tx.delete(proveedorEcheqs).where(and(eq(proveedorEcheqs.id, k.echeqId), eq(proveedorEcheqs.estado, 'pendiente')));
        continue;
      }
      await tx.update(proveedorCompromisos).set({ importe: queda }).where(eq(proveedorCompromisos.id, k.id));
      if (k.echeqId) {
        await tx.update(proveedorEcheqs).set({ importe: queda })
          .where(and(eq(proveedorEcheqs.id, k.echeqId), eq(proveedorEcheqs.estado, 'pendiente')));
      }
    }
  }

  /** «Pendiente · $X · cobra 10/11/2026» y parecidos, para la auditoría. */
  private legibleEcheq(x: { numero?: string; banco?: string; importe: number; fechaVenc: Date }) {
    const papel = x.numero && !x.numero.startsWith('PEND-') ? `N° ${x.numero}${x.banco ? ` (${x.banco})` : ''} · ` : '';
    return `${papel}$ ${money(x.importe).toFixed(2)} · cobra ${aIso(new Date(x.fechaVenc)).split('-').reverse().join('/')}`;
  }

  /**
   * CONFIRMAR EL ECHEQ AUTOMÁTICO (0204): el dueño lo hizo de verdad, y acá
   * van los datos del papel; recién ahí pasa a la cartera como emitido. Un
   * solo dato para cada cosa: la fecha de cobro es el vencimiento de su
   * compromiso, y si lo hizo por MENOS de lo que decía, el compromiso baja a
   * ese importe y el resto queda como deuda común en Cuentas corrientes, con
   * el vencimiento que tenía. Por más no: el echeq paga su factura.
   */
  async confirmarEcheq(id: number, dto: ConfirmarEcheqDto, usuarioId: number | null) {
    const numero = dto.numero.trim();
    const banco = dto.banco.trim();
    if (!numero || numero.toUpperCase().startsWith('PEND-')) throw new BadRequestException('Escribí el número real del echeq.');
    if (!banco || banco.toLowerCase() === 'a definir') throw new BadRequestException('Escribí el banco del echeq.');
    const importe = money(dto.importe);
    const fechaVenc = fecha0(dto.fechaVenc);
    const fechaEmision = dto.fechaEmision ? fecha0(dto.fechaEmision) : hoy0();
    if (fechaVenc.getTime() < fechaEmision.getTime()) {
      throw new BadRequestException('La fecha de cobro no puede ser anterior a la emisión del echeq.');
    }
    const e = await this.getEcheq(id);
    if (e.estado !== 'pendiente') throw new BadRequestException('Ese echeq ya no está pendiente de confirmar. Actualizá la pantalla.');
    // El automático tiene un solo compromiso: la cuota de la factura con la que nació.
    const [suyo] = await this.db.select({ id: proveedorCompromisos.id }).from(proveedorCompromisos)
      .where(eq(proveedorCompromisos.echeqId, id)).orderBy(desc(proveedorCompromisos.id)).limit(1);
    const k = suyo ? await this.getCompromiso(suyo.id) : null;
    if (k) {
      if (k.pagado) throw new BadRequestException('Esa factura ya se pagó: el echeq no hace falta.');
      if (importe - k.importe > EPS) {
        throw new BadRequestException(
          `El echeq paga esta factura: puede ser de hasta $ ${money(k.importe).toFixed(2)}. Si hiciste uno por más, cargá la diferencia como otro echeq.`,
        );
      }
      this.exigirOrdenFechas(k.fechaEmision, fechaVenc);
    }
    /* El resto nunca pasa de lo que la factura todavía debe: si se pagó una parte por otro lado,
     * no vuelve a Cuentas corrientes una deuda que ya no existe. */
    const libre = k?.comprobanteId ? await this.exigirTopeCuotas(k.comprobanteId, k.proveedorId, k.id, importe) : Infinity;
    const falta = k ? Math.max(0, money(Math.min(k.importe, libre) - importe)) : 0;
    // Un echeq redondeado paga la factura: menos de $10 no quedan como deuda (26/12/2026).
    const resto = falta < TOPE_REDONDEO ? 0 : falta;
    await this.exigirEcheqUnico(numero, banco, id);

    await this.db.transaction(async (tx) => {
      /* EL PRIMERO GANA: dos «Confirmar» a la vez, o el pago que saldó la factura mientras tanto. */
      const [tomado] = await tx.update(proveedorEcheqs).set({
        estado: 'emitido', numero, banco, importe, fechaEmision, fechaVenc, obs: (dto.obs ?? '').trim(),
      }).where(and(eq(proveedorEcheqs.id, id), eq(proveedorEcheqs.estado, 'pendiente')))
        .returning({ id: proveedorEcheqs.id });
      if (!tomado) throw new BadRequestException('Ese echeq ya se confirmó o se dio de baja mientras tanto. Actualizá la pantalla.');
      if (k) {
        const [vivo] = await tx.update(proveedorCompromisos).set({ importe, fechaVenc })
          .where(and(eq(proveedorCompromisos.id, k.id), eq(proveedorCompromisos.pagado, false)))
          .returning({ id: proveedorCompromisos.id });
        if (!vivo) throw new BadRequestException('Esa factura se pagó mientras tanto: el echeq no hace falta. Actualizá la pantalla.');
        if (resto > EPS) {
          await tx.insert(proveedorCompromisos).values({
            proveedorId: k.proveedorId,
            comprobanteId: k.comprobanteId,
            importe: resto,
            fechaEmision: k.fechaEmision,
            fechaVenc: k.fechaVenc,
            origen: k.origen,
            cuota: k.cuota,
            cuotas: k.cuotas,
            obs: `Lo que no cubrió el echeq N° ${numero} (${banco}).`,
          });
        }
      }
      if (e.proveedorId) {
        await this.audit.registrar([{
          entidad: 'proveedor', entidadId: e.proveedorId, ambito: 'Echeqs',
          campo: `Echeq #${id} confirmado`,
          antes: `Pendiente · ${this.legibleEcheq(e)}`,
          despues: this.legibleEcheq({ numero, banco, importe, fechaVenc })
            + (resto > EPS ? ` · el resto ($ ${resto.toFixed(2)}) quedó en Cuentas corrientes` : ''),
          usuarioId,
        }], tx);
      }
    });
    return this.getEcheq(id);
  }

  /**
   * «NO LO HICE» (0204): el echeq automático no se hizo. Se da de baja —queda
   * en Anulados con el porqué— y la deuda vuelve a Cuentas corrientes como
   * deuda común: no se pierde, se paga como se pague.
   */
  async descartarEcheq(id: number, usuarioId: number | null) {
    const e = await this.getEcheq(id);
    if (e.estado !== 'pendiente') {
      throw new BadRequestException('Solo se da de baja así un echeq pendiente de confirmar; uno ya emitido se anula.');
    }
    await this.db.transaction(async (tx) => {
      const [tomado] = await tx.update(proveedorEcheqs)
        .set({ estado: 'anulado', obs: 'No se hizo: la deuda volvió a Cuentas corrientes.' })
        .where(and(eq(proveedorEcheqs.id, id), eq(proveedorEcheqs.estado, 'pendiente')))
        .returning({ id: proveedorEcheqs.id });
      if (!tomado) throw new BadRequestException('Ese echeq ya se confirmó o se dio de baja mientras tanto. Actualizá la pantalla.');
      await deudaACuentaCorriente(tx, id);
      if (e.proveedorId) {
        await this.audit.registrar([{
          entidad: 'proveedor', entidadId: e.proveedorId, ambito: 'Echeqs',
          campo: `Echeq #${id}: no se hizo`,
          antes: `Pendiente · ${this.legibleEcheq(e)}`,
          despues: 'Dado de baja: la deuda volvió a Cuentas corrientes',
          usuarioId,
        }], tx);
      }
    });
    return this.getEcheq(id);
  }

  /**
   * UN PAPEL, UNA FILA (27/9/2026): el mismo número del mismo banco cargado
   * dos veces es el mismo echeq, y al cobrarse los dos se pagaba dos veces.
   * Los "a completar" (PEND-…) y los anulados no cuentan.
   */
  private async exigirEcheqUnico(numero?: string, banco?: string, exceptoId?: number) {
    const n = (numero ?? '').trim();
    if (!n || n.startsWith('PEND-')) return;
    const conds: any[] = [
      sql`lower(trim(${proveedorEcheqs.numero})) = lower(${n})`,
      sql`lower(trim(${proveedorEcheqs.banco})) = lower(${(banco ?? '').trim()})`,
      ne(proveedorEcheqs.estado, 'anulado'),
    ];
    if (exceptoId) conds.push(ne(proveedorEcheqs.id, exceptoId));
    const [ya] = await this.db.select({ id: proveedorEcheqs.id }).from(proveedorEcheqs).where(and(...conds)).limit(1);
    if (ya) {
      throw new BadRequestException(`Ese echeq ya está cargado (echeq #${ya.id}, número ${n}${banco ? ` de ${banco}` : ''}).`);
    }
  }

  async borrarEcheq(id: number) {
    const e = await this.getEcheq(id);
    if (e.estado === 'cobrado' || e.pagoId) {
      throw new BadRequestException('El echeq ya se cobró: tiene un pago atrás. Anulá el pago primero si está mal.');
    }
    if (e.estado === 'pendiente') {
      throw new BadRequestException('Un echeq pendiente no se borra: marcá «No lo hice» y la deuda vuelve a Cuentas corrientes.');
    }
    /* Lo que cubría de sus facturas vuelve a Cuentas corrientes: la FK de `echeq_id` lo suelta (SET NULL). */
    await this.db.delete(proveedorEcheqs).where(eq(proveedorEcheqs.id, id));
    return { ok: true };
  }

  /* ==================================================================== *
   * Estado de cuenta (EDOC)
   * ==================================================================== */

  /**
   * La foto global: una fila por proveedor con movimiento. El saldo usa LA
   * MISMA fórmula que `cuenta()` de pagos (mercadería + gastos − pagos) más
   * los ajustes manuales — está una sola vez acá y una sola vez allá, y las
   * dos suman los mismos conjuntos: cambiarla en un lado sin el otro es el
   * bug de "los números no cuadran entre pantallas" de la app vieja.
   */
  async edocGlobal() {
    const [mov, pend, echeqAgg, provs] = await Promise.all([
      this.movimientosCuenta(),
      this.pendientesConCuenta(),
      /* Lo que los echeqs hechos no cubren de ninguna factura (0205): igual se va a debitar. */
      this.db.select({
        proveedorId: proveedorEcheqs.proveedorId,
        sinFactura: sql<number>`coalesce(sum(${sinFacturaEcheq}), 0)`,
      }).from(proveedorEcheqs)
        .where(inArray(proveedorEcheqs.estado, ECHEQ_EN_CARTERA))
        .groupBy(proveedorEcheqs.proveedorId),
      this.db.select({
        id: proveedores.id, nombre: proveedores.nombre, diasPago: proveedores.diasPago,
        modoCuenta: proveedores.modoCuenta, medioHabitual: proveedores.medioHabitual,
        conciliadoHasta: proveedores.conciliadoHasta,
        proveeMercaderia: proveedores.proveeMercaderia,
      }).from(proveedores).orderBy(proveedores.nombre),
    ]);

    /*
     * LA FACTURA IMPAGA MÁS VIEJA, CON SUS NOTAS (28/9/2026). De acá sale el
     * estado "vencido" (fecha + días de pago del proveedor). Se miraba
     * `total − pagado`, así que una factura que una NC dejó en cero seguía
     * "impaga" y marcaba vencido a un proveedor al día. Se calcula en JS, igual
     * que la bandeja de pagos (ver el porqué en `documentosPendientes`).
     */
    const abiertas = await this.db.select({
      id: comprobantes.id, proveedorId: comprobantes.proveedorId, fecha: comprobantes.fecha,
      total: comprobantes.total, pagado: comprobantes.pagado,
    }).from(comprobantes).where(and(
      eq(comprobantes.estado, 'confirmado'),
      inArray(comprobantes.tipo, ['factura', 'liquidacion', 'nota_debito']),
      sql`${comprobantes.total} - ${comprobantes.pagado} > ${EPS}`,
    ));
    const notas = abiertas.length ? await this.db.select({
      ref: comprobantes.refComprobanteId, tipo: comprobantes.tipo, total: comprobantes.total,
    }).from(comprobantes).where(and(
      inArray(comprobantes.refComprobanteId, abiertas.map((c) => c.id)),
      inArray(comprobantes.tipo, ['nota_credito', 'nota_debito']),
      eq(comprobantes.estado, 'confirmado'),
    )) : [];
    const ajusteNotas = new Map<number, number>();
    for (const n of notas) ajusteNotas.set(n.ref!, (ajusteNotas.get(n.ref!) ?? 0) + (n.tipo === 'nota_debito' ? n.total : -n.total));
    const impagaComp = new Map<number, Date>();
    for (const c of abiertas) {
      if (money(c.total + (ajusteNotas.get(c.id) ?? 0) - c.pagado) <= EPS) continue;
      const prev = impagaComp.get(c.proveedorId);
      if (!prev || c.fecha < prev) impagaComp.set(c.proveedorId, c.fecha);
    }

    const mEcheq = new Map(echeqAgg.filter((x) => x.proveedorId != null).map((x) => [x.proveedorId as number, x]));
    /* Lo comprometido, con lo pagado a cuenta ya descontado (ver `pendientesConCuenta`). */
    const mComprom = new Map<number, number>();
    for (const k of pend.values()) mComprom.set(k.proveedorId, money((mComprom.get(k.proveedorId) ?? 0) + k.falta));

    const hoy = hoy0();
    const filas: any[] = [];
    for (const p of provs) {
      const { mercaderia, gastos: gastosTot, pagado, ajustes } = mov.partes(p.id);
      const pendientes = money((mComprom.get(p.id) ?? 0) + (Number(mEcheq.get(p.id)?.sinFactura) || 0));
      if (!mercaderia && !gastosTot && !pagado && !ajustes && !pendientes) continue;
      /*
       * ESTA VITRINA ES LA CUENTA POR PAGAR DE LA MERCADERÍA (decisión del
       * dueño, 17/8): el proveedor que SOLO factura gastos —el plomero, la
       * imprenta— no va acá; su cuenta se mira en Gastos. Se lo deja fuera por
       * la marca del padrón, pero con una salvaguarda: si igual tiene algún
       * comprobante de compra confirmado, entra. Filtrar solo por la marca
       * escondería deuda real el día que alguien le destilde "provee
       * mercadería" a un proveedor que ya tiene facturas cargadas.
       */
      if (!p.proveeMercaderia && !mov.comp.has(p.id)) continue;
      const saldo = mov.saldo(p.id);

      let estado: 'a_favor' | 'al_dia' | 'pendiente' | 'vencido' = 'al_dia';
      /* Días desde que venció la factura impaga más vieja (11/11/2026, pedido del dueño). */
      let diasVencido: number | null = null;
      if (saldo < -EPS) estado = 'a_favor';
      else if (saldo > EPS) {
        estado = 'pendiente';
        const desdeRaw = impagaComp.get(p.id) ?? mov.gasto.get(p.id)?.impagaDesde ?? null;
        if (desdeRaw && p.diasPago != null && p.diasPago > 0) {
          const desde = new Date(desdeRaw);
          const pasados = hoy.getTime() - desde.getTime();
          if (!Number.isNaN(desde.getTime()) && pasados > p.diasPago * 86400000) {
            estado = 'vencido';
            const dia0 = new Date(desde); dia0.setHours(0, 0, 0, 0); // por días de calendario: la factura trae hora
            diasVencido = Math.max(1, Math.round((hoy.getTime() - dia0.getTime()) / 86400000) - p.diasPago);
          }
        }
      }

      filas.push({
        id: p.id,
        nombre: p.nombre,
        diasPago: p.diasPago,
        modoCuenta: p.modoCuenta,
        medioHabitual: p.medioHabitual,
        conciliadoHasta: p.conciliadoHasta,
        mercaderia, gastos: gastosTot, ajustes, pagado,
        saldo,
        compromisosPendientes: pendientes,
        saldoProyectado: money(saldo - pendientes),
        ultimoPago: mov.pago.get(p.id)?.ultimoPago ?? null,
        estado,
        diasVencido,
      });
    }
    return filas;
  }

  /**
   * El mayor de UN proveedor: cada movimiento al DEBE o al HABER, la
   * antigüedad FIFO de la deuda, sus compromisos pendientes y sus cuentas.
   */
  async edocProveedor(proveedorId: number) {
    const [prov] = await this.db.select().from(proveedores)
      .where(eq(proveedores.id, proveedorId)).limit(1);
    if (!prov) throw new NotFoundException('Proveedor inexistente.');

    const [comps, gs, pgs, ajs, formasTodas, compromisos, cuentas, docsPendientes, corteCoffit, deCuentaDisp, echeqs, pend, imps] = await Promise.all([
      this.db.select().from(comprobantes).where(and(
        eq(comprobantes.proveedorId, proveedorId),
        eq(comprobantes.estado, 'confirmado'),
        inArray(comprobantes.tipo, ['factura', 'liquidacion', 'nota_debito', 'nota_credito']),
      )),
      this.db.select().from(gastos).where(and(
        eq(gastos.proveedorId, proveedorId), ne(gastos.estado, 'anulado'),
      )),
      /* Explícito y con los dos join: la pantalla del mayor muestra QUIÉN
       * registró cada pago, de qué turno salió y cuánto quedó sin aplicar —
       * con `select()` pelado no venía nada de eso. */
      this.db.select({
        id: proveedorPagos.id,
        fecha: proveedorPagos.fecha,
        creadoEn: proveedorPagos.creadoEn,
        medio: proveedorPagos.medio,
        importe: proveedorPagos.importe,
        aplicado: proveedorPagos.aplicado,
        destino: proveedorPagos.destino,
        concepto: proveedorPagos.concepto,
        referencia: proveedorPagos.referencia,
        cajaSesionId: proveedorPagos.cajaSesionId,
        esFlete: proveedorPagos.esFlete,
        cambioPor: proveedorPagos.cambioPor,
        cuentaPropiaNombre: nombreCuentaSql('proveedor_pagos'),
        /* El depósito del colaborador que lo originó (0262): su foto se mira desde acá. */
        depositoId: sql<number | null>`(select d.id from depositos d join cashflow_movimientos dm on dm.id = d.movimiento_id
          where dm.pago_id = "proveedor_pagos"."id" limit 1)`,
        usuarioNombre: sql<string>`coalesce(${usuarios.nombre}, '')`,
        sucursalNombre: sql<string>`coalesce(${sucursales.nombre}, '')`,
      }).from(proveedorPagos)
        .leftJoin(usuarios, eq(usuarios.id, proveedorPagos.usuarioId))
        .leftJoin(sucursales, eq(sucursales.id, proveedorPagos.sucursalId))
        .leftJoin(cuentasPropias, eq(cuentasPropias.id, proveedorPagos.cuentaPropiaId))
        .where(and(
          eq(proveedorPagos.proveedorId, proveedorId), eq(proveedorPagos.estado, 'activo'),
        )),
      this.db.select().from(proveedorAjustes).where(eq(proveedorAjustes.proveedorId, proveedorId)),
      this.db.select({
        pagoId: pagoFormas.pagoId, medio: pagoFormas.medio, importe: pagoFormas.importe, fecha: pagoFormas.fecha,
        cuentaPropiaNombre: nombreCuentaSql('pago_formas'),
      }).from(pagoFormas)
        .leftJoin(cuentasPropias, eq(cuentasPropias.id, pagoFormas.cuentaPropiaId))
        .where(inArray(pagoFormas.pagoId,
          this.db.select({ id: proveedorPagos.id }).from(proveedorPagos)
            .where(and(eq(proveedorPagos.proveedorId, proveedorId), eq(proveedorPagos.estado, 'activo'))) as any)),
      this.db.select(this.selectCompromiso())
        .from(proveedorCompromisos)
        .leftJoin(proveedores, eq(proveedores.id, proveedorCompromisos.proveedorId))
        .leftJoin(comprobantes, eq(comprobantes.id, proveedorCompromisos.comprobanteId))
        .where(and(eq(proveedorCompromisos.proveedorId, proveedorId), eq(proveedorCompromisos.pagado, false)))
        .orderBy(proveedorCompromisos.fechaVenc),
      this.db.select().from(proveedorCuentas).where(eq(proveedorCuentas.proveedorId, proveedorId)),
      /* Lo que TODAVÍA se le debe, documento por documento y con el saldo real
       * (las notas ya descontadas). Es la misma lista que ofrece la bandeja de
       * pago: la pantalla paga desde acá y no puede ofrecer algo distinto de lo
       * que la aplicación va a aceptar. */
      this.pagos.documentosPendientes(proveedorId),
      sinIvaHasta(this.db),
      /* Qué pagos son transferencias a una cuenta disponible (vivas), y de cuál. */
      this.db.select({
        pagoId: cuentaDisponiblePagos.proveedorPagoId, cuentaId: cuentasDisponibles.id,
        titular: cuentasDisponibles.titular, cbuAlias: cuentasDisponibles.cbuAlias, objetivo: cuentasDisponibles.importe,
      }).from(cuentaDisponiblePagos)
        .innerJoin(cuentasDisponibles, eq(cuentasDisponibles.id, cuentaDisponiblePagos.cuentaId))
        .where(and(eq(cuentasDisponibles.proveedorId, proveedorId), isNull(cuentaDisponiblePagos.anuladoEn))),
      /* Los echeqs que todavía no se debitaron (0205), con las facturas que cubren. */
      this.listarEcheqs({ filtro: 'activos', proveedorId }),
      /* Lo que falta de cada vencimiento, con lo pagado a cuenta descontado (ver `pendientesConCuenta`). */
      this.pendientesConCuenta(proveedorId),
      /* Cada peso aplicado de sus pagos vivos: con esto cada factura dice qué la pagó. */
      this.db.select({
        pagoId: proveedorImputaciones.pagoId, importe: proveedorImputaciones.importe,
        comprobanteId: proveedorImputaciones.comprobanteId, gastoId: proveedorImputaciones.gastoId, ajusteId: proveedorImputaciones.ajusteId,
      }).from(proveedorImputaciones)
        .innerJoin(proveedorPagos, eq(proveedorPagos.id, proveedorImputaciones.pagoId))
        .where(and(eq(proveedorPagos.proveedorId, proveedorId), eq(proveedorPagos.estado, 'activo')))
        .orderBy(proveedorImputaciones.id),
    ]);

    /* Lo que a Coffit le queda de cada factura impaga (4/12/2026): al pagarla se
     * puede elegir que esa parte la transfiera Coffit. */
    const coffitPendiente = await this.pagos.parteCoffitPendiente(
      this.db, docsPendientes.filter((doc: any) => doc.tipo === 'comprobante').map((doc: any) => doc.docId),
    );
    const formasPorPago = new Map<number, any[]>();
    for (const f of formasTodas) {
      const arr = formasPorPago.get(f.pagoId) ?? [];
      arr.push({ medio: f.medio, importe: f.importe, fecha: f.fecha, cuentaPropiaNombre: f.cuentaPropiaNombre });
      formasPorPago.set(f.pagoId, arr);
    }

    /* El "queda debiendo" de cada factura, con sus notas descontadas (28/9/2026):
     * el mismo saldo que ofrece la bandeja de pago. */
    const saldoVivo = new Map<number, number>(
      docsPendientes.filter((d: any) => d.tipo === 'comprobante').map((d: any) => [d.docId, money(d.saldo)]),
    );
    const $ = (n: number) => `$${money(n).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const movs: any[] = [];
    for (const c of comps) {
      const esNc = c.tipo === 'nota_credito';
      movs.push({
        kind: esNc ? 'nc' : 'comprobante',
        id: c.id,
        tipoDoc: c.tipo, // el ERP abre el detalle y sabe si es una liquidación
        fecha: c.fecha,
        asentado: c.fechaCarga,
        etiqueta: etiquetaDoc(c),
        detalle: c.observaciones || '',
        debe: esNc ? 0 : money(c.total),
        haber: esNc ? money(c.total) : 0,
        saldoDoc: esNc ? null : (saldoVivo.get(c.id) ?? 0),
        /* Cómo se acordó la compra (15/12/2026): se fija al cargarla —saldada en el acto o en cuenta corriente— y
         * no cambia cuando después se paga. Solo la factura y la liquidación: la ND ajusta otra deuda. */
        condicionPago: c.tipo === 'factura' || c.tipo === 'liquidacion' ? c.condicionPago : null,
        /* La parte comprada para Coffit (14/10/2026): la MISMA cifra que suma su
         * cuenta corriente —a precio final desde 0176—. Solo informa: el
         * proveedor cobra la factura entera, así que no cambia este saldo. */
        paraCoffit: money(segunCorte(corteCoffit, c.cuentaFecha ?? c.fecha, c.netoCafeteria, c.finalCafeteria)),
      });
    }
    for (const g of gs) {
      // La NC de un gasto se guarda en negativo (27/9/2026): va al HABER.
      const esNc = g.total < 0;
      movs.push({
        kind: esNc ? 'nc_gasto' : 'gasto',
        id: g.id,
        fecha: g.fecha,
        asentado: g.fechaCarga,
        etiqueta: `${esNc ? 'NC de gasto' : 'Gasto'} #${g.id}${g.numero ? ` · ${g.numero}` : ''}`,
        detalle: g.descripcion || '',
        debe: esNc ? 0 : money(g.total),
        haber: esNc ? money(-g.total) : 0,
        saldoDoc: esNc ? null : money(g.total - g.pagado),
        /* Gasto cargado con Negocio: Coffit → todo es de Coffit, con la fórmula de
         * su cuenta corriente (el total desde 0176). En positivo. */
        paraCoffit: g.negocio === 'cafeteria'
          ? money(Math.abs(segunCorte(corteCoffit, g.cuentaFecha ?? g.fecha, g.total - g.iva - g.percDgi - g.percDgr, g.total)))
          : 0,
      });
    }
    /*
     * LAS TRANSFERENCIAS DE UNA CUENTA DISPONIBLE, EN UN SOLO RENGLÓN (23/10/2026,
     * pedido del dueño): los clientes la van llenando de a muchas transferencias
     * (cada cobro deja su pago al proveedor), y para el proveedor es UN pago: el
     * total que entró a esa cuenta. Sale con la fecha de la última transferencia
     * y la suma de lo pagado y lo aplicado, así el saldo y los totales son los
     * mismos que sumando de a uno. Cada transferencia, con su cliente y su venta,
     * se ve en Proveedores › Cuentas disponibles. No se anula desde acá: cada
     * transferencia muere con su venta.
     */
    /* A qué papel fue cada pago (30/11/2026): se dice en su renglón. */
    const destinos = await this.pagos.destinosDe(pgs.map((p) => p.id));
    const cuentaDe = new Map(deCuentaDisp.map((x) => [x.pagoId, x]));
    const porCuenta = new Map<number, any>();
    for (const p of pgs) {
      const cd = cuentaDe.get(p.id);
      if (!cd) continue;
      const g = porCuenta.get(cd.cuentaId) ?? {
        kind: 'pago', id: p.id, agrupado: true, medio: 'transferencia', formas: [], debe: 0, haber: 0, aplicado: 0,
        esFlete: false, cuenta: cd, transferencias: 0, desde: p.fecha, fecha: p.fecha, asentado: null,
        destinos: [] as DestinoPago[][],
      };
      g.destinos.push(destinos.get(p.id) ?? []);
      /* El grupo se asentó con su última transferencia. */
      if (p.creadoEn && (!g.asentado || p.creadoEn > g.asentado)) g.asentado = p.creadoEn;
      g.id = Math.min(g.id, p.id);
      g.haber = money(g.haber + p.importe);
      g.aplicado = money(g.aplicado + p.aplicado);
      g.transferencias += 1;
      if (p.fecha < g.desde) g.desde = p.fecha;
      if (p.fecha > g.fecha) g.fecha = p.fecha;
      porCuenta.set(cd.cuentaId, g);
    }
    const dia = (f: Date) => f.toLocaleDateString('es-AR', { timeZone: ZONA_AR, day: '2-digit', month: '2-digit' });
    for (const g of porCuenta.values()) {
      const { cuenta: c, transferencias: n, desde, destinos: delGrupo, ...mov } = g;
      const falta = money(c.objetivo - g.haber);
      movs.push({
        ...mov,
        etiqueta: 'Pago (transferencias de clientes)',
        detalle: [
          `Cuenta disponible ${c.titular || 'del proveedor'}${c.cbuAlias ? ` · ${c.cbuAlias}` : ''}`,
          n === 1 ? '1 transferencia' : `${n} transferencias del ${dia(desde)} al ${dia(g.fecha)}`,
          falta > EPS ? `en curso: faltan ${$(falta)} de ${$(c.objetivo)}` : null,
        ].filter(Boolean).join(' · '),
        transferencias: n,
        sinAplicar: money(g.haber - g.aplicado),
        aplicadoA: juntarDestinos(delGrupo),
      });
    }
    /* «Modificar el pago» (19/11/2026): la última corrección de cada uno, leída de la auditoría. */
    const modificados = new Map<number, { fecha: Date; usuario: string }>();
    for (const r of ((await this.db.execute(sql`
      select distinct on (pago) pago, fecha, usuario from (
        select substring(a.detalle from '^Pago #([0-9]+)')::int as pago, a.fecha, coalesce(u.nombre, '') as usuario
        from auditoria a left join usuarios u on u.id = a.usuario_id
        where a.entidad = 'proveedor' and a.entidad_id = ${proveedorId} and a.ambito = 'Pago modificado'
      ) x where pago is not null order by pago, fecha desc`)).rows as any[])) {
      modificados.set(Number(r.pago), { fecha: r.fecha, usuario: r.usuario });
    }
    /* EL ECHEQ DE CADA PAGO (22/12/2026, pedido del dueño: «que me permita ver
     * el echeq»): el que se cobró con ese pago. Puede ser más de uno (dos
     * echeqs cobrados el mismo día con un solo pago, caso WAKAS). Va acá y no
     * por /echeqs: el estado de cuenta no exige el permiso de la cartera. */
    const echeqsDe = new Map<number, any[]>();
    const idsPago = pgs.map((p) => p.id);
    if (idsPago.length) {
      const filas = await this.db.select(this.selectEcheq())
        .from(proveedorEcheqs)
        .leftJoin(proveedores, eq(proveedores.id, proveedorEcheqs.proveedorId))
        .where(inArray(proveedorEcheqs.pagoId, idsPago))
        .orderBy(proveedorEcheqs.fechaVenc, proveedorEcheqs.id);
      for (const e of filas) echeqsDe.set(e.pagoId!, [...(echeqsDe.get(e.pagoId!) ?? []), e]);
    }
    /* El flete se nombra por lo que es. En el mayor no es un detalle
     * cosmético: leído de arriba abajo tiene que poder explicar por qué a
     * una factura de $100.000 se le terminaron pagando $80.000. */
    const etiquetaPago = (p: (typeof pgs)[number]) => {
      const formas = formasPorPago.get(p.id) ?? [];
      return p.esFlete
        ? `Flete (${p.medio})`
        : formas.length > 1
          ? `Pago mixto (${formas.map((f) => f.medio).join(' + ')})`
          : p.medio === 'pago_coffit' ? 'Pago (lo pagó Coffit)' : `Pago (${p.medio})`;
    };
    for (const p of pgs) {
      if (cuentaDe.has(p.id)) continue;
      const formas = formasPorPago.get(p.id) ?? [];
      movs.push({
        kind: 'pago',
        id: p.id,
        fecha: p.fecha,
        asentado: p.creadoEn,
        etiqueta: etiquetaPago(p),
        detalle: p.concepto || '',
        debe: 0,
        haber: money(p.importe),
        esFlete: p.esFlete,
        /* Efectivo por transferencia (0175): quién hizo el cambio. */
        cambioPor: p.cambioPor,
        /* De qué cuenta propia salió la transferencia (0207); en un pago mixto, en cada parte. */
        cuentaPropiaNombre: p.cuentaPropiaNombre,
        depositoId: p.depositoId,
        formas,
        /* El pago se puede ANULAR desde el mayor, y solo si no tiene nada
         * aplicado: `sinAplicar` es lo que la pantalla mira para no ofrecer un
         * botón que la API va a rechazar. */
        medio: p.medio,
        destino: p.destino,
        aplicado: money(p.aplicado),
        sinAplicar: money(p.importe - p.aplicado),
        aplicadoA: destinos.get(p.id) ?? [],
        referencia: p.referencia || '',
        cajaSesionId: p.cajaSesionId,
        usuarioNombre: p.usuarioNombre || '',
        sucursalNombre: p.sucursalNombre || '',
        modificado: modificados.get(p.id) ?? null,
        echeqs: echeqsDe.get(p.id) ?? [],
      });
    }
    /* LAS FACTURAS DEL MES (0158), a la vista y en CERO: son el papel fiscal de
     * las entregas del mes, que ya están arriba como liquidaciones (lo que se
     * paga, sin IVA). Su comisión, si cobra, es otra liquidación. */
    const delMes = await this.db.select({ f: facturacionesMesFacturas, mes: facturacionesMes.mes })
      .from(facturacionesMesFacturas)
      .innerJoin(facturacionesMes, eq(facturacionesMes.id, facturacionesMesFacturas.facturacionId))
      .where(and(eq(facturacionesMesFacturas.proveedorId, proveedorId), eq(facturacionesMesFacturas.activa, true)));
    for (const { f, mes } of delMes) {
      movs.push({
        kind: 'factura_mes',
        id: f.id,
        fecha: f.fecha,
        asentado: f.creadoEn,
        etiqueta: `Factura ${f.letra} ${f.puntoVenta}-${String(f.numero).padStart(8, '0')}`,
        detalle: `Factura de las entregas de ${nombreMes(mes)} por ${$(f.total)}${f.iva > 0 ? ` (IVA ${$(f.iva)}: crédito fiscal)` : ''}. `
          + `No suma deuda: se pagan las entregas sin IVA${f.comision > 0 ? ` y la comisión (${$(f.comision)})` : ''}.`,
        debe: 0,
        haber: 0,
      });
    }
    /* Lo que los pagos ya cubrieron de cada ajuste al debe (0249): el resto se ve como «Queda debiendo». */
    const cubiertoAj = await this.pagos.cubiertoDeAjustes(ajs.filter((a) => a.importe > 0).map((a) => a.id));
    for (const a of ajs) {
      const esDebe = a.importe >= 0;
      movs.push({
        kind: esDebe ? 'ajuste_debe' : 'ajuste_haber',
        id: a.id,
        fecha: a.fecha,
        asentado: a.creadoEn,
        etiqueta: a.comprobanteId ? 'Redondeo' : `Ajuste ${esDebe ? 'DEBE' : 'HABER'}`,
        /* El de una factura (0270) lo pone y lo saca el sistema: no se borra a mano. */
        redondeo: a.comprobanteId != null,
        detalle: a.motivo,
        debe: esDebe ? money(a.importe) : 0,
        haber: esDebe ? 0 : money(-a.importe),
        saldoDoc: esDebe ? money(a.importe - (cubiertoAj.get(a.id) ?? 0)) : null,
      });
    }
    /*
     * CON QUÉ SE PAGÓ CADA PAPEL (15/12/2026): sus pagos —las transferencias de
     * clientes de una cuenta disponible, juntas— y las NC que lo referencian, en
     * orden de fecha. Es el reverso de «Aplicado a» del renglón del pago.
     */
    const fechaLarga = (f: Date) => f.toLocaleDateString('es-AR', { timeZone: ZONA_AR, day: 'numeric', month: 'numeric', year: 'numeric' });
    const pagoPorId = new Map(pgs.map((p) => [p.id, p]));
    const aplicaciones = [
      ...imps.flatMap((i) => {
        const p = pagoPorId.get(i.pagoId);
        if (!p) return [];
        const papel = i.comprobanteId ? `comprobante-${i.comprobanteId}` : i.gastoId ? `gasto-${i.gastoId}` : `ajuste_debe-${i.ajusteId}`;
        const origen = cuentaDe.has(p.id) ? 'Transferencias de clientes' : `${etiquetaPago(p)} del ${fechaLarga(p.fecha)}`;
        return [{ fecha: p.fecha, papel, origen, importe: i.importe }];
      }),
      ...comps.filter((c) => c.tipo === 'nota_credito' && c.refComprobanteId)
        .map((c) => ({ fecha: c.fecha, papel: `comprobante-${c.refComprobanteId}`, origen: etiquetaDoc(c), importe: money(c.total) })),
      ...ajs.filter((a) => a.comprobanteId)
        .map((a) => ({ fecha: a.fecha, papel: `comprobante-${a.comprobanteId}`, origen: 'Redondeo', importe: money(-a.importe) })),
    ].sort((a, b) => new Date(a.fecha).getTime() - new Date(b.fecha).getTime());
    const pagadaCon = origenesPorPapel(aplicaciones);
    for (const m of movs) {
      const con = pagadaCon.get(`${m.kind}-${m.id}`);
      if (con && ['comprobante', 'gasto', 'ajuste_debe'].includes(m.kind)) m.pagadaCon = con;
    }
    await this.colgarFletes(proveedorId, movs);
    await this.colgarDiferencias(movs);
    movs.sort((a, b) => new Date(b.fecha).getTime() - new Date(a.fecha).getTime() || b.id - a.id);

    const totDebe = money(movs.reduce((s, m) => s + m.debe, 0));
    const totHaber = money(movs.reduce((s, m) => s + m.haber, 0));
    const saldo = money(totDebe - totHaber);

    /*
     * ANTIGÜEDAD FIFO: ¿desde cuándo arrastra deuda? Se aplican los HABER
     * contra los DEBE en orden cronológico — lo cobrado cancela primero lo
     * más viejo — y el primer DEBE que queda sin cubrir marca el inicio de
     * la deuda actual. Es EL dato de los proveedores en modo libre (sus
     * pagos no dicen a qué factura fueron), y sirve igual para todos.
     */
    let deudaDesde: any = null;
    if (saldo > EPS) {
      const cron = [...movs].sort((a, b) => new Date(a.fecha).getTime() - new Date(b.fecha).getTime() || a.id - b.id);
      let haberDisp = totHaber;
      for (const m of cron) {
        if (m.debe <= EPS) continue;
        if (haberDisp >= m.debe - EPS) { haberDisp = money(haberDisp - m.debe); continue; }
        deudaDesde = m.fecha;
        break;
      }
    }

    /*
     * DE QUÉ ESTÁ HECHO EL SALDO. El total DEBE/HABER solo dice cuánto entró y
     * salió; la pantalla necesita poder decir "de esto, tanto es mercadería y
     * tanto son gastos" — y así queda a la vista que el saldo de un proveedor
     * que también factura gastos los incluye (es UNA cuenta, la del proveedor).
     */
    const sumar = (pred: (m: any) => boolean, campo: 'debe' | 'haber') =>
      money(movs.filter(pred).reduce((a, m) => a + m[campo], 0));
    const totales = {
      mercaderia: sumar((m) => m.kind === 'comprobante', 'debe'),
      notasCredito: sumar((m) => m.kind === 'nc', 'haber'),
      gastos: money(sumar((m) => m.kind === 'gasto', 'debe') - sumar((m) => m.kind === 'nc_gasto', 'haber')),
      ajustesDebe: sumar((m) => m.kind === 'ajuste_debe', 'debe'),
      ajustesHaber: sumar((m) => m.kind === 'ajuste_haber', 'haber'),
      pagos: sumar((m) => m.kind === 'pago', 'haber'),
      /* Cuánto de lo pagado fue flete adelantado. Va DENTRO de `pagos` (no se
       * suma aparte, sería contarlo dos veces): es el desglose que responde
       * "¿por qué a una factura de $100.000 se le pagaron $80.000?". */
      fletes: sumar((m) => m.kind === 'pago' && m.esFlete, 'haber'),
      /* Cuánto de lo facturado (compras y gastos) fue para Coffit, al neto; las
       * NC restan. Va DENTRO de lo de arriba: es el desglose, no se suma aparte. */
      paraCoffit: money(movs.reduce((a, m) => a + (m.paraCoffit || 0) * (m.kind === 'nc' || m.kind === 'nc_gasto' ? -1 : 1), 0)),
    };
    /** Plata ya pagada que todavía no se imputó a ningún documento: baja el
     *  saldo del proveedor pero deja facturas figurando impagas. */
    const pagosSinAplicar = money(pgs.reduce((a, p) => a + (p.importe - p.aplicado), 0));

    return {
      proveedor: {
        id: prov.id, nombre: prov.nombre, cuit: prov.cuit,
        modoCuenta: prov.modoCuenta, medioHabitual: prov.medioHabitual, diasPago: prov.diasPago,
        condicionCompra: prov.condicionCompra, porcSinFactura: prov.porcSinFactura, facturaMensual: prov.facturaMensual,
        proveeMercaderia: prov.proveeMercaderia, proveeGastos: prov.proveeGastos,
        telefono: prov.telefono, email: prov.email,
        conciliadoHasta: prov.conciliadoHasta, conciliadoAt: prov.conciliadoAt,
      },
      movs,
      totDebe,
      totHaber,
      saldo,
      deudaDesde,
      totales,
      pagosSinAplicar,
      docsPendientes: docsPendientes.map((doc: any) => (doc.tipo === 'comprobante'
        ? { ...doc, coffit: money(Math.min(doc.saldo, coffitPendiente.get(doc.docId) ?? 0)) }
        : doc)),
      compromisos: compromisos.map((k) => this.mapCompromiso(this.conCuenta(k, pend))).filter((k) => k.falta > EPS),
      echeqs: echeqs.filas,
      cuentas,
    };
  }

  /**
   * EL FLETE QUE TRAJO CADA ENTREGA, A LA VISTA (26/11/2026, pedido del dueño:
   * «que en la cuenta del proveedor también aparezca el movimiento del flete, de
   * cuánto salió, con un porcentaje con respecto al total del pedido… todo
   * informativo»).
   *
   * El flete lo factura el TRANSPORTE (es un gasto suyo, en su cuenta): acá no
   * suma ni resta un peso. Se cuelga como `flete` de la factura o liquidación de
   * la entrega —los papeles de este proveedor de ese día, igual que Gastos ›
   * Fletes, así los dos % coinciden— y la pantalla lo dibuja como un renglón gris
   * debajo, sin debe ni haber. Solo los fletes ya vinculados a su papel: los que
   * esperan la factura no tienen a qué pedido pegarse. Si la entrega es un remito
   * todavía sin facturar, no está en esta cuenta y su flete tampoco. Flete y
   * pedido van con IVA (1/12/2026, ver `gastos/fletes.ts`).
   */
  /**
   * LAS DIFERENCIAS DE ENTREGA DE CADA PAPEL (0248): lo que faltó o vino de
   * más, colgado de su papel. Solo a la vista: la deuda sigue al papel, así que
   * no tocan el saldo.
   */
  private async colgarDiferencias(movs: any[]) {
    const papeles = movs.filter((m) => m.kind === 'comprobante');
    if (!papeles.length) return;
    const difs = await this.diferencias.listar({ estado: 'todas', comprobanteIds: papeles.map((m) => m.id) });
    for (const m of papeles) {
      const d = difs.filter((x) => x.comprobanteId === m.id);
      if (d.length) m.diferencias = d;
    }
  }

  private async colgarFletes(proveedorId: number, movs: any[]) {
    const r: any = await this.db.execute(sql`
      select i.id, i.concepto, i.cantidad, ${FINAL_DEL_RENGLON} as monto, ${FINAL_DE_LA_ENTREGA} as entrega_monto,
             /* El papel de la entrega que está en esta cuenta (factura o liquidación), el primero que se cargó. */
             (select min(e.id) from comprobantes e
               where e.proveedor_id = c.proveedor_id and e.estado = 'confirmado' and e.tipo in ('factura', 'liquidacion')
                 and e.fecha::date = c.fecha::date) as ancla,
             g.id as gasto_id, g.fecha, g.letra, g.numero, coalesce(t.nombre, g.proveedor_texto) as transporte
        from gasto_items i
        join gastos g on g.id = i.gasto_id
        left join proveedores t on t.id = g.proveedor_id
        join comprobantes c on c.id = i.flete_comprobante_id
       where c.proveedor_id = ${proveedorId} and c.estado = 'confirmado' and g.estado <> 'anulado'
       order by g.fecha, i.id`);
    const renglones = (r.rows ?? r) as any[];
    if (!renglones.length) return;
    const [costo] = ((await this.db.execute(sql`
      select mode() within group (order by flete) as habitual from producto_proveedores
       where proveedor_id = ${proveedorId} and modo_costo = 'lista'`)) as any).rows as any[];
    const enCosto = costo?.habitual == null ? null : Number(costo.habitual);

    /* Un renglón por entrega, colgado de su papel en esta cuenta. */
    const porPapel = new Map<number, { monto: number; montoEntrega: number; items: any[] }>();
    for (const x of renglones) {
      if (x.ancla == null) continue;
      const ancla = Number(x.ancla);
      const e = porPapel.get(ancla) ?? { monto: 0, montoEntrega: money(Number(x.entrega_monto)), items: [] };
      const monto = money(Number(x.monto));
      e.monto = money(e.monto + monto);
      e.items.push({
        itemId: Number(x.id), gastoId: Number(x.gasto_id), fecha: x.fecha, transporte: String(x.transporte ?? ''),
        numero: x.numero ? `${x.letra ? `${x.letra} ` : ''}${x.numero}` : '', concepto: String(x.concepto ?? ''),
        cantidad: x.cantidad == null ? null : Number(x.cantidad), monto,
      });
      porPapel.set(ancla, e);
    }
    for (const m of movs) {
      const e = m.kind === 'comprobante' ? porPapel.get(m.id) : undefined;
      if (!e) continue;
      m.flete = {
        monto: e.monto,
        montoEntrega: e.montoEntrega,
        pct: e.montoEntrega > 0 ? Math.round((e.monto / e.montoEntrega) * 1000) / 10 : null,
        enCosto,
        items: e.items,
      };
    }
  }

  /**
   * LOS AJUSTES MUEVEN DEUDA SIN MOVER PLATA (27/9/2026). Un HABER de $250.000
   * borraba deuda real con una línea de texto, se podía fechar en cualquier año
   * —incluso antes de la conciliación— y se borraba sin dejar rastro. Ahora:
   *  · la fecha no puede ser futura ni caer en lo ya conciliado (conciliar es
   *    "hasta acá cuadra con el resumen del proveedor": cambiar eso es primero
   *    quitar la conciliación, a la vista);
   *  · el alta y la baja quedan en Auditoría con importe, fecha y motivo;
   *  · borrar pide el porqué.
   */
  private async exigirFechaAjuste(proveedorId: number, fecha: Date) {
    const manana = hoy0(); manana.setDate(manana.getDate() + 1);
    if (fecha.getTime() >= manana.getTime()) {
      throw new BadRequestException('El ajuste no puede tener fecha futura.');
    }
    await exigirFueraDeConciliado(this.db, proveedorId, fecha, 'tocar un ajuste');
  }

  private legibleAjuste(a: { importe: number; fecha: Date; motivo: string }) {
    const tipo = a.importe >= 0 ? 'DEBE (suma deuda)' : 'HABER (resta deuda)';
    return `${tipo} $${Math.abs(a.importe).toFixed(2)} · ${aIso(new Date(a.fecha))} · ${a.motivo}`;
  }

  async crearAjuste(dto: AjusteDto, usuarioId: number | null) {
    const [prov] = await this.db.select({ id: proveedores.id }).from(proveedores)
      .where(eq(proveedores.id, dto.proveedorId)).limit(1);
    if (!prov) throw new BadRequestException('Proveedor inválido.');
    if (!dto.motivo.trim()) throw new BadRequestException('El motivo del ajuste es obligatorio: sin explicación no se audita.');
    const importe = dto.tipo === 'haber' ? -money(dto.monto) : money(dto.monto);
    const fecha = dto.fecha ? fecha0(dto.fecha) : new Date();
    await this.exigirFechaAjuste(dto.proveedorId, fecha);
    return this.db.transaction(async (tx) => {
      const [a] = await tx.insert(proveedorAjustes).values({
        proveedorId: dto.proveedorId,
        importe,
        motivo: dto.motivo.trim(),
        fecha,
        usuarioId,
      }).returning();
      await this.audit.registrar([{
        entidad: 'proveedor', entidadId: dto.proveedorId, ambito: 'Estado de cuenta',
        campo: `Ajuste #${a.id} cargado`, antes: '', despues: this.legibleAjuste(a), usuarioId,
      }], tx);
      // Un ajuste al debe es deuda (0249): en cuenta libre toma la plata sin aplicar que haya.
      if (importe > 0) await this.pagos.aplicarCuentaLibre(dto.proveedorId, tx);
      return a;
    });
  }

  async borrarAjuste(id: number, motivo: string, usuarioId: number | null) {
    const [a] = await this.db.select().from(proveedorAjustes).where(eq(proveedorAjustes.id, id)).limit(1);
    if (!a) throw new NotFoundException('Ajuste inexistente.');
    if (a.comprobanteId) {
      throw new BadRequestException('Es el redondeo automático de una factura: se saca solo al desaplicar o anular el pago de esa factura.');
    }
    await this.exigirFechaAjuste(a.proveedorId, new Date(Math.min(new Date(a.fecha).getTime(), Date.now())));
    await this.db.transaction(async (tx) => {
      // Los pagos que lo cubrían quedan libres y, en cuenta libre, van a lo que siga debiendo (0249).
      await this.pagos.soltarAjuste(tx, id);
      await tx.delete(proveedorAjustes).where(eq(proveedorAjustes.id, id));
      await this.audit.registrar([{
        entidad: 'proveedor', entidadId: a.proveedorId, ambito: 'Estado de cuenta',
        campo: `Ajuste #${a.id} borrado`, antes: this.legibleAjuste(a),
        despues: `Borrado: ${motivo.trim().slice(0, 280)}`, usuarioId,
      }], tx);
      await this.pagos.aplicarCuentaLibre(a.proveedorId, tx);
    });
    return { ok: true };
  }

  /** "Cuadré con el resumen del proveedor hasta hoy" — con quién y cuándo. */
  async conciliar(proveedorId: number, usuarioId: number) {
    const [p] = await this.db.update(proveedores).set({
      conciliadoHasta: new Date(),
      conciliadoPor: usuarioId,
      conciliadoAt: new Date(),
    }).where(eq(proveedores.id, proveedorId)).returning({ conciliadoHasta: proveedores.conciliadoHasta });
    if (!p) throw new NotFoundException('Proveedor inexistente.');
    return { proveedorId, conciliadoHasta: p.conciliadoHasta };
  }

  async desconciliar(proveedorId: number) {
    await this.db.update(proveedores).set({
      conciliadoHasta: null, conciliadoPor: null, conciliadoAt: null,
    }).where(eq(proveedores.id, proveedorId));
    return { proveedorId, conciliadoHasta: null };
  }
}

/* ------------------------------ Controllers ------------------------------ */

@Controller('compromisos')
@Permiso('proveedores.ctasctes')
export class CompromisosController {
  constructor(private readonly svc: FinanzasProveedorService) {}

  @Get() list(@Query('filtro') filtro?: string, @Query('proveedorId') proveedorId?: string) {
    return this.svc.listarCompromisos({ filtro, proveedorId: proveedorId ? Number(proveedorId) : undefined });
  }
  @Get('stats') stats() { return this.svc.statsCompromisos(); }
  @Get(':id') get(@Param('id', ParseIntPipe) id: number) { return this.svc.getCompromiso(id); }
  @Post() crear(@Body() dto: CompromisoManualDto) { return this.svc.crearCompromisoManual(dto); }
  @Patch(':id') editar(@Param('id', ParseIntPipe) id: number, @Body() dto: EditarCompromisoDto) {
    return this.svc.editarCompromiso(id, dto);
  }
  @Post(':id/pagar') @Permiso(...PERMISOS_MUEVEN_PLATA) pagar(
    @Param('id', ParseIntPipe) id: number, @Body() dto: PagarCompromisoDto, @Auth() auth: Sesion,
  ) {
    return this.svc.pagarCompromiso(id, dto, auth);
  }
  @Delete(':id') borrar(@Param('id', ParseIntPipe) id: number) { return this.svc.borrarCompromiso(id); }
}

@Controller('echeqs')
@Permiso('proveedores.echeqs')
export class EcheqsController {
  constructor(private readonly svc: FinanzasProveedorService) {}

  @Get() list(
    @Query('filtro') filtro?: string,
    @Query('proveedorId') proveedorId?: string,
    @Query('buscar') buscar?: string,
    @Query('orden') orden?: string,
  ) {
    return this.svc.listarEcheqs({ filtro, proveedorId: proveedorId ? Number(proveedorId) : undefined, buscar, proximos: orden === 'proximos' });
  }
  @Get('stats') stats() { return this.svc.statsEcheqs(); }
  @Get(':id') get(@Param('id', ParseIntPipe) id: number) { return this.svc.getEcheq(id); }
  @Post() crear(@Body() dto: EcheqDto, @Auth() auth: Sesion) { return this.svc.crearEcheq(dto, auth.usuarioId ?? null); }
  @Patch(':id') editar(@Param('id', ParseIntPipe) id: number, @Body() dto: EcheqDto) {
    return this.svc.editarEcheq(id, dto);
  }
  @Post(':id/estado') estado(
    @Param('id', ParseIntPipe) id: number, @Body() dto: EstadoEcheqDto, @Auth() auth: Sesion,
  ) {
    // Cobrar registra el pago real: pide permiso de pagos (ver PERMISOS_MUEVEN_PLATA).
    if (dto.estado === 'cobrado' && !tienePermiso(auth.permisos ?? [], PERMISOS_MUEVEN_PLATA)) {
      throw new ForbiddenException('Marcar un echeq como cobrado registra el pago: necesita permiso de pagos a proveedores.');
    }
    return this.svc.estadoEcheq(id, dto.estado, auth);
  }
  @Post(':id/confirmar') confirmar(
    @Param('id', ParseIntPipe) id: number, @Body() dto: ConfirmarEcheqDto, @Auth() auth: Sesion,
  ) {
    return this.svc.confirmarEcheq(id, dto, auth.usuarioId ?? null);
  }
  @Patch(':id/facturas') facturas(
    @Param('id', ParseIntPipe) id: number, @Body() dto: ImputarEcheqDto, @Auth() auth: Sesion,
  ) {
    return this.svc.imputarEcheq(id, dto, auth.usuarioId ?? null);
  }
  @Post(':id/no-se-hizo') descartar(@Param('id', ParseIntPipe) id: number, @Auth() auth: Sesion) {
    return this.svc.descartarEcheq(id, auth.usuarioId ?? null);
  }
  @Delete(':id') borrar(@Param('id', ParseIntPipe) id: number) { return this.svc.borrarEcheq(id); }
}

@Controller('proveedores-edoc')
@Permiso('proveedores.edoc')
export class EdocController {
  constructor(private readonly svc: FinanzasProveedorService) {}

  @Get() global() { return this.svc.edocGlobal(); }
  @Get(':proveedorId') detalle(@Param('proveedorId', ParseIntPipe) id: number) {
    return this.svc.edocProveedor(id);
  }
  @Post('ajustes') @Permiso(...PERMISOS_MUEVEN_PLATA) ajuste(@Body() dto: AjusteDto, @Auth() auth: Sesion) {
    return this.svc.crearAjuste(dto, auth.usuarioId ?? null);
  }
  @Delete('ajustes/:id') @Permiso(...PERMISOS_MUEVEN_PLATA) borrarAjuste(
    @Param('id', ParseIntPipe) id: number, @Body() dto: BorrarAjusteDto, @Auth() auth: Sesion,
  ) {
    return this.svc.borrarAjuste(id, dto.motivo, auth.usuarioId ?? null);
  }
  @Post(':proveedorId/conciliar') @Permiso(...PERMISOS_MUEVEN_PLATA) conciliar(@Param('proveedorId', ParseIntPipe) id: number, @Auth() auth: Sesion) {
    return this.svc.conciliar(id, auth.usuarioId);
  }
  @Delete(':proveedorId/conciliar') @Permiso(...PERMISOS_MUEVEN_PLATA) desconciliar(@Param('proveedorId', ParseIntPipe) id: number) {
    return this.svc.desconciliar(id);
  }
}

@Module({
  imports: [PagosModule, AuditoriaModule, DiferenciasModule],
  controllers: [CompromisosController, EcheqsController, EdocController],
  providers: [FinanzasProveedorService],
  /* Gerencia › Vista profesional (5/11/2026) lee la deuda con proveedores de acá. */
  exports: [FinanzasProveedorService],
})
export class FinanzasProveedorModule {}
