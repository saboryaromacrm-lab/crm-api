/**
 * PAGOS A PROVEEDORES
 * ============================================================================
 * Un solo registro para toda la plata que sale hacia un proveedor, sin importar
 * por dónde salga (el cajón de la sucursal, una transferencia del admin) ni
 * contra qué termine aplicándose (una factura de mercadería o un gasto).
 *
 * El caso que lo motiva:
 *
 *   10:40 · Sucursal Centro. Llega el pedido de Coca-Cola. La cajera paga
 *   $100.000 del cajón. NO carga la factura: no le corresponde. Registra el
 *   PAGO — proveedor, importe, concepto — y sigue vendiendo. El arqueo de su
 *   turno ya muestra el egreso, con la hora exacta y su nombre.
 *
 *   Día siguiente · El admin carga la factura de Coca-Cola. El sistema le
 *   avisa que ese proveedor tiene $100.000 sin aplicar y los imputa.
 *
 * Reglas que sostienen el circuito (romper una rompe la contabilidad):
 *
 *   · La plata sale UNA vez: al crear el pago. Imputar no vuelve a mover plata.
 *   · Un pago sin imputar NO es gasto ni costo — es un crédito contra el
 *     proveedor. El gasto lo genera el documento, siempre.
 *   · Los totales (`aplicado`, `pagado`) se RECALCULAN sumando las
 *     imputaciones. Nunca se suman deltas: un recálculo no se desincroniza.
 *   · El pago solo se imputa a documentos DEL MISMO proveedor.
 */
import {
  BadRequestException, Body, ConflictException, Controller, Delete, Get, ForbiddenException, Inject, Injectable, Module,
  NotFoundException, Param, ParseIntPipe, Patch, Post, Query,
  Logger, type OnApplicationBootstrap,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsBooleanString, IsIn, IsInt, IsNumber, IsOptional, IsString,
  Matches, MaxLength, Min, ValidateNested,
} from 'class-validator';
import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { Auth, Permiso, type Sesion } from '../auth/auth.decoradores';
import { esJefe, tienePermiso } from '../auth/auth.guard';
import { resolverOperador } from '../usuarios/usuarios.module';
import { DRIZZLE, Database } from '../db/drizzle';
import { ABREV_TIPO, etiquetaDoc, numeroDoc } from '../common/documentos';
import { exigirFueraDeConciliado } from '../common/conciliacion';
import { ECHEQ_EN_CARTERA, ECHEQ_VIVOS, ajustarPendientesTx, faltaCompromiso } from '../proveedores/echeqs';
import { exigirFueraDeCashflow, type OpcionesCashflow } from '../cashflow/vinculo';
import { CuentasPropiasController, CuentasPropiasService, cuentaDeTransferencia, nombreCuentaSql } from './cuentas-propias';
import { ajustePorAnulacion, exigirCuentaAbierta, segunCorte, sinIvaHasta } from '../cafeteria/cuenta';
import { bloqueosEdicion, diaAuditoria, pesosAuditoria, textoForma, type InfoEdicion } from './editar-pago';
import type { DestinoPago } from './destinos';
import { TOPE_REDONDEO, restoRedondeo } from './redondeo';
import {
  auditoria, cajaMovimientos, cajaSesiones, cobranzaPagos, cobranzas, comprobantes, cuentaDisponiblePagos, cuentasPropias, gastos, pagoFormas,
  proveedorAjustes, proveedorCompromisos, proveedorEcheqs, proveedorImputaciones, proveedorPagos, proveedores,
  sucursales, usuarios, ventaPagos, ventas,
} from '../db/schema';

/** Cómo se nombra un ajuste al debe al que se aplicó un pago (0249). */
const etiquetaAjuste = (fecha: Date) =>
  `Ajuste del ${new Date(fecha).toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })}`;

const money = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** Lo que un pago paga con echeq, una entrada por parte (0268), con la fecha de cada una: el pago entero si es echeq, o las partes echeq de un mixto. */
const partesEcheq = (
  p: { medio: string; importe: number; fecha: Date }, formas: Array<{ medio: string; importe: number; fecha?: Date | null }>,
): Array<{ importe: number; fecha: Date }> => (formas.length ? formas : [p])
  .filter((f) => f.medio === 'echeq').map((f) => ({ importe: money(f.importe), fecha: f.fecha ?? p.fecha }));
/** Tolerancia de centavo: los importes son double y no hay que pelearse con eso. */
const EPS = 0.009;

// 0068: se suman 'deposito' y 'echeq' (los medios del módulo Proveedores).
// 0228: 'pago_coffit' — la factura la pagó Coffit con su plata (ver `exigirPagoCoffit`).
const MEDIOS = ['efectivo', 'transferencia', 'tarjeta_debito', 'tarjeta_credito', 'cheque', 'qr', 'otro', 'deposito', 'echeq', 'pago_coffit'] as const;

/**
 * LO PAGÓ COFFIT (0228, 16/11/2026, pedido del dueño). Coffit le pagó directo
 * al proveedor una factura que está cargada acá: la factura queda pagada y la
 * cuenta con Coffit lo toma a su favor por el mismo importe (cuenta.ts), así
 * la compra no le queda cobrada dos veces.
 *
 *   · Es un pago de UN SOLO medio: mezclado con plata propia en un pago mixto,
 *     la cuenta con Coffit no sabría qué parte fue suya. Si pagaron entre los
 *     dos, son dos pagos.
 *   · No sale de ningún cajón ni de ninguna cuenta de Sabor y Aroma: no es
 *     plata de la empresa. Sale de una cuenta DE COFFIT (0256): con cuentas de
 *     Coffit cargadas en Mis cuentas, se dice de cuál (ver `cuentaDeTransferencia`).
 *   · No puede caer en un mes ya cerrado con Coffit: ese saldo se firmó.
 */
async function exigirPagoCoffit(db: any, dto: { medio?: string; formas?: { medio: string }[]; fecha?: string; cambioPor?: string }) {
  if (dto.formas?.some((f) => f.medio === 'pago_coffit')) {
    throw new BadRequestException(
      'Lo que pagó Coffit va en un pago aparte, de un solo medio: si pagaron entre los dos, registrá un pago para cada uno.',
    );
  }
  if (dto.formas?.length || dto.medio !== 'pago_coffit') return;
  if ((dto.cambioPor ?? '').trim()) throw new BadRequestException('Un pago de Coffit no lleva efectivo por transferencia.');
  await exigirCuentaAbierta(db, dto.fecha ?? null, 'registrar un pago de Coffit con esa fecha');
}

/* --------------------------------- DTOs --------------------------------- */

/**
 * Una fecha en formato 'AAAA-MM-DD' y nada más.
 *
 * No es cosmético: los filtros del listado hacían `new Date(q.desde).toISOString()`
 * sobre lo que llegara, y `new Date('abc').toISOString()` **tira una excepción**
 * (`RangeError: Invalid time value`) que salía como un 500. Validar el formato
 * acá convierte ese 500 en el 400 que corresponde.
 */
const SOLO_FECHA = /^\d{4}-\d{2}-\d{2}$/;

export class ImputacionDto {
  @IsOptional() @IsInt() gastoId?: number;
  @IsOptional() @IsInt() comprobanteId?: number;
  @IsNumber() @Min(0.01, { message: 'El importe a aplicar tiene que ser mayor a 0.' }) importe!: number;
}

/**
 * Una parte del pago MULTI-FORMA (0068): "mitad transferencia, mitad echeq".
 * `fecha` propia opcional — "transferí una parte hace 10 días y el resto hoy";
 * sin ella vale la fecha del pago. El mismo medio puede repetirse (dos
 * transferencias en fechas distintas son dos filas).
 */
export class FormaPagoDto {
  @IsIn(MEDIOS as unknown as string[]) medio!: string;
  @IsNumber() @Min(0.01, { message: 'Cada parte del pago tiene que ser mayor a 0.' }) importe!: number;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'La fecha de la parte va como AAAA-MM-DD.' }) fecha?: string;
  /** De qué cuenta propia salió, si la parte es una transferencia (0207). */
  @IsOptional() @IsInt() cuentaPropiaId?: number;
  /** O de otra cuenta, escrita a mano (0215). */
  @IsOptional() @IsString() @MaxLength(80) cuentaAMano?: string;
}

/**
 * UN FLETE YA PAGADO QUE ESTE PAGO DESCUENTA (0069).
 * ----------------------------------------------------------------------------
 * La cajera le pagó $20.000 al fletero por cuenta del proveedor. La factura de
 * mercadería se cargó tal cual dice el papel: $100.000. Cuando se le paga la
 * cuenta corriente se transfieren $80.000, porque esos $20.000 ya se le
 * adelantaron — y para que la factura quede saldada, el flete se imputa contra
 * ella en el mismo acto.
 *
 * Es un pago que YA existe (por eso `pagoId`), no plata nueva: acá solo se dice
 * a qué documento se aplica y por cuánto.
 */
export class DescuentoFleteDto {
  @IsInt() pagoId!: number;
  @IsOptional() @IsInt() gastoId?: number;
  @IsOptional() @IsInt() comprobanteId?: number;
  @IsNumber() @Min(0.01, { message: 'El flete a descontar tiene que ser mayor a 0.' }) importe!: number;
}

/** Una NC sin factura que este pago aplica a una de las facturas que paga (ver `aplicarNotas`). */
export class NotaAplicadaDto {
  @IsInt() notaId!: number;
  @IsInt() comprobanteId!: number;
}

export class CrearPagoDto {
  @IsOptional() @IsInt() proveedorId?: number;
  /**
   * A qué mundo va la plata: compras de mercadería o gastos. Lo elige quien
   * paga (la cajera sabe si le pagó al de las gaseosas o al plomero); si no
   * viene, se infiere de la imputación o de las marcas del proveedor.
   */
  @IsOptional() @IsIn(['mercaderia', 'gastos']) destino?: 'mercaderia' | 'gastos';
  @IsNumber() @Min(0.01, { message: 'El importe del pago tiene que ser mayor a 0.' }) importe!: number;
  @IsOptional() @IsIn(MEDIOS as unknown as string[]) medio?: string;
  @IsOptional() @Matches(SOLO_FECHA, { message: 'La fecha va como AAAA-MM-DD.' }) fecha?: string;
  @IsOptional() @IsString() @MaxLength(300) concepto?: string;
  @IsOptional() @IsString() @MaxLength(200) referencia?: string;
  /**
   * EL FLETE QUE EL PROVEEDOR DESCUENTA (0069). Lo tilda quien paga: "esto es
   * el flete de la entrega, se lo descuenta de su factura". Ver el comentario
   * de la columna en el schema y la exención en `aplicar`.
   */
  @IsOptional() @IsBoolean() esFlete?: boolean;
  @IsOptional() @IsInt() sucursalId?: number;
  /** Turno del que sale el efectivo: genera el egreso en esa caja. */
  @IsOptional() @IsInt() cajaSesionId?: number;
  @IsOptional() @IsInt() usuarioId?: number;
  /** El relevo de caja (0088): quién está en la registradora pagando. El
   *  interceptor no lo toca (significa OTRO usuario) y el servidor valida. */
  @IsOptional() @IsInt() operadorId?: number;
  @IsOptional() @IsString() @MaxLength(1000) observaciones?: string;
  /** Imputación en el mismo acto (pagar una factura que ya está cargada). */
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ImputacionDto)
  imputaciones?: ImputacionDto[];
  /**
   * MULTI-FORMA (0068). Si viene, manda: la suma tiene que dar el importe del
   * pago, `medio` pasa a ser la PRIMERA forma (la "principal", para listados
   * simples) y el egreso de caja sale solo por la parte en EFECTIVO. Sin
   * `formas` vale el camino de siempre: un solo medio por el total.
   */
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => FormaPagoDto)
  formas?: FormaPagoDto[];
  /**
   * FLETES QUE ESTE PAGO DESCUENTA (0069). Se aplican DENTRO de la misma
   * transacción y ANTES que el pago propio: bajan el saldo del documento, así
   * el pago nuevo cae por el saldo exacto que queda.
   */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => DescuentoFleteDto)
  fletes?: DescuentoFleteDto[];
  /**
   * LAS NOTAS DE CRÉDITO SUELTAS QUE ESTE PAGO APLICA (16/12/2026). Como los
   * fletes: dentro de la misma transacción y antes que el pago propio.
   */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => NotaAplicadaDto)
  notas?: NotaAplicadaDto[];
  /**
   * LO DE COFFIT LO PAGA COFFIT (4/12/2026, pedido del dueño). De las facturas
   * que se pagan, la parte de Coffit que Coffit transfiere desde su cuenta: en
   * la MISMA transacción nace un pago «Lo pagó Coffit» por esto y el pago
   * propio cubre el resto. Cada importe, a lo sumo lo que a Coffit le queda de
   * esa factura (`parteCoffitPendiente`), justo.
   */
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => ImputacionDto)
  parteCoffit?: ImputacionDto[];
  /** De qué cuenta DE COFFIT sale su parte (0256): una de Mis cuentas de Coffit o, en su lugar, escrita a mano. */
  @IsOptional() @IsInt() cuentaCoffitId?: number;
  @IsOptional() @IsString() @MaxLength(80) cuentaCoffitAMano?: string;
  /** "Sí, es otro pago": la segunda confirmación ante un pago gemelo del día (409). */
  @IsOptional() @IsBoolean() confirmarDuplicado?: boolean;
  /**
   * EFECTIVO POR TRANSFERENCIA (0175): quién hizo el cambio. Va con un pago por
   * transferencia de un solo medio, y la plata sale como EFECTIVO (del turno,
   * si viene `cajaSesionId`).
   */
  @IsOptional() @IsString() @MaxLength(80) cambioPor?: string;
  /** De qué cuenta propia salió la transferencia de un solo medio (0207; ver `cuentaDeTransferencia`). */
  @IsOptional() @IsInt() cuentaPropiaId?: number;
  /** O de otra cuenta, escrita a mano (0215). */
  @IsOptional() @IsString() @MaxLength(80) cuentaAMano?: string;
}

export class ImputarDto {
  @IsArray() @ValidateNested({ each: true }) @Type(() => ImputacionDto)
  imputaciones!: ImputacionDto[];
  @IsOptional() @IsInt() usuarioId?: number;
}

/**
 * Filtros del listado. Antes era `@Query() q: any`, y con eso el `whitelist` del
 * ValidationPipe global no filtraba nada: cualquier campo entraba al servicio.
 * Los números llegan como texto en la query string, de ahí los `IsNumberString`
 * en vez de `IsInt` — el servicio ya los pasa por `Number()`.
 */
export class ListarPagosDto {
  @IsOptional() @Matches(/^\d+$/) proveedorId?: string;
  @IsOptional() @Matches(/^\d+$/) sucursalId?: string;
  @IsOptional() @Matches(/^\d+$/) cajaSesionId?: string;
  @IsOptional() @IsIn(['mercaderia', 'gastos']) destino?: string;
  @IsOptional() @IsIn(['activo', 'anulado']) estado?: string;
  @IsOptional() @Matches(SOLO_FECHA, { message: 'El desde va como AAAA-MM-DD.' }) desde?: string;
  @IsOptional() @Matches(SOLO_FECHA, { message: 'El hasta va como AAAA-MM-DD.' }) hasta?: string;
  @IsOptional() @IsBooleanString() sinAplicar?: string;
  /** Solo los fletes: es lo que responde "¿cuánto pagué de fletes este mes?". */
  @IsOptional() @IsBooleanString() esFlete?: string;
  /** Solo el efectivo por transferencia (0175): «cuánto cambié y con quién». */
  @IsOptional() @IsBooleanString() cambio?: string;
  /** Lo que salió de una cuenta propia (0207), también como parte de un pago mixto. */
  @IsOptional() @Matches(/^\d+$/) cuentaPropiaId?: string;
  /** Compras › Pagos realizados (9/11/2026): por medio, también como parte de un pago mixto. */
  @IsOptional() @IsIn(MEDIOS) medio?: string;
  /** Gerencia › Pagos realizados (16/11/2026): sin o solo los pagos que nacen de una cuenta disponible. */
  @IsOptional() @IsIn(['sin', 'solo']) cuentasDisponibles?: string;
  @IsOptional() @Matches(/^\d+$/) limit?: string;
}

/* EL MOTIVO ES OBLIGATORIO (25/9/2026): anular un pago devuelve plata al
 * cajón o a la cuenta del proveedor, y sin el porqué no se distingue una
 * corrección de un faltante tapado. Las tres pantallas que anulan ya lo pedían;
 * el servidor no. */
export class AnularPagoDto {
  @IsString({ message: 'Escribí por qué se anula el pago.' })
  @Matches(/\S/, { message: 'Escribí por qué se anula el pago.' })
  @MaxLength(300) motivo!: string;
  /** Anular aunque esté aplicado (18/12/2026): primero se desaplica y esos documentos vuelven a deber. */
  @IsOptional() @IsBoolean() desaplicar?: boolean;
}

/**
 * EL PAPEL DEL PAGO, completado después (0069).
 * ----------------------------------------------------------------------------
 * La cajera paga el flete con el camión en la puerta y no siempre tiene el
 * remito a mano; el que lo tiene es el administrativo, al día siguiente. Esto
 * deja completar el número de remito y el concepto SIN tocar un solo peso: no
 * cambia el importe, ni el medio, ni la fecha, ni a qué está aplicado. Es la
 * única edición que un pago admite, y por eso es un endpoint aparte.
 */
export class PapelPagoDto {
  @IsOptional() @IsString() @MaxLength(200) referencia?: string;
  @IsOptional() @IsString() @MaxLength(300) concepto?: string;
}

/**
 * MODIFICAR EL PAGO (19/11/2026, ver `editar-pago.ts`). La pantalla manda el
 * estado COMPLETO de la plata (fecha, importe, medio o partes, cuenta, cambio):
 * el servidor compara con lo guardado y solo toca lo que cambió de verdad.
 * `formas` vacío = un solo medio.
 */
export class EditarPagoDto {
  @Matches(SOLO_FECHA, { message: 'La fecha va como AAAA-MM-DD.' }) fecha!: string;
  @IsNumber() @Min(0.01, { message: 'El importe del pago tiene que ser mayor a 0.' }) importe!: number;
  @IsIn(MEDIOS as unknown as string[]) medio!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => FormaPagoDto)
  formas?: FormaPagoDto[];
  @IsOptional() @IsString() @MaxLength(80) cambioPor?: string;
  @IsOptional() @IsInt() cuentaPropiaId?: number;
  @IsOptional() @IsString() @MaxLength(80) cuentaAMano?: string;
  @IsOptional() @IsString() @MaxLength(200) referencia?: string;
  @IsOptional() @IsString() @MaxLength(300) concepto?: string;
  @IsOptional() @IsString() @MaxLength(1000) observaciones?: string;
  /** Por qué se corrige (opcional): queda en la auditoría junto a cada cambio. */
  @IsOptional() @IsString() @MaxLength(200) motivo?: string;
}

/** Fletes y notas de crédito sueltas, sin pago nuevo (ver `descontarFletes`). */
export class DescontarFletesDto {
  @IsInt() proveedorId!: number;
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => DescuentoFleteDto)
  fletes?: DescuentoFleteDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => NotaAplicadaDto)
  notas?: NotaAplicadaDto[];
  @IsOptional() @IsInt() usuarioId?: number;
}

export class CambiarDestinoDto {
  @IsIn(['mercaderia', 'gastos'], { message: 'Destino inválido: mercadería o gastos.' })
  destino!: 'mercaderia' | 'gastos';
}

/* ------------------------------- Servicio ------------------------------- */

@Injectable()
export class PagosProveedorService implements OnApplicationBootstrap {
  private readonly log = new Logger('Pagos');

  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /**
   * LA CUENTA LIBRE SE PONE AL DÍA AL ARRANCAR (2/11/2026, pedido del dueño:
   * «PECANES es cuenta libre, no le debo nada y me sale la compra sin pagar»).
   * `aplicarCuentaLibre` corre cuando entra plata o deuda de ESE proveedor; la
   * plata que ya estaba sin aplicar antes de que existiera la regla (27/10), o
   * la de un proveedor que no volvió a moverse, quedaba sin aplicar: la factura
   * seguía impaga y su compromiso en Cuentas corrientes como vencido. Al
   * arrancar (o sea, en cada deploy) se recorren todos los de cuenta libre. Es
   * idempotente: lo ya aplicado no se vuelve a tocar. Fuera del arranque, para
   * no demorar que la API conteste.
   */
  onApplicationBootstrap() {
    setTimeout(() => { void this.ponerAlDiaCuentasLibres(); }, 15_000);
  }

  async ponerAlDiaCuentasLibres() {
    try {
      const libres = await this.db.select({ id: proveedores.id }).from(proveedores)
        .where(eq(proveedores.modoCuenta, 'libre'));
      for (const p of libres) await this.aplicarCuentaLibre(p.id);
      if (libres.length) this.log.log(`Cuenta libre: ${libres.length} proveedor(es) puestos al día.`);
    } catch (e) {
      this.log.warn(`Cuenta libre: no se pudo poner al día al arrancar (${(e as Error).message})`);
    }
  }

  /* ==================================================================== *
   * Recálculo — el corazón de la consistencia
   * ==================================================================== *
   * Los tres totales desnormalizados se rehacen SUMANDO las imputaciones que
   * existen ahora. Da igual si la operación fue alta, baja o corrección: el
   * resultado siempre es el que dice la tabla de imputaciones.
   */

  private async recalcularPago(tx: any, pagoId: number) {
    const [r] = await tx.select({ total: sql<number>`coalesce(sum(${proveedorImputaciones.importe}), 0)` })
      .from(proveedorImputaciones).where(eq(proveedorImputaciones.pagoId, pagoId));
    await tx.update(proveedorPagos).set({ aplicado: money(Number(r?.total) || 0) })
      .where(eq(proveedorPagos.id, pagoId));
  }

  /**
   * `pagado` del gasto = lo imputado por pagos vivos + lo que le ACREDITAN las
   * notas de crédito que lo referencian (0115, 28/9/2026). Así todo lo que ya
   * mira `total − pagado` —Cuentas a pagar, la bandeja, el candado de pagar de
   * más, el estado "pagado"— ve el saldo real sin cambiar ninguna consulta. La
   * plata efectivamente pagada se separa en `GastosService.get` (`acreditado`).
   */
  private async recalcularGasto(tx: any, gastoId: number) {
    const [r] = await tx.select({ total: sql<number>`coalesce(sum(${proveedorImputaciones.importe}), 0)` })
      .from(proveedorImputaciones)
      .innerJoin(proveedorPagos, eq(proveedorPagos.id, proveedorImputaciones.pagoId))
      .where(and(eq(proveedorImputaciones.gastoId, gastoId), eq(proveedorPagos.estado, 'activo')));
    const [nc] = await tx.select({ total: sql<number>`coalesce(sum(-${gastos.total}), 0)` })
      .from(gastos).where(and(
        eq(gastos.refGastoId, gastoId), eq(gastos.tipoDoc, 'nota_credito'), ne(gastos.estado, 'anulado'),
      ));
    const pagado = money((Number(r?.total) || 0) + (Number(nc?.total) || 0));
    const [g] = await tx.select().from(gastos).where(eq(gastos.id, gastoId)).limit(1);
    if (!g) return;
    await tx.update(gastos).set({
      pagado,
      // Un gasto anulado no vuelve a la vida por una imputación.
      estado: g.estado === 'anulado' ? 'anulado' : (pagado >= money(g.total) - EPS ? 'pagado' : 'pendiente'),
    }).where(eq(gastos.id, gastoId));
  }

  /**
   * EL AJUSTE QUE LE HICIERON SUS NOTAS a un comprobante: la ND suma, la NC
   * resta. Va con `tx` porque la validación de "no le podés aplicar más" corre
   * dentro de la transacción que imputa, y ahí el saldo tiene que ser el de este
   * instante — no el de cuando se pintó la pantalla.
   */
  private async ajusteDe(tx: any, comprobanteId: number) {
    const [r] = await tx.select({
      total: sql<number>`coalesce(sum(case when ${comprobantes.tipo} = 'nota_debito' then ${comprobantes.total} else -${comprobantes.total} end), 0)`,
    }).from(comprobantes).where(and(
      eq(comprobantes.refComprobanteId, comprobanteId),
      inArray(comprobantes.tipo, ['nota_credito', 'nota_debito']),
      eq(comprobantes.estado, 'confirmado'),
    ));
    return money(Number(r?.total) || 0);
  }

  private async recalcularComprobante(tx: any, comprobanteId: number) {
    const [r] = await tx.select({ total: sql<number>`coalesce(sum(${proveedorImputaciones.importe}), 0)` })
      .from(proveedorImputaciones)
      .innerJoin(proveedorPagos, eq(proveedorPagos.id, proveedorImputaciones.pagoId))
      .where(and(eq(proveedorImputaciones.comprobanteId, comprobanteId), eq(proveedorPagos.estado, 'activo')));
    const conPagos = money(Number(r?.total) || 0);
    const redondeo = await this.redondear(tx, comprobanteId, conPagos);
    await tx.update(comprobantes).set({ pagado: money(conPagos + redondeo) })
      .where(eq(comprobantes.id, comprobanteId));
  }

  /**
   * EL REDONDEO DE LA FACTURA (ver `redondeo.ts`). Cuenta dentro de `pagado`, como
   * las NC de un gasto: así todo lo que mira `total − pagado` la ve saldada. Se
   * decide de nuevo cada vez que cambia lo que tiene aplicado: el que ya no
   * corresponde se borra. Devuelve lo redondeado.
   */
  private async redondear(tx: any, comprobanteId: number, conPagos: number): Promise<number> {
    const [c] = await tx.select({
      id: comprobantes.id, tipo: comprobantes.tipo, letra: comprobantes.letra, puntoVenta: comprobantes.puntoVenta,
      numero: comprobantes.numero, estado: comprobantes.estado, total: comprobantes.total,
      proveedorId: comprobantes.proveedorId, modo: proveedores.modoCuenta,
    }).from(comprobantes).innerJoin(proveedores, eq(proveedores.id, comprobantes.proveedorId))
      .where(eq(comprobantes.id, comprobanteId)).limit(1);
    const resto = c?.estado === 'confirmado' && c.modo === 'facturas'
      ? restoRedondeo(c.total + (await this.ajusteDe(tx, comprobanteId)), conPagos)
      : 0;
    const [hay] = await tx.select({ importe: proveedorAjustes.importe }).from(proveedorAjustes)
      .where(eq(proveedorAjustes.comprobanteId, comprobanteId)).limit(1);
    if (money(-(hay?.importe ?? 0)) === resto) return resto;
    if (hay) await tx.delete(proveedorAjustes).where(eq(proveedorAjustes.comprobanteId, comprobanteId));
    if (resto) {
      await tx.insert(proveedorAjustes).values({
        proveedorId: c.proveedorId, comprobanteId, importe: -resto,
        motivo: `Automático: a la ${etiquetaDoc(c)} le faltaban ${pesosAuditoria(resto)} y quedó paga (menos de $${TOPE_REDONDEO}).`,
      });
    }
    return resto;
  }

  /** Antes de aplicarle otro pago: la factura vuelve a deber lo redondeado (al terminar se decide de nuevo). */
  private async quitarRedondeo(tx: any, comprobanteId: number): Promise<number> {
    const [r] = await tx.delete(proveedorAjustes).where(eq(proveedorAjustes.comprobanteId, comprobanteId))
      .returning({ importe: proveedorAjustes.importe });
    if (!r) return 0;
    const redondeo = money(-r.importe);
    await tx.update(comprobantes).set({ pagado: sql`round((${comprobantes.pagado} - ${redondeo})::numeric, 2)::float8` })
      .where(eq(comprobantes.id, comprobanteId));
    return redondeo;
  }

  /* ==================================================================== *
   * El puente con los COMPROMISOS (0068 · módulo Proveedores)
   * ==================================================================== */

  /**
   * La versión nativa del `sincronizarProximos()` de la app vieja de
   * proveedores — pero DENTRO de la transacción del pago: allá era
   * best-effort después de escribir (y tuvo que nacer un auto-reparador de
   * fantasmas históricos); acá, si el puente falla, falla el pago entero y
   * nunca queda medio mundo actualizado.
   *
   * Un compromiso es la promesa "esta factura se paga el día X". Dos caminos
   * la cumplen: el botón Pagar del compromiso, o un pago aplicado a la
   * factura desde cualquier otra pantalla. Sin este puente, el segundo camino
   * dejaría compromisos fantasma inflando el saldo proyectado y los avisos.
   *
   * Reglas, en las dos direcciones (se autocorrige):
   *  · Factura SALDADA (total + notas − pagado ≤ centavo) → se cierran todos
   *    sus compromisos pendientes firmados por el pago que la saldó. El
   *    PENDIENTE DE CONFIRMAR (0204) se cae: nadie lo hizo y la factura se
   *    pagó por otro lado, así que el compromiso deja de ser echeq (si el pago
   *    se anula, la deuda vuelve a Cuentas corrientes y no a un echeq que no
   *    existe). El echeq HECHO es un papel en el banco (0205): pasa a cobrado
   *    con ese pago solo si ES el pago de esta factura —toda su plata va a
   *    ella y se registró con medio echeq—; si no, sigue en la cartera y al
   *    debitarse va a cuenta.
   *  · Factura CON SALDO → se reabren los compromisos cuyo cerrador ya no
   *    está: pago anulado/desaplicado, o una NC (pagoId null) ahora anulada.
   *    El compromiso cerrado por un pago QUE SIGUE APLICADO no se toca — es
   *    una CUOTA pagada de verdad aunque el resto de la factura deba. Y el
   *    echeq pendiente de hacer queda por lo que su parte todavía debe
   *    (7/11/2026, `ajustarPendientesTx`): pagada en parte por otro medio, baja.
   *
   * `tomadas`: las cuotas que ESTE pago está pagando, ya marcadas por quien
   * llama (el «Pagar» de la cuota, el cobro del echeq) y todavía sin su pagoId.
   * No se reabren: si se reabrieran un instante, el ajuste le cargaría este pago
   * al echeq pendiente de otra cuota de la misma factura (la que vence antes).
   */
  async sincronizarCompromisos(tx: any, comprobanteId: number, pagoCerradorId: number | null, tomadas: number[] = []) {
    const comps = await tx.select().from(proveedorCompromisos)
      .where(eq(proveedorCompromisos.comprobanteId, comprobanteId));
    if (!comps.length) return;
    const [c] = await tx.select().from(comprobantes)
      .where(eq(comprobantes.id, comprobanteId)).limit(1);
    // Anulada no tiene saldo que sincronizar: sus pendientes los borra el
    // servicio de comprobantes al anular.
    if (!c || c.estado !== 'confirmado') return;
    const ajuste = await this.ajusteDe(tx, comprobanteId);
    const saldo = money(c.total + ajuste - c.pagado);

    if (saldo <= EPS) {
      const [cerrador] = pagoCerradorId
        ? await tx.select({ medio: proveedorPagos.medio }).from(proveedorPagos).where(eq(proveedorPagos.id, pagoCerradorId)).limit(1)
        : [];
      for (const k of comps.filter((x: any) => !x.pagado)) {
        const [e] = k.echeqId
          ? await tx.select().from(proveedorEcheqs).where(eq(proveedorEcheqs.id, k.echeqId)).limit(1)
          : [];
        const cae = e?.estado === 'pendiente';
        if (cae) {
          await tx.update(proveedorEcheqs)
            .set({ estado: 'anulado', obs: 'No se hizo: la factura se pagó por otro medio.' })
            .where(eq(proveedorEcheqs.id, e.id));
        }
        await tx.update(proveedorCompromisos)
          .set({ pagado: true, pagoId: pagoCerradorId, ...(cae ? { echeqId: null } : {}) })
          .where(eq(proveedorCompromisos.id, k.id));
        if (!e || cae || cerrador?.medio !== 'echeq' || !ECHEQ_EN_CARTERA.includes(e.estado)) continue;
        const [suyo] = await tx.select({
          otras: sql<number>`count(*) filter (where comprobante_id is distinct from ${comprobanteId})::int`,
          suma: sql<number>`coalesce(sum(importe), 0)`,
        }).from(proveedorCompromisos).where(eq(proveedorCompromisos.echeqId, e.id));
        if (!suyo.otras && Math.abs(money(suyo.suma) - money(e.importe)) <= EPS) {
          await tx.update(proveedorEcheqs).set({ estado: 'cobrado', pagoId: pagoCerradorId })
            .where(and(eq(proveedorEcheqs.id, e.id), inArray(proveedorEcheqs.estado, ECHEQ_EN_CARTERA)));
        }
      }
      return;
    }

    const cerrados = comps.filter((x: any) => x.pagado && !tomadas.includes(x.id));
    if (cerrados.length) await this.reabrirCompromisos(tx, comprobanteId, cerrados);
    await ajustarPendientesTx(tx, comprobanteId);
  }

  /** Los compromisos cerrados por un pago que ya no está aplicado vuelven a deber (rama «con saldo» del puente). */
  private async reabrirCompromisos(tx: any, comprobanteId: number, cerrados: any[]) {
    const vivos = await tx.select({ pagoId: proveedorImputaciones.pagoId })
      .from(proveedorImputaciones)
      .innerJoin(proveedorPagos, eq(proveedorPagos.id, proveedorImputaciones.pagoId))
      .where(and(
        eq(proveedorImputaciones.comprobanteId, comprobanteId),
        eq(proveedorPagos.estado, 'activo'),
      ));
    const setVivos = new Set(vivos.map((v: any) => v.pagoId));
    for (const k of cerrados) {
      if (k.pagoId != null && setVivos.has(k.pagoId)) continue; // cuota pagada de verdad
      await tx.update(proveedorCompromisos)
        .set({ pagado: false, pagoId: null })
        .where(eq(proveedorCompromisos.id, k.id));
      /* El echeq cerrado sin pago propio (lo saldó una NC) vuelve a la cartera. El que tiene su pago
       * lo sigue teniendo —el banco debitó— y vuelve recién si ese pago se anula (ver `anular`). */
      if (k.echeqId) {
        await tx.update(proveedorEcheqs).set({ estado: 'emitido' })
          .where(and(eq(proveedorEcheqs.id, k.echeqId), eq(proveedorEcheqs.estado, 'cobrado'), isNull(proveedorEcheqs.pagoId)));
      }
    }
  }

  /** Recalcular un gasto desde afuera (Gastos, al cargar/editar/anular una NC que lo referencia). */
  async recalcularGastoAhora(gastoId: number | null | undefined, tx?: any) {
    if (!gastoId) return;
    if (tx) return this.recalcularGasto(tx, gastoId);
    await this.db.transaction(async (t) => this.recalcularGasto(t, gastoId));
  }

  /** El puente con transacción propia: lo llama Comprobantes cuando una NC/ND
   *  confirmada o anulada cambia el saldo de la factura que ajusta. */
  async sincronizarComprobante(comprobanteId: number) {
    await this.db.transaction(async (tx) => this.sincronizarCompromisos(tx, comprobanteId, null));
  }

  /* ==================================================================== *
   * Lectura
   * ==================================================================== */

  /** Pago con las etiquetas ya resueltas: la UI no tiene que salir a buscarlas. */
  private get selectPago() {
    return {
      id: proveedorPagos.id,
      fecha: proveedorPagos.fecha,
      proveedorId: proveedorPagos.proveedorId,
      proveedorNombre: sql<string>`coalesce(${proveedores.nombre}, 'Sin proveedor')`,
      medio: proveedorPagos.medio,
      destino: proveedorPagos.destino,
      importe: proveedorPagos.importe,
      aplicado: proveedorPagos.aplicado,
      esFlete: proveedorPagos.esFlete,
      concepto: proveedorPagos.concepto,
      referencia: proveedorPagos.referencia,
      sucursalId: proveedorPagos.sucursalId,
      sucursalNombre: sql<string>`coalesce(${sucursales.nombre}, '')`,
      cajaSesionId: proveedorPagos.cajaSesionId,
      cajaMovimientoId: proveedorPagos.cajaMovimientoId,
      usuarioId: proveedorPagos.usuarioId,
      usuarioNombre: sql<string>`coalesce(${usuarios.nombre}, '')`,
      estado: proveedorPagos.estado,
      observaciones: proveedorPagos.observaciones,
      cambioPor: proveedorPagos.cambioPor,
      cuentaPropiaId: proveedorPagos.cuentaPropiaId,
      cuentaPropiaNombre: nombreCuentaSql('proveedor_pagos'),
      /* Nace de una cuenta disponible (0095): la transferencia de un cliente
       * directo al proveedor, o el pago propio a esa cuenta (0151). */
      cuentaDisponible: sql<boolean>`exists (select 1 from cuenta_disponible_pagos cdp where cdp.proveedor_pago_id = proveedor_pagos.id)`,
    };
  }

  private baseQuery() {
    return this.db.select(this.selectPago).from(proveedorPagos)
      .leftJoin(proveedores, eq(proveedores.id, proveedorPagos.proveedorId))
      .leftJoin(sucursales, eq(sucursales.id, proveedorPagos.sucursalId))
      .leftJoin(usuarios, eq(usuarios.id, proveedorPagos.usuarioId))
      .leftJoin(cuentasPropias, eq(cuentasPropias.id, proveedorPagos.cuentaPropiaId));
  }

  async list(q: any = {}) {
    const conds: any[] = [];
    // El mostrador ve solo lo suyo: lo pone el controlador desde la sesión, nunca el query.
    if (q.usuarioId) conds.push(eq(proveedorPagos.usuarioId, Number(q.usuarioId)));
    if (q.proveedorId) conds.push(eq(proveedorPagos.proveedorId, Number(q.proveedorId)));
    if (q.sucursalId) conds.push(eq(proveedorPagos.sucursalId, Number(q.sucursalId)));
    if (q.cajaSesionId) conds.push(eq(proveedorPagos.cajaSesionId, Number(q.cajaSesionId)));
    if (q.destino) conds.push(eq(proveedorPagos.destino, q.destino));
    if (q.estado) conds.push(eq(proveedorPagos.estado, q.estado));
    /* Las dos puntas se arman en hora LOCAL. El `desde` usaba la fecha pelada,
     * que JavaScript interpreta como medianoche UTC: en UTC−3 eso arrancaba a
     * las 21:00 del día anterior y el filtro se comía tres horas de más. */
    if (q.desde) conds.push(sql`${proveedorPagos.fecha} >= ${new Date(`${String(q.desde).slice(0, 10)}T00:00:00`).toISOString()}`);
    if (q.hasta) conds.push(sql`${proveedorPagos.fecha} <= ${new Date(`${String(q.hasta).slice(0, 10)}T23:59:59.999`).toISOString()}`);
    if (q.esFlete === 'true' || q.esFlete === true) conds.push(eq(proveedorPagos.esFlete, true));
    if (q.cambio === 'true' || q.cambio === true) conds.push(isNotNull(proveedorPagos.cambioPor));
    if (q.cuentaPropiaId) {
      const cuenta = Number(q.cuentaPropiaId);
      conds.push(or(eq(proveedorPagos.cuentaPropiaId, cuenta), sql`exists (select 1 from pago_formas f
        where f.pago_id = ${proveedorPagos.id} and f.cuenta_propia_id = ${cuenta})`));
    }
    /* El medio de un pago mixto vive en sus formas (la cabecera guarda solo el primero). */
    if (q.medio) {
      conds.push(sql`(exists (select 1 from pago_formas f where f.pago_id = ${proveedorPagos.id} and f.medio = ${q.medio})
        or (${proveedorPagos.medio} = ${q.medio} and not exists (select 1 from pago_formas f where f.pago_id = ${proveedorPagos.id})))`);
    }
    /* Gerencia › Pagos realizados (16/11/2026, pedido del dueño): las cuentas
     * disponibles son plata de clientes que va directo al proveedor; se pueden
     * sacar del listado para ver solo lo que pagó el negocio. */
    if (q.cuentasDisponibles === 'sin' || q.cuentasDisponibles === 'solo') {
      const hay = sql`exists (select 1 from cuenta_disponible_pagos cdp where cdp.proveedor_pago_id = proveedor_pagos.id)`;
      conds.push(q.cuentasDisponibles === 'sin' ? sql`not ${hay}` : hay);
    }
    // La bandeja que importa: lo que se pagó y todavía no se aplicó a nada.
    if (q.sinAplicar === 'true' || q.sinAplicar === true) {
      conds.push(eq(proveedorPagos.estado, 'activo'));
      conds.push(sql`${proveedorPagos.importe} - ${proveedorPagos.aplicado} > ${EPS}`);
    }
    const limit = Math.min(Math.max(Number(q.limit) || 300, 1), 1000);
    const filas = await this.baseQuery()
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(proveedorPagos.fecha), desc(proveedorPagos.id))
      .limit(limit);
    if (!filas.length) return [];

    /*
     * A qué documento fue cada pago, para TODOS los listados en una consulta.
     * Es la contracara de la traza que muestra la factura: desde el pago se ve
     * qué comprobante lo explica, y si quedó partido entre varios.
     */
    const destinos = await this.destinosDe(filas.map((p) => p.id));
    const formasPorPago = await this.formasDe(filas.map((p) => p.id));
    return filas.map((p) => ({
      ...p,
      saldo: money(p.importe - p.aplicado),
      imputadoA: destinos.get(p.id) ?? [],
      formas: formasPorPago.get(p.id) ?? [],
    }));
  }

  /** `{ pagoId => [{medio, importe, fecha, cuentaPropiaNombre}] }` — el split multi-forma, en una consulta. */
  private async formasDe(ids: number[]) {
    const porId = new Map<number, Array<{ medio: string; importe: number; fecha: Date | null; cuentaPropiaNombre: string | null }>>();
    if (!ids.length) return porId;
    const filas = await this.db.select({
      pagoId: pagoFormas.pagoId, medio: pagoFormas.medio, importe: pagoFormas.importe, fecha: pagoFormas.fecha,
      cuentaPropiaNombre: nombreCuentaSql('pago_formas'),
    }).from(pagoFormas)
      .leftJoin(cuentasPropias, eq(cuentasPropias.id, pagoFormas.cuentaPropiaId))
      .where(inArray(pagoFormas.pagoId, ids))
      .orderBy(pagoFormas.id);
    for (const f of filas) {
      const arr = porId.get(f.pagoId) ?? [];
      arr.push({ medio: f.medio, importe: f.importe, fecha: f.fecha, cuentaPropiaNombre: f.cuentaPropiaNombre });
      porId.set(f.pagoId, arr);
    }
    return porId;
  }

  /** `{ pagoId => [{ etiqueta, importe }] }` en una sola consulta. Lo usan los listados de pagos y el estado de cuenta. */
  async destinosDe(ids: number[]) {
    const porId = new Map<number, DestinoPago[]>();
    if (!ids.length) return porId;

    const filas = await this.db.select({
      pagoId: proveedorImputaciones.pagoId,
      importe: proveedorImputaciones.importe,
      gastoId: proveedorImputaciones.gastoId,
      gastoNumero: gastos.numero,
      comprobanteId: proveedorImputaciones.comprobanteId,
      tipo: comprobantes.tipo,
      letra: comprobantes.letra,
      puntoVenta: comprobantes.puntoVenta,
      numero: comprobantes.numero,
      ajusteId: proveedorImputaciones.ajusteId,
      ajusteFecha: proveedorAjustes.fecha,
    })
      .from(proveedorImputaciones)
      .leftJoin(gastos, eq(gastos.id, proveedorImputaciones.gastoId))
      .leftJoin(comprobantes, eq(comprobantes.id, proveedorImputaciones.comprobanteId))
      .leftJoin(proveedorAjustes, eq(proveedorAjustes.id, proveedorImputaciones.ajusteId))
      .where(inArray(proveedorImputaciones.pagoId, ids))
      .orderBy(proveedorImputaciones.id);

    for (const f of filas) {
      const etiqueta = f.ajusteId ? etiquetaAjuste(f.ajusteFecha!) : f.gastoId
        ? `Gasto #${f.gastoId}${f.gastoNumero ? ` · ${f.gastoNumero}` : ''}`
        : etiquetaDoc({ tipo: f.tipo!, letra: f.letra, puntoVenta: f.puntoVenta, numero: f.numero, id: f.comprobanteId! });
      const arr = porId.get(f.pagoId) ?? [];
      arr.push({ etiqueta, importe: f.importe });
      porId.set(f.pagoId, arr);
    }
    return porId;
  }

  async get(id: number) {
    const [p] = await this.baseQuery().where(eq(proveedorPagos.id, id)).limit(1);
    if (!p) throw new NotFoundException('Pago inexistente.');
    return {
      ...p,
      saldo: money(p.importe - p.aplicado),
      imputaciones: await this.imputacionesDe(id),
      formas: (await this.formasDe([id])).get(id) ?? [],
    };
  }

  /** Imputaciones del pago con la identidad del documento al que fueron. */
  private async imputacionesDe(pagoId: number) {
    const filas = await this.db.select({
      id: proveedorImputaciones.id,
      importe: proveedorImputaciones.importe,
      fecha: proveedorImputaciones.fecha,
      gastoId: proveedorImputaciones.gastoId,
      comprobanteId: proveedorImputaciones.comprobanteId,
      gastoDescripcion: gastos.descripcion,
      gastoNumero: gastos.numero,
      comprobanteTipo: comprobantes.tipo,
      comprobanteLetra: comprobantes.letra,
      comprobantePv: comprobantes.puntoVenta,
      comprobanteNumero: comprobantes.numero,
      ajusteId: proveedorImputaciones.ajusteId,
      ajusteFecha: proveedorAjustes.fecha,
      ajusteMotivo: proveedorAjustes.motivo,
    }).from(proveedorImputaciones)
      .leftJoin(gastos, eq(gastos.id, proveedorImputaciones.gastoId))
      .leftJoin(comprobantes, eq(comprobantes.id, proveedorImputaciones.comprobanteId))
      .leftJoin(proveedorAjustes, eq(proveedorAjustes.id, proveedorImputaciones.ajusteId))
      .where(eq(proveedorImputaciones.pagoId, pagoId))
      .orderBy(proveedorImputaciones.id);

    return filas.map((f) => ({
      id: f.id,
      importe: f.importe,
      fecha: f.fecha,
      tipo: f.ajusteId ? 'ajuste' : f.gastoId ? 'gasto' : 'comprobante',
      docId: f.ajusteId ?? f.gastoId ?? f.comprobanteId,
      // Acá se veía `nota_debito 0001-123`: el valor crudo del enum, en pantalla.
      etiqueta: f.ajusteId ? `${etiquetaAjuste(f.ajusteFecha!)} · ${f.ajusteMotivo}` : f.gastoId
        ? `Gasto #${f.gastoId}${f.gastoNumero ? ` · ${f.gastoNumero}` : ''}${f.gastoDescripcion ? ` · ${f.gastoDescripcion}` : ''}`
        : etiquetaDoc({
          tipo: f.comprobanteTipo ?? 'comprobante',
          letra: f.comprobanteLetra,
          puntoVenta: f.comprobantePv,
          numero: f.comprobanteNumero,
          id: f.comprobanteId!,
        }),
    }));
  }

  /** Pagos de un proveedor con saldo sin aplicar: lo que se puede usar hoy. */
  async disponibles(proveedorId: number, destino?: string) {
    return this.list({ proveedorId, destino, sinAplicar: true, limit: 200 });
  }

  /**
   * Documentos de ese proveedor que todavía deben plata: gastos y facturas o
   * notas de débito de compra. Las notas de crédito no se pagan (restan deuda),
   * así que no aparecen acá.
   *
   * `destino` acota al mundo del pago que se está por aplicar: un pago de
   * mercadería solo puede ir a comprobantes, uno de gastos solo a gastos —
   * listar lo que la aplicación va a rechazar sería ofrecer un botón roto.
   */
  /**
   * LO QUE A COFFIT LE QUEDA POR PAGAR DE CADA FACTURA (4/12/2026): su parte
   * —la MISMA cifra que suma su cuenta corriente, a precio final desde 0176—,
   * con las notas que la ajustan (ND suma, NC resta) y sin lo que Coffit ya
   * pagó directo (0228). No mira el saldo de la factura: lo topea quien la usa.
   */
  async parteCoffitPendiente(ex: any, comprobanteIds: number[]): Promise<Map<number, number>> {
    const ids = [...new Set(comprobanteIds.filter((x) => x > 0))];
    const out = new Map<number, number>(ids.map((id) => [id, 0]));
    if (!ids.length) return out;
    const [papeles, pagadas, corte] = await Promise.all([
      ex.select({
        id: comprobantes.id, ref: comprobantes.refComprobanteId, tipo: comprobantes.tipo, fecha: comprobantes.fecha,
        cuentaFecha: comprobantes.cuentaFecha, neto: comprobantes.netoCafeteria, final: comprobantes.finalCafeteria,
      }).from(comprobantes).where(and(
        eq(comprobantes.estado, 'confirmado'),
        or(inArray(comprobantes.id, ids), and(inArray(comprobantes.refComprobanteId, ids), inArray(comprobantes.tipo, ['nota_credito', 'nota_debito']))),
      )),
      ex.select({ id: proveedorImputaciones.comprobanteId, importe: sql<number>`sum(${proveedorImputaciones.importe})` })
        .from(proveedorImputaciones)
        .innerJoin(proveedorPagos, eq(proveedorPagos.id, proveedorImputaciones.pagoId))
        .where(and(inArray(proveedorImputaciones.comprobanteId, ids), eq(proveedorPagos.estado, 'activo'), eq(proveedorPagos.medio, 'pago_coffit')))
        .groupBy(proveedorImputaciones.comprobanteId),
      sinIvaHasta(ex),
    ]);
    for (const c of papeles) {
      const id = ids.includes(c.id) ? c.id : c.ref;
      const parte = segunCorte(corte, c.cuentaFecha ?? c.fecha, Number(c.neto) || 0, Number(c.final) || 0);
      out.set(id, (out.get(id) ?? 0) + (c.tipo === 'nota_credito' ? -parte : parte));
    }
    for (const x of pagadas) out.set(x.id, (out.get(x.id) ?? 0) - Number(x.importe));
    for (const [id, v] of out) out.set(id, Math.max(0, money(v)));
    return out;
  }

  async documentosPendientes(proveedorId: number, destino?: string, ex: any = this.db) {
    const [gs, cs] = await Promise.all([
      destino === 'mercaderia' ? [] : ex.select().from(gastos).where(and(
        eq(gastos.proveedorId, proveedorId),
        ne(gastos.estado, 'anulado'),
        sql`${gastos.total} - ${gastos.pagado} > ${EPS}`,
      )).orderBy(gastos.fecha),
      /*
       * EL SALDO DE LA FACTURA DESCUENTA SUS NOTAS.
       * ------------------------------------------------------------------------
       * `total - pagado` no alcanzaba: una NC de $50.000 contra una factura de
       * $200.000 restaba de la deuda TOTAL del proveedor, pero acá la factura
       * seguía ofreciendo $200.000 — y el que paga factura por factura le pagaba
       * de más. Ahora el saldo suma las ND y resta las NC que la referencian.
       *
       * Y la ND que referencia una factura NO se lista aparte: su importe ya
       * está sumado en el saldo de esa factura, así que listarla también sería
       * cobrarla dos veces. La ND sin referencia sí sigue siendo un documento
       * pagable por sí mismo (un ajuste general del proveedor).
       *
       * NO se filtra el saldo en SQL a propósito. Se probó con una subconsulta
       * correlacionada y **falló en silencio**: Drizzle renderiza la columna del
       * SELECT sin calificar (`"id"`), así que dentro de la subconsulta esa `id`
       * resolvía a la fila de ADENTRO y la condición quedaba
       * `n.ref_comprobante_id = n.id` — nunca verdadera, ajuste siempre 0, sin
       * ningún error. El ajuste se calcula abajo en JS: es una consulta más, el
       * conjunto es de UN proveedor, y no hay correlación que se rompa sola.
       *
       * Tampoco se prefiltra por `total - pagado > 0`: una factura ya pagada a la
       * que después le llega una ND vuelve a deber, y ese prefiltro la habría
       * escondido.
       */
      destino === 'gastos' ? [] : ex.select().from(comprobantes).where(and(
        eq(comprobantes.proveedorId, proveedorId),
        eq(comprobantes.estado, 'confirmado'),
        // LISTA DE TIPOS · documentos pagables. La liquidación (la mitad sin
        // factura) se paga como cualquier otra deuda del proveedor.
        inArray(comprobantes.tipo, ['factura', 'liquidacion', 'nota_debito']),
        // La ND que ajusta una factura vive dentro del saldo de esa factura.
        or(ne(comprobantes.tipo, 'nota_debito'), isNull(comprobantes.refComprobanteId)),
      )).orderBy(comprobantes.fecha),
    ]);

    /* Lo que las notas le sumaron o restaron a cada uno de esos documentos. */
    const ajustes = new Map<number, number>();
    /*
     * Los echeqs vivos que cubren cada factura (7/11/2026): quien la paga ve si
     * ya tiene uno hecho (pagarla también es pagar dos veces) o uno pendiente de
     * hacer (que se da de baja solo al pagarla por otro medio). `cubre`: del
     * hecho, su parte entera —es lo que el banco va a debitar, y lo que
     * `hacerLugar` reserva—; del pendiente, lo que esa parte todavía debe.
     */
    const echeqsDe = new Map<number, Array<{ id: number; estado: string; numero: string; banco: string; fechaVenc: Date; cubre: number }>>();
    if (cs.length) {
      const ks = await ex.select({
        comprobanteId: proveedorCompromisos.comprobanteId,
        id: proveedorEcheqs.id, estado: proveedorEcheqs.estado, numero: proveedorEcheqs.numero,
        banco: proveedorEcheqs.banco, fechaVenc: proveedorEcheqs.fechaVenc,
        parte: proveedorCompromisos.importe, falta: faltaCompromiso,
      }).from(proveedorCompromisos)
        .innerJoin(proveedorEcheqs, eq(proveedorEcheqs.id, proveedorCompromisos.echeqId))
        .where(and(
          inArray(proveedorCompromisos.comprobanteId, cs.map((c: any) => c.id)),
          eq(proveedorCompromisos.pagado, false),
          inArray(proveedorEcheqs.estado, ECHEQ_VIVOS),
        )).orderBy(proveedorEcheqs.fechaVenc, proveedorEcheqs.id);
      for (const k of ks) {
        const cubre = money(Number(k.estado === 'pendiente' ? k.falta : k.parte));
        if (cubre <= EPS) continue;
        const l = echeqsDe.get(k.comprobanteId!) ?? [];
        l.push({ id: k.id, estado: k.estado, numero: k.numero, banco: k.banco, fechaVenc: k.fechaVenc, cubre });
        echeqsDe.set(k.comprobanteId!, l);
      }
      const notas = await ex.select({
        ref: comprobantes.refComprobanteId,
        tipo: comprobantes.tipo,
        total: comprobantes.total,
      }).from(comprobantes).where(and(
        inArray(comprobantes.refComprobanteId, cs.map((c) => c.id)),
        inArray(comprobantes.tipo, ['nota_credito', 'nota_debito']),
        eq(comprobantes.estado, 'confirmado'),
      ));
      for (const n of notas) {
        const signo = n.tipo === 'nota_debito' ? 1 : -1;
        ajustes.set(n.ref!, money((ajustes.get(n.ref!) ?? 0) + signo * n.total));
      }
    }

    return [
      ...gs.map((g: any) => ({
        tipo: 'gasto' as const,
        docId: g.id,
        fecha: g.fecha,
        vencimiento: g.vencimiento,
        etiqueta: `Gasto #${g.id}${g.numero ? ` · ${g.numero}` : ''}`,
        detalle: g.descripcion,
        total: g.total,
        pagado: g.pagado,
        saldo: money(g.total - g.pagado),
      })),
      ...cs.map((c: any) => {
        const ajuste = ajustes.get(c.id) ?? 0;
        return {
          tipo: 'comprobante' as const,
          docId: c.id,
          /* Para la pantalla de pago: una NC suelta se aplica solo a una factura de su misma letra (`aplicarNotas`). */
          tipoDoc: c.tipo,
          letra: c.letra,
          fecha: c.fecha,
          vencimiento: c.vencimientoPago,
          etiqueta: etiquetaDoc(c),
          detalle: c.observaciones,
          total: c.total,
          pagado: c.pagado,
          // Lo que le sumaron o restaron sus notas. Viaja para que la pantalla
          // pueda decir POR QUÉ el saldo no es total − pagado.
          ajuste: money(ajuste),
          saldo: money(c.total + ajuste - c.pagado),
          echeqs: echeqsDe.get(c.id) ?? [],
        };
      // Saldado (o dado vuelta por una NC grande) no se ofrece para pagar.
      }).filter((d) => d.saldo > EPS),
    ].sort((a, b) => new Date(a.fecha).getTime() - new Date(b.fecha).getTime());
  }

  /**
   * Cuenta corriente REAL del proveedor: lo que se le compró (mercadería y
   * gastos) menos lo que se le pagó. Hasta ahora el saldo solo podía crecer
   * porque no había dónde registrar los pagos.
   */
  async cuenta(proveedorId: number) {
    const [comp, gast, pag, ajs] = await Promise.all([
      this.db.select({
        // LISTA DE TIPOS · la cuenta corriente del proveedor, incluida la
        // liquidación: se le debe igual, y se le paga en el mismo acto.
        deuda: sql<number>`coalesce(sum(case when ${comprobantes.tipo} in ('factura','liquidacion','nota_debito') then ${comprobantes.total} when ${comprobantes.tipo} = 'nota_credito' then -${comprobantes.total} else 0 end), 0)`,
      }).from(comprobantes).where(and(
        eq(comprobantes.proveedorId, proveedorId),
        eq(comprobantes.estado, 'confirmado'),
      )),
      this.db.select({ deuda: sql<number>`coalesce(sum(${gastos.total}), 0)` })
        .from(gastos).where(and(eq(gastos.proveedorId, proveedorId), ne(gastos.estado, 'anulado'))),
      this.db.select({
        pagado: sql<number>`coalesce(sum(${proveedorPagos.importe}), 0)`,
        sinAplicar: sql<number>`coalesce(sum(${proveedorPagos.importe} - ${proveedorPagos.aplicado}), 0)`,
      }).from(proveedorPagos).where(and(
        eq(proveedorPagos.proveedorId, proveedorId),
        eq(proveedorPagos.estado, 'activo'),
      )),
      /* LOS AJUSTES DEL ESTADO DE CUENTA (27/9/2026). Estaban solo allá: el
       * mismo proveedor daba −$9.584 acá y −$259.584 en su estado de cuenta.
       * Un saldo, una fórmula: mercadería + gastos + ajustes − pagos. */
      this.db.select({ total: sql<number>`coalesce(sum(${proveedorAjustes.importe}), 0)` })
        .from(proveedorAjustes).where(eq(proveedorAjustes.proveedorId, proveedorId)),
    ]);

    const ajustes = money(Number(ajs[0]?.total) || 0);
    const mercaderia = money(Number(comp[0]?.deuda) || 0);
    const gastosTotal = money(Number(gast[0]?.deuda) || 0);
    const pagado = money(Number(pag[0]?.pagado) || 0);
    return {
      proveedorId,
      mercaderia,
      gastos: gastosTotal,
      comprado: money(mercaderia + gastosTotal),
      ajustes,
      pagado,
      // Positivo = se le debe. Negativo = se le pagó de más (queda a favor).
      saldo: money(mercaderia + gastosTotal + ajustes - pagado),
      sinAplicar: money(Number(pag[0]?.sinAplicar) || 0),
    };
  }

  /** Contador liviano para el aviso del ERP: cuánta plata está sin rendir. */
  async resumenSinAplicar(destino?: string) {
    const conds: any[] = [
      eq(proveedorPagos.estado, 'activo'),
      sql`${proveedorPagos.importe} - ${proveedorPagos.aplicado} > ${EPS}`,
    ];
    if (destino === 'mercaderia' || destino === 'gastos') {
      conds.push(eq(proveedorPagos.destino, destino));
    }
    const [r] = await this.db.select({
      cantidad: sql<number>`count(*)::int`,
      total: sql<number>`coalesce(sum(${proveedorPagos.importe} - ${proveedorPagos.aplicado}), 0)`,
    }).from(proveedorPagos).where(and(...conds));
    return { cantidad: Number(r?.cantidad) || 0, total: money(Number(r?.total) || 0) };
  }

  /* ==================================================================== *
   * Escritura
   * ==================================================================== */

  /**
   * EL ECHEQ DEL PAGO (0268, pedido del dueño: «al crear un echeq desde el mismo
   * proveedor igual tiene que mostrarse en Proveedores › Echeqs, porque son
   * echeqs también»). Cada parte con medio echeq —o el pago entero, si es echeq—
   * queda como un echeq cobrado con este pago, en la misma transacción. Sin el
   * papel cargado nace sin número ni banco; la ventana del pago lo dice.
   *
   * Es para el pago que YA salió. El echeq que se debita más adelante no es un
   * pago: se hace desde «Pagarle» y espera en la cartera hasta que se cobra.
   *
   * Si el pago ya cerró un echeq de la cartera (lo hace el puente al saldar su
   * factura), el echeq es ese y no se crea otro: por eso corre DESPUÉS de aplicar.
   * `partes`: una entrada por echeq. Al editar el pago, los existentes se
   * actualizan en orden, los que sobran se anulan y los que faltan se crean.
   */
  private async sincronizarEcheqsDelPago(tx: any, pagoId: number, proveedorId: number, partes: Array<{ importe: number; fecha: Date }>) {
    const [deCartera] = await tx.select({ id: proveedorEcheqs.id }).from(proveedorEcheqs)
      .where(and(eq(proveedorEcheqs.pagoId, pagoId), eq(proveedorEcheqs.delPago, false))).limit(1);
    if (deCartera) return;
    const existentes: Array<{ id: number }> = await tx.select({ id: proveedorEcheqs.id }).from(proveedorEcheqs)
      .where(and(eq(proveedorEcheqs.pagoId, pagoId), eq(proveedorEcheqs.delPago, true), eq(proveedorEcheqs.estado, 'cobrado')))
      .orderBy(proveedorEcheqs.id);
    for (let i = 0; i < partes.length; i++) {
      const { importe, fecha } = partes[i];
      if (existentes[i]) {
        await tx.update(proveedorEcheqs)
          .set({ importe, fechaEmision: fecha, fechaVenc: fecha })
          .where(eq(proveedorEcheqs.id, existentes[i].id));
      } else {
        await tx.insert(proveedorEcheqs).values({
          numero: '', banco: '', importe, fechaEmision: fecha, fechaVenc: fecha,
          proveedorId, destinatario: '', pagoId, delPago: true, estado: 'cobrado',
          obs: `Registrado con el pago #${pagoId}: el papel no se cargó (sin número ni banco).`,
        });
      }
    }
    const sobrantes = existentes.slice(partes.length).map((e) => e.id);
    if (sobrantes.length) {
      await tx.update(proveedorEcheqs).set({ estado: 'anulado', obs: `El pago #${pagoId} ya no paga con echeq.` })
        .where(inArray(proveedorEcheqs.id, sobrantes));
    }
  }

  /**
   * `sucursalSesion`: la sucursal con la que se LOGUEÓ quien pide. Es lo que
   * cierra la mitad que faltaba del candado del turno de caja (ver adentro).
   *
   * Es OBLIGATORIO a propósito, aunque haga más ruido en los tres llamadores
   * internos (el pago contado de una factura y los dos de Gastos): si fuera
   * opcional, cada uno de ellos sería un desvío que se saltea el candado sin
   * que nada lo avise — y son justamente caminos que aceptan un `cajaSesionId`.
   *
   * `cruzaSucursales` es `esJefe(sesion)`: habilita imputar el pago a un
   * documento de otra sucursal (ver la guarda en `aplicar`). Va como bandera y
   * no como sesión entera porque este servicio no debe conocer el modelo de
   * permisos: le alcanza con saber si esta operación puede cruzar o no.
   */
  async crear(
    dto: CrearPagoDto, sucursalSesion: number, cruzaSucursales = false, enAltaComprobante = false,
    opciones: { cuotasTomadas?: number[]; controlarDuplicado?: boolean; cobraEcheq?: boolean } = {},
  ) {
    const importe = money(dto.importe);
    if (importe <= 0) throw new BadRequestException('El importe del pago tiene que ser mayor a 0.');
    /* EL RELEVO DE CAJA (0088): si el POS tiene un operador puesto, el pago lo
     * firma él. Se resuelve UNA vez y se pisa `dto.usuarioId` para que todos
     * los usos de abajo (pago, egreso, imputaciones, fletes) firmen igual. */
    const operadorResuelto = await resolverOperador(this.db, (dto as any).operadorId, dto.usuarioId);
    if (operadorResuelto) dto.usuarioId = operadorResuelto;

    let proveedorId: number | null = null;
    let prov: any = null;
    if (dto.proveedorId) {
      [prov] = await this.db.select().from(proveedores).where(eq(proveedores.id, Number(dto.proveedorId))).limit(1);
      if (!prov) throw new BadRequestException('Proveedor inválido.');
      proveedorId = prov.id;
    }
    /* El pago queda firmado con un usuario, y esa firma es lo que se mira en el
     * arqueo cuando falta plata: tiene que ser alguien que exista y esté activo.
     * No prueba QUIÉN pidió la operación —eso lo declara el cliente hasta que
     * haya sesión autenticada—, pero cierra la puerta a firmar con un id
     * cualquiera o con uno dado de baja. */
    if (dto.usuarioId) {
      const [u] = await this.db.select({ id: usuarios.id, activo: usuarios.activo })
        .from(usuarios).where(eq(usuarios.id, Number(dto.usuarioId))).limit(1);
      if (!u) throw new BadRequestException('El usuario que registra el pago no existe.');
      if (!u.activo) throw new BadRequestException('Ese usuario está dado de baja: no puede registrar pagos.');
    }

    await exigirFueraDeConciliado(this.db, proveedorId, dto.fecha, 'registrar un pago');

    // Un pago que va a quedar a cuenta necesita saber DE QUIÉN es esa cuenta.
    if (!proveedorId && !dto.imputaciones?.length) {
      throw new BadRequestException(
        'Elegí el proveedor: un pago a cuenta necesita saber a quién se le pagó para poder aplicarlo después.',
      );
    }

    /*
     * El destino explícito manda. Sin él, la mejor evidencia es a qué se
     * imputa en el mismo acto; y si tampoco hay imputación, las marcas del
     * proveedor (el que SOLO factura gastos no puede ser de mercadería).
     */
    const provSoloGastos = prov?.proveeGastos && !prov?.proveeMercaderia;
    const destino: 'mercaderia' | 'gastos' = dto.destino
      ?? (dto.imputaciones?.some((x) => x.gastoId) ? 'gastos'
        : dto.imputaciones?.some((x) => x.comprobanteId) ? 'mercaderia'
          : (provSoloGastos || !proveedorId) ? 'gastos' : 'mercaderia');

    /*
     * EL FLETE (0069) ES SIEMPRE DE LA CUENTA DE MERCADERÍA.
     * ----------------------------------------------------------------------
     * Marcarlo dice "esta plata la puso el proveedor y él la descuenta de su
     * factura", y de ahí sale la exención del candado del modo "por facturas"
     * en `aplicar`. Dejar que se marque un pago de GASTOS abriría esa exención
     * a un mundo donde no aplica; y sin proveedor no hay cuenta de la cual
     * descontarlo, así que el flete no tendría a quién pertenecer.
     *
     * El flete que se le paga a un fletero propio —el que factura a nombre
     * nuestro y nadie nos reintegra— es un gasto de verdad y va por Gastos.
     */
    const esFlete = dto.esFlete === true;
    if (esFlete && destino !== 'mercaderia') {
      throw new BadRequestException(
        'El flete que el proveedor descuenta se registra contra su cuenta de MERCADERÍA. '
        + 'Si es un flete propio que nadie te reintegra, va como gasto.',
      );
    }
    if (esFlete && !proveedorId) {
      throw new BadRequestException(
        'Elegí el proveedor: el flete se descuenta de la factura de alguien.',
      );
    }
    // Que el mayor y el arqueo digan "Flete" aunque nadie haya escrito nada.
    const concepto = ((dto.concepto ?? '').trim() || (esFlete ? 'Flete de la entrega' : ''));

    /*
     * MULTI-FORMA (0068): si vienen partes, la suma TIENE que dar el importe
     * del pago — un split que no cuadra con la cabecera es el bug clásico de
     * los reportes por medio. El medio "principal" pasa a ser la primera
     * parte, para que los listados simples sigan teniendo qué mostrar sin
     * agregar sobre el split.
     */
    await exigirPagoCoffit(this.db, dto);
    const parteCoffit = dto.parteCoffit ?? [];
    const importeCoffit = money(parteCoffit.reduce((a, x) => a + money(x.importe), 0));
    if (parteCoffit.length) {
      if (!proveedorId || destino !== 'mercaderia' || esFlete || parteCoffit.some((x) => !x.comprobanteId || x.gastoId)) {
        throw new BadRequestException('La parte de Coffit va contra facturas de mercadería de un proveedor.');
      }
      if (dto.medio === 'pago_coffit') {
        throw new BadRequestException('Si todo lo paga Coffit, es un solo pago «Lo pagó Coffit»: no hace falta partirlo.');
      }
      await exigirCuentaAbierta(this.db, dto.fecha ?? null, 'registrar un pago de Coffit con esa fecha');
    }
    /* De qué cuenta de Coffit sale su parte (0256): como cualquier pago «Lo pagó Coffit». */
    const cuentaCoffit = parteCoffit.length
      ? await cuentaDeTransferencia(this.db, 'pago_coffit', { cuentaPropiaId: dto.cuentaCoffitId, cuentaAMano: dto.cuentaCoffitAMano })
      : null;
    const formas = await Promise.all((dto.formas ?? []).map(async (f) => ({
      medio: f.medio as any,
      importe: money(f.importe),
      fecha: f.fecha ? new Date(`${f.fecha}T00:00:00`) : null,
      ...await cuentaDeTransferencia(this.db, f.medio, f),
    })));
    if (formas.length) {
      const suma = money(formas.reduce((a, f) => a + f.importe, 0));
      if (Math.abs(suma - importe) > EPS) {
        throw new BadRequestException(
          `Las partes del pago suman ${suma.toFixed(2)} pero el pago dice ${importe.toFixed(2)}: tienen que coincidir.`,
        );
      }
    }
    const medio = (formas[0]?.medio ?? dto.medio ?? 'efectivo') as any;
    /* EFECTIVO POR TRANSFERENCIA (0175): el proveedor recibe una transferencia
     * que hizo otra persona a cambio de nuestro efectivo. */
    const cambioPor = (dto.cambioPor ?? '').trim() || null;
    if (cambioPor && (formas.length || medio !== 'transferencia')) {
      throw new BadRequestException('El efectivo por transferencia es un pago de un solo medio, por transferencia.');
    }
    /* MIS CUENTAS (0207): de cuál salió la transferencia. En un pago mixto lo dice cada parte. */
    const cuenta = formas.length ? { cuentaPropiaId: null, cuentaAMano: null } : await cuentaDeTransferencia(this.db, medio, dto, cambioPor);
    /** Lo que sale del CAJÓN: la parte en efectivo del split — o todo, si el
     *  pago es simple y en efectivo (también el efectivo que se cambió por la
     *  transferencia). Es lo único que el arqueo tiene que ver. */
    const importeEfectivo = formas.length
      ? money(formas.filter((f) => f.medio === 'efectivo').reduce((a, f) => a + f.importe, 0))
      : (medio === 'efectivo' || cambioPor ? importe : 0);
    const id = await this.db.transaction(async (tx) => {
      let cajaMovimientoId: number | null = null;
      let cajaSesionId: number | null = null;
      let sucursalId: number | null = dto.sucursalId ?? null;

      /*
       * EL PAGO GEMELO (27/9/2026). Un doble clic en "Pagar" registraba dos
       * pagos idénticos (probado: dos de $777 a la vez, y un gasto de $1.000
       * con $800 pagados por dos clics de $400). La pantalla tiene su candado,
       * pero lo que se acepta no puede depender de la pantalla.
       *
       * Solo lo piden las pantallas donde una persona teclea el pago (ver
       * `controlarDuplicado`): las cuotas y los echeqs ya tienen su propio
       * reclamo, y dos cuotas iguales pagadas el mismo día son legítimas.
       *
       * El candado consultivo serializa a los que pagan AL MISMO destinatario:
       * el segundo espera al primero y, cuando pasa, ya lo ve. Si la persona de
       * verdad paga dos veces lo mismo el mismo día, lo confirma.
       */
      if (opciones.controlarDuplicado && !dto.confirmarDuplicado) {
        const destinoGemelo = proveedorId
          ? `prov:${proveedorId}`
          : `doc:${dto.imputaciones?.[0]?.gastoId ?? ''}:${dto.imputaciones?.[0]?.comprobanteId ?? ''}`;
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`pago-gemelo:${destinoGemelo}`}))`);
        /* El día con la MISMA convención con que se guarda la fecha del pago
         * (medianoche local del servidor): comparar en otro huso corría el día. */
        const desdeDia = dto.fecha ? new Date(`${dto.fecha.slice(0, 10)}T00:00:00`) : (() => {
          const d = new Date(); d.setHours(0, 0, 0, 0); return d;
        })();
        const hastaDia = new Date(desdeDia); hastaDia.setDate(hastaDia.getDate() + 1);
        const conds: any[] = [
          eq(proveedorPagos.estado, 'activo'),
          sql`abs(${proveedorPagos.importe} - ${importe}) < ${EPS}`,
          eq(proveedorPagos.medio, medio),
          sql`${proveedorPagos.fecha} >= ${desdeDia.toISOString()}`,
          sql`${proveedorPagos.fecha} < ${hastaDia.toISOString()}`,
        ];
        if (proveedorId) conds.push(eq(proveedorPagos.proveedorId, proveedorId));
        else {
          const imp = dto.imputaciones?.[0];
          conds.push(sql`exists (select 1 from proveedor_imputaciones i where i.pago_id = ${proveedorPagos.id}
            and ${imp?.gastoId ? sql`i.gasto_id = ${imp.gastoId}` : sql`i.comprobante_id = ${imp?.comprobanteId ?? 0}`})`);
        }
        const [gemelo] = await tx.select({ id: proveedorPagos.id }).from(proveedorPagos)
          .where(and(...conds)).orderBy(desc(proveedorPagos.id)).limit(1);
        if (gemelo) {
          throw new ConflictException({
            duplicado: gemelo.id,
            message: `Ese mismo día ya hay un pago igual (pago #${gemelo.id}: $${importe.toFixed(2)} por ${medio}`
              + `${prov ? ` a ${prov.nombre}` : ''}). Si de verdad es otro pago, confirmalo.`,
          });
        }
      }

      /*
       * Efectivo desde un turno abierto: la plata sale del cajón, así que el
       * arqueo lo tiene que ver. El egreso se crea en la MISMA transacción —
       * un pago registrado sin su egreso descuadraría la caja de esa noche.
       * Con multi-forma, el egreso es SOLO la parte en efectivo: la
       * transferencia no salió de ningún cajón.
       */
      if (importeEfectivo > EPS && dto.cajaSesionId) {
        /*
         * EL TURNO SE LEE CON CANDADO, y no es por el saldo: es contra el CIERRE.
         *
         * Sin candado, un cierre de caja simultáneo sumaba el arqueo, este egreso
         * entraba después, y el turno quedaba cerrado con un egreso que
         * `sistemaEfectivo` no contaba. La diferencia del arqueo quedaba mal por
         * ese importe y **congelada en la fila**, así que no se detectaba más.
         * Con el candado, uno de los dos espera: o el cierre cuenta el egreso, o
         * el pago se rechaza porque el turno ya cerró. Las dos son correctas.
         */
        const [sesion] = await tx.select().from(cajaSesiones)
          .where(eq(cajaSesiones.id, Number(dto.cajaSesionId))).limit(1).for('update');
        if (!sesion) throw new BadRequestException('Turno de caja inexistente.');
        if (sesion.estado !== 'abierta') {
          throw new BadRequestException('Ese turno de caja está cerrado: no se le pueden cargar egresos.');
        }
        /*
         * LA SUCURSAL DEL PAGO ES LA DEL TURNO, no la que dice el pedido.
         *
         * Antes era `sucursalId ?? sesion.sucursalId`: si el pedido mandaba otra
         * sucursal, ganaba la del pedido y el egreso quedaba registrado en el
         * arqueo de un turno de una sucursal, con el pago diciendo que fue de
         * otra. Con eso se le podía cargar un egreso al cajón de cualquier
         * sucursal con turno abierto. Ahora manda el turno y la discrepancia se
         * rechaza en vez de resolverse sola.
         *
         * Y ACÁ ESTÁ LA MITAD QUE FALTABA, cerrada el 12/8 con la sesión ya
         * autenticada: **el turno tiene que ser el de la sucursal con la que se
         * logueó quien pide**. Sin esto, el candado de arriba no servía de nada:
         * bastaba con NO mandar `sucursalId` y pasar el `cajaSesionId` de un
         * turno abierto de otra sucursal para cargarle un egreso al cajón
         * ajeno — la cajera de Fontana cerraba el arqueo en falta y la
         * diferencia quedaba congelada en la fila.
         *
         * Los ids de turno se ven en cualquier listado de pagos, así que no
         * había que adivinar nada.
         */
        if (sesion.sucursalId !== sucursalSesion) {
          throw new ForbiddenException(
            'Ese turno de caja es de otra sucursal. El egreso en efectivo sale del cajón de la sucursal '
            + 'con la que entraste.',
          );
        }
        if (sucursalId != null && sucursalId !== sesion.sucursalId) {
          throw new BadRequestException(
            'Ese turno de caja es de otra sucursal: el egreso sale del cajón donde está abierto el turno.',
          );
        }
        sucursalId = sesion.sucursalId;
        const nombreProv = prov?.nombre ?? '';
        const [mov] = await tx.insert(cajaMovimientos).values({
          cajaSesionId: sesion.id,
          tipo: 'egreso',
          importe: importeEfectivo,
          motivo: `${esFlete ? 'Flete a cuenta del proveedor' : 'Pago a proveedor'}`
            + `${nombreProv ? ` · ${nombreProv}` : ''}${concepto ? ` · ${concepto}` : ''}`
            + (cambioPor ? ` · efectivo por transferencia (${cambioPor})` : '')
            + (formas.length && importeEfectivo < importe - EPS ? ` · efectivo de un pago mixto de ${importe.toFixed(2)}` : ''),
          usuarioId: dto.usuarioId ?? null,
        }).returning();
        cajaMovimientoId = mov.id;
        cajaSesionId = sesion.id;
      }

      const [pago] = await tx.insert(proveedorPagos).values({
        // T00:00:00 = hora LOCAL: 'AAAA-MM-DD' pelado se parsea UTC y el día
        // se corre uno para atrás en UTC−3 (el pago de hoy figuraba ayer).
        fecha: dto.fecha ? new Date(`${dto.fecha.slice(0, 10)}T00:00:00`) : undefined,
        proveedorId,
        medio,
        destino,
        importe,
        aplicado: 0,
        esFlete,
        concepto,
        referencia: (dto.referencia ?? '').trim(),
        sucursalId,
        cajaSesionId,
        cajaMovimientoId,
        usuarioId: dto.usuarioId ?? null,
        estado: 'activo',
        observaciones: (dto.observaciones ?? '').trim(),
        cambioPor,
        ...cuenta,
      }).returning();

      // El split del pago, en la misma transacción que su cabecera.
      if (formas.length) {
        await tx.insert(pagoFormas).values(formas.map((f) => ({
          pagoId: pago.id, medio: f.medio, importe: f.importe, fecha: f.fecha ?? undefined, cuentaPropiaId: f.cuentaPropiaId, cuentaAMano: f.cuentaAMano,
        })));
      }

      /*
       * LOS FLETES SE APLICAN PRIMERO, y el orden no es un detalle.
       * ----------------------------------------------------------------------
       * La factura dice $100.000 y se le transfieren $80.000 porque ya se le
       * adelantaron $20.000 de flete. Si el pago propio entrara primero, sería
       * un pago PARCIAL contra una factura que todavía debe $100.000 — y el
       * candado del modo "por facturas" lo rechazaría con razón. Aplicando el
       * flete antes, el saldo queda en $80.000 y el pago cae por el saldo
       * exacto: pasa el candado sin ninguna excepción.
       *
       * Todo dentro de la MISMA transacción: si el pago falla, el flete vuelve
       * a estar disponible. Quedarse a mitad de camino sería lo peor —el flete
       * imputado a una factura que nadie terminó de pagar.
       */
      await this.aplicarNotas(tx, dto.notas ?? [], proveedorId);
      await this.aplicarFletes(tx, dto.fletes ?? [], proveedorId, dto.usuarioId, cruzaSucursales);

      /*
       * LA PARTE DE COFFIT, ANTES QUE EL PAGO PROPIO (4/12/2026). Mismo motivo
       * que los fletes: baja el saldo de la factura y el pago propio cae por lo
       * que queda. Coffit paga JUSTO lo suyo: más le dejaría plata a favor por
       * una compra que no era de él, y menos dejaría la factura a medias.
       */
      if (parteCoffit.length) {
        const pendiente = await this.parteCoffitPendiente(tx, parteCoffit.map((x) => x.comprobanteId!));
        for (const x of parteCoffit) {
          if (Math.abs(money(x.importe) - (pendiente.get(x.comprobanteId!) ?? 0)) > EPS) {
            throw new BadRequestException(
              `De esa factura a Coffit le tocan ${(pendiente.get(x.comprobanteId!) ?? 0).toFixed(2)}: su pago va por eso justo, no por ${money(x.importe).toFixed(2)}.`,
            );
          }
        }
        const [pagoCoffit] = await tx.insert(proveedorPagos).values({
          fecha: dto.fecha ? new Date(`${dto.fecha.slice(0, 10)}T00:00:00`) : undefined,
          proveedorId,
          medio: 'pago_coffit',
          destino: 'mercaderia',
          importe: importeCoffit,
          aplicado: 0,
          concepto: (concepto ? `Lo pagó Coffit · ${concepto}` : 'Lo pagó Coffit').slice(0, 300),
          referencia: (dto.referencia ?? '').trim(),
          sucursalId,
          usuarioId: dto.usuarioId ?? null,
          estado: 'activo',
          observaciones: `Su parte, junto con el pago #${pago.id} de Sabor y Aroma.`,
          ...cuentaCoffit,
        }).returning();
        await this.aplicar(tx, pagoCoffit.id, parteCoffit, dto.usuarioId, cruzaSucursales);
      }

      if (dto.imputaciones?.length) {
        await this.aplicar(
          tx, pago.id, dto.imputaciones, dto.usuarioId, cruzaSucursales, enAltaComprobante, opciones.cuotasTomadas,
        );
      }
      await this.aplicarCuentaLibre(proveedorId, tx);
      // El echeq con que se pagó queda en Proveedores › Echeqs (0268). «Cobrar» ya tiene el suyo.
      if (!opciones.cobraEcheq && proveedorId) {
        await this.sincronizarEcheqsDelPago(tx, pago.id, proveedorId, partesEcheq(pago, formas));
      }
      return pago.id;
    });
    return this.get(id);
  }

  /**
   * CUENTA LIBRE: LO PAGADO CANCELA LO MÁS VIEJO, DE VERDAD (27/10/2026,
   * pedido del dueño: «las transferencias que me las tome solas, me las
   * muestra como pago sin aplicar»). En modo 'libre' la regla ya era FIFO,
   * pero solo para la antigüedad: la plata quedaba «sin aplicar» y la factura
   * figuraba impaga entera, también al ir a pagarla. Ahora lo que cada pago
   * tiene sin aplicar (del más viejo al más nuevo) se aplica a los documentos
   * impagos de su mundo (del más viejo al más nuevo). Corre cuando entra plata
   * o deuda. Los fletes no: tienen su propio descuento.
   *
   * Cruza sucursales a propósito: en cuenta libre la deuda es del proveedor,
   * no de un mostrador, y la regla la aplica el sistema, no una persona.
   *
   * En un SAVEPOINT: si algo no se puede aplicar, la plata queda sin aplicar
   * como antes y lo que la llamó (una venta, una factura) sigue su curso.
   */
  async aplicarCuentaLibre(proveedorId: number | null | undefined, tx?: any): Promise<void> {
    if (!proveedorId) return;
    if (!tx) return this.db.transaction((t) => this.aplicarCuentaLibre(proveedorId, t));
    try {
      await tx.transaction(async (sp: any) => {
        // Candado sobre el proveedor: dos corridas a la vez no reparten la misma plata.
        const [p] = await sp.select({ modo: proveedores.modoCuenta }).from(proveedores)
          .where(eq(proveedores.id, proveedorId)).limit(1).for('update');
        if (p?.modo !== 'libre') return;
        const pagos = await sp.select({
          id: proveedorPagos.id, importe: proveedorPagos.importe, aplicado: proveedorPagos.aplicado, destino: proveedorPagos.destino,
        }).from(proveedorPagos).where(and(
          eq(proveedorPagos.proveedorId, proveedorId),
          eq(proveedorPagos.estado, 'activo'),
          eq(proveedorPagos.esFlete, false),
          sql`${proveedorPagos.importe} - ${proveedorPagos.aplicado} > ${EPS}`,
        )).orderBy(proveedorPagos.fecha, proveedorPagos.id);
        if (!pagos.length) return;
        /* Los ajustes al debe también son deuda (0249, 27/11/2026: la del sistema anterior de 3 ARROYOS
         * se cargó así y sus pagos iban a la factura nueva). Por fecha, como el resto; van con mercadería. */
        const docs: Array<{ tipo: string; docId: number; fecha: Date; saldo: number }> = [
          ...await this.documentosPendientes(proveedorId, undefined, sp),
          ...await this.ajustesPorPagar(proveedorId, sp),
        ].sort((a, b) => new Date(a.fecha).getTime() - new Date(b.fecha).getTime());
        for (const pago of pagos) {
          let libre = money(pago.importe - pago.aplicado);
          for (const d of docs) {
            if (libre <= EPS) break;
            if (d.saldo <= EPS || (d.tipo === 'gasto') !== (pago.destino === 'gastos')) continue;
            const importe = money(Math.min(libre, d.saldo));
            if (d.tipo === 'ajuste') {
              await sp.insert(proveedorImputaciones).values({ pagoId: pago.id, ajusteId: d.docId, importe });
              await this.recalcularPago(sp, pago.id);
            } else {
              await this.aplicar(sp, pago.id, [d.tipo === 'gasto' ? { gastoId: d.docId, importe } : { comprobanteId: d.docId, importe }], undefined, true);
            }
            d.saldo = money(d.saldo - importe);
            libre = money(libre - importe);
          }
        }
      });
    } catch (e) {
      this.log.warn(`Cuenta libre del proveedor ${proveedorId}: quedó sin aplicar (${(e as Error).message})`);
    }
  }

  /** Lo que los pagos vivos ya cubrieron de cada ajuste: `{ ajusteId => importe }`. */
  async cubiertoDeAjustes(ids: number[], ex: any = this.db) {
    const porId = new Map<number, number>();
    if (!ids.length) return porId;
    const filas = await ex.select({
      ajusteId: proveedorImputaciones.ajusteId,
      total: sql<number>`coalesce(sum(${proveedorImputaciones.importe}), 0)`,
    }).from(proveedorImputaciones)
      .innerJoin(proveedorPagos, eq(proveedorPagos.id, proveedorImputaciones.pagoId))
      .where(and(inArray(proveedorImputaciones.ajusteId, ids), eq(proveedorPagos.estado, 'activo')))
      .groupBy(proveedorImputaciones.ajusteId);
    for (const f of filas) porId.set(f.ajusteId!, money(Number(f.total) || 0));
    return porId;
  }

  /** Los ajustes al debe del proveedor con lo que todavía deben (para la cuenta libre). */
  private async ajustesPorPagar(proveedorId: number, ex: any) {
    const ajs = await ex.select().from(proveedorAjustes)
      .where(and(eq(proveedorAjustes.proveedorId, proveedorId), sql`${proveedorAjustes.importe} > ${EPS}`));
    const cubierto = await this.cubiertoDeAjustes(ajs.map((a: any) => a.id), ex);
    return ajs.map((a: any) => ({
      tipo: 'ajuste', docId: a.id, fecha: a.fecha, saldo: money(a.importe - (cubierto.get(a.id) ?? 0)),
    }));
  }

  /** Antes de borrar un ajuste: sus pagos vuelven a quedar libres (con el pago recalculado). */
  async soltarAjuste(tx: any, ajusteId: number) {
    const imps = await tx.select().from(proveedorImputaciones).where(eq(proveedorImputaciones.ajusteId, ajusteId));
    for (const imp of imps) {
      await tx.select({ id: proveedorPagos.id }).from(proveedorPagos).where(eq(proveedorPagos.id, imp.pagoId)).limit(1).for('update');
      await this.borrarImputacion(tx, imp);
    }
  }

  /**
   * Las aplicaciones de un pago que se va a anular porque su plata nunca llegó
   * (la transferencia de un cliente murió con su venta): se sacan todas, con
   * los mismos candados y recálculos que `desimputar`.
   */
  async quitarAplicaciones(tx: any, pagoId: number) {
    await tx.select({ id: proveedorPagos.id }).from(proveedorPagos)
      .where(eq(proveedorPagos.id, pagoId)).limit(1).for('update');
    const imps = await tx.select().from(proveedorImputaciones).where(eq(proveedorImputaciones.pagoId, pagoId));
    for (const imp of imps) await this.borrarImputacion(tx, imp);
  }

  /**
   * DESCONTAR FLETES: imputar pagos de flete YA HECHOS contra los documentos
   * que se están pagando. No mueve plata nueva — esa salió del cajón el día que
   * la cajera le pagó al fletero.
   *
   * Se valida que cada uno sea de verdad un flete y del mismo proveedor: sin
   * eso, este camino sería una puerta lateral para imputar cualquier pago ajeno
   * salteándose el candado del modo de cuenta.
   */
  private async aplicarFletes(
    tx: any, fletes: DescuentoFleteDto[], proveedorId: number | null,
    usuarioId?: number, cruzaSucursales = false,
  ) {
    for (const f of fletes) {
      const [fp] = await tx.select().from(proveedorPagos)
        .where(eq(proveedorPagos.id, Number(f.pagoId))).limit(1);
      if (!fp) throw new BadRequestException('El flete que se quiere descontar no existe.');
      if (!fp.esFlete) {
        throw new BadRequestException(
          'Ese pago no está marcado como flete: los pagos comunes se aplican desde el documento, no descontándolos de otro pago.',
        );
      }
      if (!proveedorId || fp.proveedorId !== proveedorId) {
        throw new BadRequestException('Ese flete es de otro proveedor: no se puede descontar acá.');
      }
      await this.aplicar(
        tx, fp.id,
        [{ gastoId: f.gastoId, comprobanteId: f.comprobanteId, importe: money(f.importe) }],
        usuarioId, cruzaSucursales,
      );
    }
  }

  /**
   * LA NOTA DE CRÉDITO SUELTA SE APLICA A UNA FACTURA (16/12/2026, pedido del
   * dueño: «que se muestren las NC que tengo, así le aplico y me descuenta»).
   * ----------------------------------------------------------------------
   * La NC que se cargó sin decir qué factura ajusta baja el saldo del proveedor,
   * pero ninguna factura: al pagarlas una por una se pagaba de más. Aplicarla es
   * lo mismo que haberla cargado contra esa factura —queda su `refComprobanteId`—,
   * con las reglas del alta (`comprobantes.module`): mismo proveedor, una factura
   * confirmada, la misma letra. Y entera: una NC ajusta UNA factura, así que no
   * puede ser mayor que lo que esa factura todavía debe (si no, quedaría pagada
   * de más). Va con las dos filas tomadas, dentro de la transacción del pago.
   * Anular el pago no la desaplica: la nota sigue ajustando esa factura.
   */
  private async aplicarNotas(tx: any, notas: NotaAplicadaDto[], proveedorId: number | null) {
    for (const n of notas) {
      const [nc] = await tx.select().from(comprobantes)
        .where(eq(comprobantes.id, Number(n.notaId))).limit(1).for('update');
      if (!nc || nc.tipo !== 'nota_credito' || nc.estado !== 'confirmado') {
        throw new BadRequestException('Esa nota de crédito no existe o no está confirmada.');
      }
      if (!proveedorId || nc.proveedorId !== proveedorId) {
        throw new BadRequestException(`${etiquetaDoc(nc)} es de otro proveedor: no se puede aplicar acá.`);
      }
      if (nc.refComprobanteId) {
        throw new BadRequestException(`${etiquetaDoc(nc)} ya ajusta otra factura: refrescá la pantalla.`);
      }
      const [f] = await tx.select().from(comprobantes)
        .where(eq(comprobantes.id, Number(n.comprobanteId))).limit(1).for('update');
      if (!f || f.proveedorId !== nc.proveedorId || f.tipo !== 'factura' || f.estado !== 'confirmado') {
        throw new BadRequestException(`${etiquetaDoc(nc)} solo se aplica a una factura confirmada del mismo proveedor.`);
      }
      if (f.letra !== nc.letra) {
        throw new BadRequestException(`${etiquetaDoc(nc)} es letra ${nc.letra} y ${etiquetaDoc(f)} es ${f.letra}: una nota ajusta una factura de su misma letra.`);
      }
      const debe = money(f.total + (await this.ajusteDe(tx, f.id)) - f.pagado);
      if (nc.total - debe > EPS) {
        throw new BadRequestException(
          `${etiquetaDoc(nc)} es de $${money(nc.total).toFixed(2)} y ${etiquetaDoc(f)} debe $${debe.toFixed(2)}: una nota se aplica entera a una sola factura.`,
        );
      }
      await tx.update(comprobantes).set({ refComprobanteId: f.id }).where(eq(comprobantes.id, nc.id));
      await this.sincronizarCompromisos(tx, f.id, null);
    }
  }

  /**
   * SOLO FLETES O NOTAS, sin pago nuevo: pasa cuando lo descontado alcanza para
   * cubrir el documento entero (la factura es de $20.000 y el flete fue de
   * $20.000). No hay plata que transferir, pero la factura tiene que quedar
   * saldada — y todo en una transacción, como cuando hay pago.
   */
  async descontarFletes(
    proveedorId: number, fletes: DescuentoFleteDto[] = [], notas: NotaAplicadaDto[] = [], usuarioId?: number, cruzaSucursales = false,
  ) {
    if (!fletes.length && !notas.length) throw new BadRequestException('No indicaste ningún flete ni nota de crédito a descontar.');
    await this.db.transaction(async (tx) => {
      await this.aplicarNotas(tx, notas, proveedorId);
      await this.aplicarFletes(tx, fletes, proveedorId, usuarioId, cruzaSucursales);
    });
    return { ok: true, descontados: fletes.length + notas.length };
  }

  /** Las notas de crédito del proveedor que no ajustan ninguna factura: las que el pago puede aplicar. */
  async notasSueltas(proveedorId: number) {
    const rows = await this.db.select().from(comprobantes).where(and(
      eq(comprobantes.proveedorId, proveedorId),
      eq(comprobantes.tipo, 'nota_credito'),
      eq(comprobantes.estado, 'confirmado'),
      isNull(comprobantes.refComprobanteId),
    )).orderBy(comprobantes.fecha, comprobantes.id);
    return rows.map((c) => ({ id: c.id, etiqueta: etiquetaDoc(c), letra: c.letra, fecha: c.fecha, total: money(c.total) }));
  }

  /**
   * Aplica un pago a uno o varios documentos. Cada imputación se valida contra
   * el saldo VIVO del pago y del documento (recalculados después de cada una),
   * así aplicar tres cosas de una no puede pasarse del total por redondeo.
   *
   * DOS PEDIDOS SIMULTÁNEOS: hacen falta los `FOR UPDATE` de abajo.
   * ------------------------------------------------------------------------
   * Antes esta guarda se podía pasar dos veces y el comentario afirmaba lo
   * contrario, que es peor que no decir nada: nadie lo revisa. Con el nivel de
   * aislamiento de Postgres por defecto (READ COMMITTED) un `select` pelado
   * **no espera** a la transacción de al lado — lee la última versión
   * confirmada. Dos `imputar` simultáneos del mismo pago leían los dos
   * `aplicado = 0`, los dos pasaban la validación, y las dos imputaciones
   * entraban: la tabla de imputaciones y los totales quedaban en desacuerdo,
   * que es exactamente el invariante que este módulo declara como su corazón.
   * Un doble click en una conexión lenta alcanza.
   *
   * `.for('update')` bloquea la fila hasta el fin de la transacción, así el
   * segundo pedido espera y recién entonces lee el saldo ya actualizado.
   *
   * ORDEN DE BLOQUEO: primero el pago, después el documento. Siempre igual, en
   * las tres funciones que bloquean (`aplicar`, `desimputar`, `anular`): dos
   * caminos que tomen los mismos dos candados en orden distinto se abrazan.
   */
  private async aplicar(
    tx: any, pagoId: number, items: ImputacionDto[], usuarioId?: number, cruzaSucursales = false,
    enAltaComprobante = false, cuotasTomadas: number[] = [], desdePagoExistente = false,
  ) {
    for (const item of items) {
      const importe = money(item.importe);
      if (importe <= 0) throw new BadRequestException('El importe a aplicar tiene que ser mayor a 0.');
      if (!item.gastoId && !item.comprobanteId) throw new BadRequestException('Indicá a qué documento se aplica.');
      if (item.gastoId && item.comprobanteId) throw new BadRequestException('Una imputación va a un solo documento.');

      // Candado 1 de 2 (ver el comentario del método). Sin esto el saldo que se
      // valida abajo puede ser el de hace un instante.
      const [pago] = await tx.select().from(proveedorPagos)
        .where(eq(proveedorPagos.id, pagoId)).limit(1).for('update');
      if (!pago) throw new NotFoundException('Pago inexistente.');
      if (pago.estado !== 'activo') throw new BadRequestException('El pago está anulado.');
      const saldoPago = money(pago.importe - pago.aplicado);
      if (importe - saldoPago > EPS) {
        throw new BadRequestException(`El pago solo tiene ${saldoPago.toFixed(2)} sin aplicar.`);
      }

      /*
       * Cada pago se aplica SOLO a documentos de su mundo (decisión del
       * usuario): mercadería → comprobantes de compra, gastos → gastos. Si la
       * cajera eligió mal el tipo, el camino es corregir el destino del pago
       * (mientras no tenga nada aplicado), no cruzar la aplicación.
       */
      if (item.gastoId && pago.destino !== 'gastos') {
        throw new BadRequestException(
          'Ese pago se registró para MERCADERÍA: solo se aplica a facturas de compra. Si el tipo está mal, corregí el destino del pago.',
        );
      }
      if (item.comprobanteId && pago.destino !== 'mercaderia') {
        throw new BadRequestException(
          'Ese pago se registró para GASTOS: solo se aplica a gastos. Si el tipo está mal, corregí el destino del pago.',
        );
      }

      let docProveedorId: number | null;
      let docSucursalId: number | null;
      let saldoDoc: number;
      let etiqueta: string;

      /* Candado 2 de 2: el documento. El candado del pago solo evita que se
       * pase el MISMO pago dos veces; sin este, dos pagos distintos aplicados a
       * la vez a la misma factura leen los dos el mismo `pagado` y la
       * sobre-pagan entre ambos. */
      if (item.gastoId) {
        const [g] = await tx.select().from(gastos)
          .where(eq(gastos.id, item.gastoId)).limit(1).for('update');
        if (!g) throw new BadRequestException('Gasto inexistente.');
        if (g.estado === 'anulado') throw new BadRequestException('Ese gasto está anulado.');
        if (g.tipoDoc === 'nota_credito' || g.total < 0) {
          throw new BadRequestException('Una nota de crédito no se paga: descuenta deuda.');
        }
        docProveedorId = g.proveedorId;
        docSucursalId = g.sucursalId;
        saldoDoc = money(g.total - g.pagado);
        etiqueta = `gasto #${g.id}`;
      } else {
        const [c] = await tx.select().from(comprobantes)
          .where(eq(comprobantes.id, item.comprobanteId!)).limit(1).for('update');
        if (!c) throw new BadRequestException('Comprobante inexistente.');
        if (c.estado !== 'confirmado') throw new BadRequestException('Ese comprobante no está confirmado.');
        if (c.tipo === 'nota_credito') throw new BadRequestException('Una nota de crédito no se paga: descuenta deuda.');
        /*
         * Solo la factura y la ND generan deuda. Antes solo se rechazaba la NC,
         * así que una orden de compra o un remito se podían imputar por API
         * directa y salían etiquetados como "Factura" — la pantalla no los
         * ofrece (`documentosPendientes` filtra por tipo), pero lo que se acepta
         * no puede depender de lo que se ofrece.
         */
        // LISTA DE TIPOS · lo que se ACEPTA imputar (lo que se ofrece está en
        // `documentosPendientes`; las dos tienen que decir lo mismo).
        if (c.tipo !== 'factura' && c.tipo !== 'liquidacion' && c.tipo !== 'nota_debito') {
          throw new BadRequestException(
            `Un documento de tipo ${ABREV_TIPO[c.tipo] ?? c.tipo} no genera deuda: solo se pagan facturas, liquidaciones y notas de débito.`,
          );
        }
        docProveedorId = c.proveedorId;
        docSucursalId = c.sucursalId;
        etiqueta = etiquetaDoc(c);
        /*
         * ESTA es la guarda que de verdad impide pagar de más, y hasta ahora
         * ignoraba las notas: con `total - pagado` se le podían aplicar los
         * $200.000 enteros a una factura que una NC ya había bajado a $150.000.
         * Arreglar solo la bandeja no alcanzaba — la bandeja es lo que se ofrece,
         * esto es lo que se acepta.
         */
        const ajuste = await this.ajusteDe(tx, c.id);
        saldoDoc = money(c.total + ajuste - c.pagado + (await this.quitarRedondeo(tx, c.id)));
        /*
         * Una ND que ajusta una factura no se paga por su cuenta: su importe ya
         * está sumado en el saldo de esa factura. Pagarla aparte sería pagar dos
         * veces el mismo ajuste.
         */
        if (c.tipo === 'nota_debito' && c.refComprobanteId) {
          throw new BadRequestException(
            `${etiqueta} ajusta a otra factura: se paga dentro del saldo de esa factura, no por separado.`,
          );
        }

        /*
         * EL MODO DE CUENTA DEL PROVEEDOR (0068). En modo 'facturas' —el
         * default, y la regla de la app vieja de proveedores— la factura se
         * paga COMPLETA: aplicar montos sueltos deja saldos de centavos que
         * nadie reconcilia. La excepción son las CUOTAS pactadas: un importe
         * que coincide con un compromiso pendiente de esta factura es
         * exactamente el pago acordado. En modo 'libre' se aplica lo que sea
         * (proveedores a los que se les va pagando a cuenta).
         */
        /*
         * LAS DOS EXCEPCIONES AL CANDADO (0069).
         *
         * 1) EL FLETE. La cajera le pagó $20.000 al fletero del cajón y el
         *    proveedor lo reconoce descontándolo de su factura de $100.000.
         *    Ese pago NO puede ser el saldo completo ni una cuota pactada: es
         *    un adelanto por cuenta del proveedor, y su naturaleza está
         *    declarada en el pago. Rechazarlo no evitaba nada —la plata ya
         *    salió del cajón igual— y forzaba lo peor de los dos mundos: el
         *    flete quedaba sin aplicar y la factura figuraba debiendo $100.000
         *    cuando en los hechos se le iban a pagar $80.000.
         *
         * 2) EL ALTA DE LA FACTURA. Ahí el total ya se valida por otra vía y
         *    más fuerte: contado + pagos tomados + cuotas tienen que sumar el
         *    total EXACTO del comprobante (ver `comprobantes.module`), así que
         *    no puede quedar el saldo suelto que este candado previene. Pedir
         *    además que cada pago tomado sea el saldo entero convertía en
         *    imposible lo más común del mostrador: "le adelanté algo al
         *    repartidor y el resto queda en cuenta corriente".
         *
         * Fuera de estos dos casos el modo 'facturas' sigue mandando: pagar
         * sueltos contra una factura abierta se sigue rechazando.
         */
        /*
         * 3) EL PAGO A CUENTA QUE YA EXISTE (27/9/2026). La cajera le dio $400
         *    al proveedor, o un cliente le transfirió a su cuenta disponible, y
         *    después llega la factura de $1.000. En modo "por facturas" ese
         *    pago no se podía aplicar NUNCA (no es el saldo ni una cuota) y
         *    quedaba "sin aplicar" para siempre con la factura figurando
         *    impaga. Se acepta cuando se aplica ENTERO lo que le queda al pago:
         *    no deja centavos sueltos en el pago, y la factura sigue debiendo
         *    lo que falta. Solo desde "Aplicar" (`imputar`): un pago NUEVO por
         *    un monto suelto sigue rebotando como siempre.
         */
        const consumePagoEntero = desdePagoExistente && Math.abs(importe - saldoPago) <= EPS;
        /*
         * 4) LA PARTE DE COFFIT (4/12/2026). Coffit paga lo suyo de la factura y
         *    Sabor y Aroma el resto: el pago de Coffit no es el saldo, pero es
         *    EXACTAMENTE su porción del papel (como el flete, declarada), y el
         *    resto lo cubre otro pago que sí pasa por este candado.
         */
        const parteDeCoffit = pago.medio === 'pago_coffit'
          && Math.abs(importe - (await this.parteCoffitPendiente(tx, [c.id])).get(c.id)!) <= EPS;
        /* 5) EL PAGO REDONDEADO (26/12/2026): si le faltan menos de $10, la factura queda paga. */
        const redondeado = restoRedondeo(saldoDoc, importe) > 0;
        const exentoDelModo = pago.esFlete || enAltaComprobante || consumePagoEntero || parteDeCoffit || redondeado;
        if (!exentoDelModo && pago.proveedorId && Math.abs(importe - saldoDoc) > EPS) {
          const [provModo] = await tx.select({ modoCuenta: proveedores.modoCuenta })
            .from(proveedores).where(eq(proveedores.id, pago.proveedorId)).limit(1);
          if (provModo?.modoCuenta === 'facturas') {
            /*
             * LA CUOTA QUE SE ESTÁ PAGANDO CUENTA (27/9/2026). El botón Pagar
             * del compromiso la TOMA antes de pagar (`pagado = true`, para que
             * dos clics no la paguen dos veces), así que buscando solo las
             * `pagado = false` la propia cuota no aparecía: en una factura de
             * $1.000 en 3 cuotas la 2 y la 3 rebotaban. `cuotasTomadas` las
             * nombra el servidor (Compromisos, el cobro del echeq), nunca el cliente.
             */
            const cuotas = await tx.select({ importe: proveedorCompromisos.importe })
              .from(proveedorCompromisos)
              .where(and(
                eq(proveedorCompromisos.comprobanteId, c.id),
                cuotasTomadas.length
                  ? or(eq(proveedorCompromisos.pagado, false), inArray(proveedorCompromisos.id, cuotasTomadas))
                  : eq(proveedorCompromisos.pagado, false),
              ));
            const esCuota = cuotas.some((q: any) => Math.abs(money(q.importe) - importe) <= EPS);
            if (!esCuota) {
              throw new BadRequestException(
                `${etiqueta} se paga por su saldo completo (${saldoDoc.toFixed(2)}), por una cuota pactada `
                + 'o aplicándole ENTERO un pago a cuenta que ya exista: el proveedor está en modo "por facturas". '
                + 'Para entregarle un monto suelto, registralo a cuenta (sin tildar la factura) y aplicalo después.',
              );
            }
          }
        }
      }

      // El pago de Coca-Cola no puede pagar la factura de otro proveedor.
      if ((pago.proveedorId ?? null) !== (docProveedorId ?? null)) {
        throw new BadRequestException(`Ese pago es de otro proveedor: no se puede aplicar a ${etiqueta}.`);
      }

      /*
       * NI LA DE OTRA SUCURSAL. Esta regla existía solo en el frontend, que
       * filtra la lista de pagos por la sucursal del documento — y lo que se
       * ofrece no puede ser lo único que decide qué se acepta.
       *
       * Sirve para tapar un faltante: se saca plata del cajón de Fontana, se
       * busca un gasto legítimo de Centro por el mismo importe y se lo imputa
       * ahí. El pago desaparece de la bandeja de "sin aplicar" —que es JUSTO el
       * contador que mira el dueño— y el egreso queda explicado por un
       * comprobante de otro mostrador. Nadie lo vuelve a mirar.
       *
       * `null` de cualquiera de los dos lados no restringe: es "sin sucursal"
       * (el gasto de toda la empresa, o un pago por transferencia que no salió
       * de ninguna caja). Y el jefe cruza, porque corregir lo que se cargó en
       * el mostrador equivocado es exactamente su trabajo.
       */
      if (
        !cruzaSucursales
        && pago.sucursalId != null && docSucursalId != null
        && pago.sucursalId !== docSucursalId
      ) {
        throw new BadRequestException(
          `Ese pago se registró en otra sucursal: no se puede aplicar a ${etiqueta}, que es de otra. `
          + 'Si está mal cargado, lo corrige un administrador.',
        );
      }
      if (saldoDoc <= EPS) throw new BadRequestException(`${etiqueta} ya está saldado.`);
      if (importe - saldoDoc > EPS) {
        throw new BadRequestException(`A ${etiqueta} le faltan ${saldoDoc.toFixed(2)}: no se le puede aplicar más.`);
      }

      await tx.insert(proveedorImputaciones).values({
        pagoId,
        gastoId: item.gastoId ?? null,
        comprobanteId: item.comprobanteId ?? null,
        importe,
        usuarioId: usuarioId ?? null,
      });

      await this.recalcularPago(tx, pagoId);
      if (item.gastoId) await this.recalcularGasto(tx, item.gastoId);
      else {
        await this.recalcularComprobante(tx, item.comprobanteId!);
        // El puente (0068): si esta aplicación saldó la factura, sus
        // compromisos se cierran acá mismo, firmados por este pago.
        await this.sincronizarCompromisos(tx, item.comprobanteId!, pagoId, cuotasTomadas);
      }
    }
  }

  /**
   * Aplicar un pago que YA existe dentro de una transacción ajena (0246: la
   * transferencia directa de un cliente, que se crea y se aplica en el mismo
   * acto). Misma regla que «Aplicar» (`imputar`): en «por facturas», cada
   * documento por su saldo entero o el último llevándose TODO lo que le queda.
   */
  async aplicarExistente(tx: any, pagoId: number, items: ImputacionDto[], usuarioId: number | null, cruzaSucursales: boolean) {
    await this.aplicar(tx, pagoId, items, usuarioId ?? undefined, cruzaSucursales, false, undefined, true);
  }

  /**
   * `enAltaComprobante` lo pone SOLO `comprobantes.module` cuando la factura se
   * está creando: ahí el total ya se valida completo por otra vía y el candado
   * del modo "por facturas" no corresponde. No viaja por el DTO a propósito —
   * un cliente no puede declararse a sí mismo exento.
   */
  async imputar(pagoId: number, dto: ImputarDto, cruzaSucursales = false, enAltaComprobante = false) {
    if (!dto?.imputaciones?.length) throw new BadRequestException('No indicaste ninguna imputación.');
    const [p] = await this.db.select().from(proveedorPagos).where(eq(proveedorPagos.id, pagoId)).limit(1);
    if (!p) throw new NotFoundException('Pago inexistente.');
    // Un pago sin proveedor nació pegado a su documento y no tiene cuenta a la
    // cual pertenecer: no se puede reasignar a otra cosa después.
    if (!p.proveedorId) {
      throw new BadRequestException('Ese pago se registró sin proveedor: solo vale para el documento con el que nació.');
    }
    await this.db.transaction(
      async (tx) => this.aplicar(
        tx, pagoId, dto.imputaciones, dto.usuarioId, cruzaSucursales, enAltaComprobante, undefined, true,
      ),
    );
    return this.get(pagoId);
  }

  /**
   * Desaplicar: el pago deja de estar imputado a ese documento y vuelve a la
   * bandeja de "sin aplicar". NO mueve plata, y por eso se permite aunque el
   * turno de caja esté cerrado.
   *
   * Excepción: un pago SIN proveedor no tiene existencia propia — nació pegado
   * a ese documento y sin él no puede aplicarse a nada. Desaplicarlo equivale
   * a anularlo, así que se anula entero (y ahí sí manda la regla de la caja).
   */
  async desimputar(imputacionId: number, opts?: OpcionesCashflow) {
    const pagoId = await this.db.transaction(async (tx) => {
      const [imp] = await tx.select().from(proveedorImputaciones)
        .where(eq(proveedorImputaciones.id, imputacionId)).limit(1);
      if (!imp) throw new NotFoundException('Imputación inexistente.');
      // Mismo candado que en `aplicar`: dos desaplicaciones simultáneas del
      // mismo pago recalculaban las dos sobre el estado viejo y una de las dos
      // sobrevivía en `aplicado`.
      const [pago] = await tx.select().from(proveedorPagos)
        .where(eq(proveedorPagos.id, imp.pagoId)).limit(1).for('update');

      if (pago && !pago.proveedorId) {
        /* Desaplicar el pago de un gasto suelto lo ANULA: si el gasto se cargó
         * desde el Cash Flow, eso se hace desde ahí (el egreso va junto). */
        await exigirFueraDeCashflow(tx, { pagoId: pago.id }, 'El pago de este gasto', opts);
        if (pago.cajaMovimientoId) {
          // Con candado, igual que al crear: el cierre no puede colarse entre el
          // chequeo de "sigue abierta" y el borrado del movimiento.
          const [sesion] = await tx.select().from(cajaSesiones)
            .where(eq(cajaSesiones.id, pago.cajaSesionId!)).limit(1).for('update');
          if (sesion && sesion.estado !== 'abierta') {
            throw new BadRequestException(
              'Ese pago salió de un turno de caja ya cerrado: quitarlo rompería el arqueo. Registrá el reintegro como ingreso de caja del turno actual.',
            );
          }
          await tx.delete(cajaMovimientos).where(eq(cajaMovimientos.id, pago.cajaMovimientoId));
        }
        await tx.update(proveedorPagos).set({ estado: 'anulado', cajaMovimientoId: null })
          .where(eq(proveedorPagos.id, pago.id));
      }

      /*
       * CANDADO 2 DE 2: el documento. Faltaba, y el comentario de `aplicar`
       * afirmaba que las tres funciones bloqueaban las dos filas — peor que no
       * decir nada, porque nadie lo revisa.
       *
       * Sin este candado, un `desimputar` y un `imputar` simultáneos sobre la
       * MISMA factura recalculan los dos su `pagado` desde el estado viejo y el
       * último pisa al otro: la factura queda con menos pagado del que recibió,
       * vuelve a la bandeja de pendientes y se paga dos veces.
       *
       * Mismo orden que en `aplicar` (pago → documento) para no abrazarse.
       */
      await this.borrarImputacion(tx, imp);
      return imp.pagoId;
    });
    return this.get(pagoId);
  }

  /** Borra UNA imputación (con el pago ya tomado): candado del documento, y los tres recálculos. */
  private async borrarImputacion(tx: any, imp: { id: number; pagoId: number; gastoId: number | null; comprobanteId: number | null }) {
    if (imp.gastoId) {
      await tx.select({ id: gastos.id }).from(gastos)
        .where(eq(gastos.id, imp.gastoId)).limit(1).for('update');
    }
    if (imp.comprobanteId) {
      await tx.select({ id: comprobantes.id }).from(comprobantes)
        .where(eq(comprobantes.id, imp.comprobanteId)).limit(1).for('update');
    }
    await tx.delete(proveedorImputaciones).where(eq(proveedorImputaciones.id, imp.id));
    await this.recalcularPago(tx, imp.pagoId);
    if (imp.gastoId) await this.recalcularGasto(tx, imp.gastoId);
    if (imp.comprobanteId) {
      await this.recalcularComprobante(tx, imp.comprobanteId);
      // El puente (0068): la factura recupera saldo → sus compromisos
      // cerrados por ESTE pago se reabren (y el echeq vuelve a emitido).
      await this.sincronizarCompromisos(tx, imp.comprobanteId, null);
    }
  }

  /**
   * Corregir el destino: la cajera eligió "mercadería" y era el plomero (o al
   * revés). Solo mientras el pago no tenga NADA aplicado — con imputaciones,
   * el destino ya se materializó en documentos y moverlo mentiría.
   */
  async cambiarDestino(id: number, destino: 'mercaderia' | 'gastos') {
    // El destino ya viene validado por el DTO del controlador.
    await this.db.transaction(async (tx) => {
      /* Con candado y adentro de la transacción, como las otras tres: leído
       * afuera, una imputación que entraba en el medio dejaba el pago movido de
       * bandeja DESPUÉS de haberse materializado en un documento del otro mundo. */
      const [p] = await tx.select().from(proveedorPagos)
        .where(eq(proveedorPagos.id, id)).limit(1).for('update');
      if (!p) throw new NotFoundException('Pago inexistente.');
      if (p.estado !== 'activo') throw new BadRequestException('El pago está anulado.');
      if (p.aplicado > EPS) {
        throw new BadRequestException('El pago ya tiene documentos aplicados: quitá las aplicaciones antes de moverlo de bandeja.');
      }
      await tx.update(proveedorPagos).set({ destino }).where(eq(proveedorPagos.id, id));
    });
    return this.get(id);
  }

  /**
   * Completar el PAPEL del pago: el número de remito y el concepto. No toca
   * plata —ni importe, ni medio, ni fecha, ni imputaciones—, así que se permite
   * con el pago ya aplicado y con el turno de caja cerrado. El caso: la cajera
   * pagó el flete con el camión en la puerta y el remito lo tiene el
   * administrativo al otro día.
   *
   * Un pago ANULADO no se toca: su historia quedó cerrada.
   */
  async actualizarPapel(id: number, dto: { referencia?: string; concepto?: string }) {
    const [p] = await this.db.select().from(proveedorPagos).where(eq(proveedorPagos.id, id)).limit(1);
    if (!p) throw new NotFoundException('Pago inexistente.');
    if (p.estado !== 'activo') throw new BadRequestException('El pago está anulado: no se le cambian los datos.');
    const set: any = {};
    // "Ausente conserva": mandar solo el campo que se está corrigiendo no puede
    // borrar el otro (el contrato que ya rige en `proveedores.update`).
    if (dto.referencia !== undefined) set.referencia = String(dto.referencia).trim();
    if (dto.concepto !== undefined) set.concepto = String(dto.concepto).trim();
    if (!Object.keys(set).length) return this.get(id);
    await this.db.update(proveedorPagos).set(set).where(eq(proveedorPagos.id, id));
    return this.get(id);
  }

  /* ==================================================================== *
   * Modificar un pago (19/11/2026) — ver `editar-pago.ts`
   * ==================================================================== */

  /** Lo que decide qué se puede cambiar del pago (`bloqueosEdicion`). */
  private async infoEdicion(ex: any, p: any): Promise<InfoEdicion> {
    const [r] = (await ex.execute(sql`select
        exists (select 1 from cuenta_disponible_pagos c where c.proveedor_pago_id = ${p.id} and c.anulado_en is null) as "cuentaDisponible",
        exists (select 1 from cashflow_movimientos m where m.pago_id = ${p.id} and m.anulado_en is null) as "desdeCashflow",
        exists (select 1 from proveedor_echeqs e where e.pago_id = ${p.id} and not e.del_pago) as "conEcheq",
        exists (select 1 from proveedor_compromisos k where k.pago_id = ${p.id} and k.origen = 'manual') as "cierraCompromisoManual",
        (select s.estado = 'abierta' from caja_sesiones s where s.id = ${p.cajaSesionId ?? -1}) as "turnoAbierto"`)).rows;
    return {
      estado: p.estado, medio: p.medio, cajaMovimientoId: p.cajaMovimientoId ?? null,
      cuentaDisponible: !!r?.cuentaDisponible, deCliente: p.ventaPagoId != null, desdeCashflow: !!r?.desdeCashflow, conEcheq: !!r?.conEcheq,
      cierraCompromisoManual: !!r?.cierraCompromisoManual, turnoAbierto: r?.turnoAbierto == null ? null : !!r.turnoAbierto,
    };
  }

  /** Las partes del pago tal cual están guardadas (con la cuenta como id, para volver a elegirla). */
  private async formasCrudas(ex: any, pagoId: number) {
    return ex.select({
      medio: pagoFormas.medio, importe: pagoFormas.importe, fecha: pagoFormas.fecha,
      cuentaPropiaId: pagoFormas.cuentaPropiaId, cuentaAMano: pagoFormas.cuentaAMano,
      cuenta: nombreCuentaSql('pago_formas'),
    }).from(pagoFormas)
      .leftJoin(cuentasPropias, eq(cuentasPropias.id, pagoFormas.cuentaPropiaId))
      .where(eq(pagoFormas.pagoId, pagoId)).orderBy(pagoFormas.id);
  }

  /** Para abrir «Modificar el pago»: el pago, sus partes y qué no se puede cambiar (y por qué). */
  async edicion(id: number) {
    const pago = await this.get(id);
    const [raw] = await this.db.select().from(proveedorPagos).where(eq(proveedorPagos.id, id)).limit(1);
    const [prov] = pago.proveedorId
      ? await this.db.select({ modoCuenta: proveedores.modoCuenta }).from(proveedores).where(eq(proveedores.id, pago.proveedorId)).limit(1)
      : [];
    return {
      pago: { ...pago, cuentaAMano: raw?.cuentaAMano ?? null },
      formas: await this.formasCrudas(this.db, id),
      bloqueos: bloqueosEdicion(await this.infoEdicion(this.db, raw)),
      modoCuenta: prov?.modoCuenta ?? null,
    };
  }

  async editar(id: number, dto: EditarPagoDto, usuarioId: number | null) {
    const importe = money(dto.importe);
    if (importe <= 0) throw new BadRequestException('El importe del pago tiene que ser mayor a 0.');
    const formasDto = dto.formas ?? [];
    if (formasDto.length === 1) throw new BadRequestException('Un pago mixto tiene al menos dos partes: si es de un solo medio, elegí «Un solo medio».');
    await exigirPagoCoffit(this.db, { medio: dto.medio, formas: formasDto, cambioPor: dto.cambioPor, fecha: dto.fecha });
    /* Las cuentas que el pago YA tenía (0256): un dato viejo de la cuenta del otro negocio no traba corregir el papel. */
    const [previo] = await this.db.select({ c: proveedorPagos.cuentaPropiaId }).from(proveedorPagos).where(eq(proveedorPagos.id, id)).limit(1);
    const tolerar = [previo?.c ?? null, ...(await this.db.select({ c: pagoFormas.cuentaPropiaId }).from(pagoFormas).where(eq(pagoFormas.pagoId, id))).map((x) => x.c)]
      .filter((x): x is number => x != null);
    const formas = await Promise.all(formasDto.map(async (f) => ({
      medio: f.medio as any,
      importe: money(f.importe),
      fecha: f.fecha ? new Date(`${f.fecha}T00:00:00`) : null,
      ...await cuentaDeTransferencia(this.db, f.medio, f, null, { tolerar }),
    })));
    if (formas.length) {
      const suma = money(formas.reduce((a, f) => a + f.importe, 0));
      if (Math.abs(suma - importe) > EPS) {
        throw new BadRequestException(`Las partes del pago suman ${suma.toFixed(2)} pero el pago dice ${importe.toFixed(2)}: tienen que coincidir.`);
      }
    }
    const medio = (formas[0]?.medio ?? dto.medio) as any;
    const cambioPor = formas.length ? null : ((dto.cambioPor ?? '').trim() || null);
    if (cambioPor && medio !== 'transferencia') throw new BadRequestException('El efectivo por transferencia es un pago de un solo medio, por transferencia.');
    const cuenta = formas.length
      ? { cuentaPropiaId: null, cuentaAMano: null }
      : await cuentaDeTransferencia(this.db, medio, dto, cambioPor, { tolerar, exigir: medio !== 'pago_coffit' });
    const importeEfectivo = formas.length
      ? money(formas.filter((f) => f.medio === 'efectivo').reduce((a, f) => a + f.importe, 0))
      : (medio === 'efectivo' || cambioPor ? importe : 0);

    await this.db.transaction(async (tx) => {
      const [p] = await tx.select().from(proveedorPagos).where(eq(proveedorPagos.id, id)).limit(1).for('update');
      if (!p) throw new NotFoundException('Pago inexistente.');
      if (p.estado !== 'activo') throw new BadRequestException('El pago está anulado: no se le cambian los datos.');
      const bloqueos = bloqueosEdicion(await this.infoEdicion(tx, p));
      const viejas = await this.formasCrudas(tx, id);

      /* ¿Cambió la plata? Se compara la forma COMPLETA (medio, partes, cuentas,
       * fechas de cada parte, cambio) y el importe: guardar sin tocar no es un cambio. */
      const diaDe = (f: Date | null | undefined) => (f ? diaAuditoria(f) : '');
      const clave = (x: { importe: number; medio: string; cambioPor: string | null; cuentaPropiaId: number | null; cuentaAMano: string | null; formas: any[] }) => JSON.stringify([
        money(x.importe), x.medio, x.cambioPor ?? null, x.cuentaPropiaId ?? null, x.cuentaAMano ?? null,
        x.formas.map((f) => [f.medio, money(f.importe), diaDe(f.fecha), f.cuentaPropiaId ?? null, f.cuentaAMano ?? null]),
      ]);
      const plataCambia = clave({ ...p, formas: viejas }) !== clave({ importe, medio, cambioPor, ...cuenta, formas });
      const fechaNueva = new Date(`${dto.fecha}T00:00:00`);
      const fechaCambia = diaDe(fechaNueva) !== diaDe(p.fecha);

      if (plataCambia && bloqueos.plata) throw new BadRequestException(`No se puede cambiar la plata de este pago. ${bloqueos.plata}`);
      if (fechaCambia && bloqueos.fecha) throw new BadRequestException(`No se puede cambiar la fecha de este pago. ${bloqueos.fecha}`);
      const usa = (m: string, x: { medio: string }, fs: Array<{ medio: string }>) => x.medio === m || fs.some((f) => f.medio === m);
      if (plataCambia && ['echeq', 'pago_coffit'].some((m) => usa(m, { medio }, formas) && !usa(m, p, viejas))) {
        throw new BadRequestException('Un pago no pasa a ser de echeq ni de Coffit modificándolo: anulalo y registralo de nuevo con ese medio.');
      }
      if (fechaCambia) {
        exigirFechaPago(dto.fecha);
        await exigirFueraDeConciliado(tx, p.proveedorId, p.fecha, 'mover un pago');
        await exigirFueraDeConciliado(tx, p.proveedorId, fechaNueva, 'mover un pago');
      }
      if (plataCambia) {
        if (formas.some((f, i) => f.fecha && diaDe(f.fecha) !== diaDe(viejas[i]?.fecha))) exigirFechaPago(undefined, formasDto);
        await exigirFueraDeConciliado(tx, p.proveedorId, p.fecha, 'cambiar el importe o el medio de un pago');
        if (!p.proveedorId && Math.abs(importe - p.importe) > EPS) {
          throw new BadRequestException('Este pago no tiene proveedor (es el de un gasto suelto): el importe se corrige desde el gasto.');
        }

        /* Lo que ya está aplicado a facturas. Si el pago baja de ahí: en cuenta
         * libre las aplicaciones las hizo el sistema y se rehacen (FIFO); en
         * «por facturas» las eligió una persona, así que se avisa. */
        if (importe < p.aplicado - EPS) {
          const [prov] = await tx.select({ modo: proveedores.modoCuenta }).from(proveedores).where(eq(proveedores.id, p.proveedorId!)).limit(1);
          if (prov?.modo !== 'libre') {
            throw new BadRequestException(
              `Este pago tiene ${pesosAuditoria(p.aplicado)} aplicados a facturas: no puede quedar en menos. `
              + 'Primero quitá esas aplicaciones (desde la factura, en «Pagos») o poné un importe de al menos ese monto.',
            );
          }
          await this.quitarAplicaciones(tx, id);
        }

        /* El egreso del cajón, si salió de un turno (abierto: si no, `bloqueos.plata` ya frenó). */
        let caja: { cajaMovimientoId: number | null; cajaSesionId: number | null } = { cajaMovimientoId: p.cajaMovimientoId, cajaSesionId: p.cajaSesionId };
        if (p.cajaMovimientoId) {
          const [sesion] = await tx.select().from(cajaSesiones).where(eq(cajaSesiones.id, p.cajaSesionId!)).limit(1).for('update');
          if (!sesion || sesion.estado !== 'abierta') throw new BadRequestException('Salió de un turno de caja ya cerrado: el arqueo se firmó con ese egreso.');
          if (importeEfectivo > EPS) {
            await tx.update(cajaMovimientos).set({ importe: importeEfectivo }).where(eq(cajaMovimientos.id, p.cajaMovimientoId));
          } else {
            await tx.delete(cajaMovimientos).where(eq(cajaMovimientos.id, p.cajaMovimientoId));
            caja = { cajaMovimientoId: null, cajaSesionId: null };
          }
        }
        await tx.update(proveedorPagos).set({ importe, medio, cambioPor, ...cuenta, ...caja }).where(eq(proveedorPagos.id, id));
        await tx.delete(pagoFormas).where(eq(pagoFormas.pagoId, id));
        if (formas.length) {
          await tx.insert(pagoFormas).values(formas.map((f) => ({
            pagoId: id, medio: f.medio, importe: f.importe, fecha: f.fecha ?? undefined, cuentaPropiaId: f.cuentaPropiaId, cuentaAMano: f.cuentaAMano,
          })));
        }
        await this.recalcularPago(tx, id);
      }

      const papel = {
        referencia: dto.referencia !== undefined ? String(dto.referencia).trim() : p.referencia,
        concepto: dto.concepto !== undefined ? String(dto.concepto).trim() : p.concepto,
        observaciones: dto.observaciones !== undefined ? String(dto.observaciones).trim() : p.observaciones,
      };
      await tx.update(proveedorPagos).set({ ...papel, ...(fechaCambia ? { fecha: fechaNueva } : {}) }).where(eq(proveedorPagos.id, id));
      // El echeq que el pago registró sigue a su importe y a su fecha (0268).
      if (p.proveedorId && (plataCambia || fechaCambia)) {
        await this.sincronizarEcheqsDelPago(tx, id, p.proveedorId, partesEcheq({ medio, importe, fecha: fechaCambia ? fechaNueva : p.fecha }, formas));
      }

      /* La auditoría: una fila por campo que cambió, en esta misma transacción. */
      const nombreCuenta = async (cuentaPropiaId: number | null, aMano: string | null) => {
        if (aMano) return `${aMano} (a mano)`;
        if (!cuentaPropiaId) return null;
        const [c] = await tx.select({ nombre: cuentasPropias.nombre }).from(cuentasPropias).where(eq(cuentasPropias.id, cuentaPropiaId)).limit(1);
        return c?.nombre ?? null;
      };
      const formaAntes = textoForma({ medio: p.medio, cambioPor: p.cambioPor, cuenta: await nombreCuenta(p.cuentaPropiaId, p.cuentaAMano), formas: viejas });
      const formaDespues = textoForma({
        medio, cambioPor, cuenta: await nombreCuenta(cuenta.cuentaPropiaId, cuenta.cuentaAMano),
        formas: await Promise.all(formas.map(async (f) => ({ ...f, cuenta: await nombreCuenta(f.cuentaPropiaId, f.cuentaAMano) }))),
      });
      const cambios: Array<[string, string, string]> = [];
      if (fechaCambia) cambios.push(['Fecha del pago', diaDe(p.fecha), diaDe(fechaNueva)]);
      if (Math.abs(importe - p.importe) > EPS) cambios.push(['Importe', pesosAuditoria(p.importe), pesosAuditoria(importe)]);
      if (formaAntes !== formaDespues) cambios.push(['Cómo se pagó', formaAntes, formaDespues]);
      if (papel.referencia !== p.referencia) cambios.push(['Referencia', p.referencia, papel.referencia]);
      if (papel.concepto !== p.concepto) cambios.push(['Concepto', p.concepto, papel.concepto]);
      if (papel.observaciones !== p.observaciones) cambios.push(['Observaciones', p.observaciones, papel.observaciones]);
      if (cambios.length && p.proveedorId) {
        const motivo = (dto.motivo ?? '').trim();
        await tx.insert(auditoria).values(cambios.map(([campo, antes, despues]) => ({
          usuarioId, entidad: 'proveedor', entidadId: p.proveedorId!, ambito: 'Pago modificado',
          detalle: `Pago #${id}${motivo ? ` · ${motivo}` : ''}`.slice(0, 200),
          campo, antes: String(antes ?? '').slice(0, 300), despues: String(despues ?? '').slice(0, 300),
        })));
      }
      /* Plata nueva, o un pago que se movió de día: la cuenta libre reparte de nuevo lo que quede sin aplicar. */
      if (plataCambia || fechaCambia) await this.aplicarCuentaLibre(p.proveedorId, tx);
    });
    return this.get(id);
  }

  /**
   * Anular el pago. Dos candados:
   *   · Si tiene imputaciones, primero se desaplican — anular por arriba
   *     dejaría facturas figurando como pagadas sin pago detrás. Con
   *     `desaplicar` (18/12/2026, pedido de Lucas desde el estado de cuenta)
   *     se hace acá mismo, en la misma transacción: los documentos vuelven a
   *     deber y el pago se anula; sin él, se rechaza como siempre.
   *   · Si salió de un turno YA CERRADO no se puede: el arqueo se firmó con
   *     ese egreso adentro. La corrección va como ingreso de caja del turno
   *     actual, dejando rastro de las dos operaciones.
   */
  async anular(id: number, motivo?: string, opts?: OpcionesCashflow, desaplicar = false) {
    /* Si salió de la caja del dueño (Cash Flow), se anula desde ahí: si no, el
     * egreso del libro seguía vivo con el pago ya anulado (auditoría 5/10). */
    await exigirFueraDeCashflow(this.db, { pagoId: id }, 'Este pago', opts);
    await this.db.transaction(async (tx) => {
      /* El chequeo de `aplicado` va DENTRO de la transacción y con candado.
       * Leído afuera, una imputación que entraba en el medio dejaba el pago
       * anulado CON imputaciones vivas — exactamente lo que el primer candado
       * dice evitar, y encima el `pagado` del comprobante seguía contando un
       * pago anulado porque el recálculo no se vuelve a correr acá. */
      const [p] = await tx.select().from(proveedorPagos)
        .where(eq(proveedorPagos.id, id)).limit(1).for('update');
      if (!p) throw new NotFoundException('Pago inexistente.');
      if (p.estado === 'anulado') throw new BadRequestException('Ese pago ya está anulado.');
      await exigirFueraDeConciliado(tx, p.proveedorId, p.fecha, 'anular un pago');
      /* El espejo de una transferencia de cliente (0095) no se anula desde
       * acá: quedaría la venta cobrada y el proveedor sin su pago. Se anula
       * el cobro, y ese camino anula los dos juntos. */
      const origen = await this.origenCuentaDisponible(tx, id);
      if (origen) {
        throw new BadRequestException(
          `Este pago es de una cuenta disponible del proveedor: se anula anulando ${origen}, no desde acá.`,
        );
      }
      /* La transferencia directa de un cliente (0246): vive atada a su venta. */
      if (p.ventaPagoId) {
        throw new BadRequestException(
          `Es la transferencia que el cliente de ${await this.ventaDelRenglon(tx, p.ventaPagoId)} le hizo directo al proveedor: `
          + 'se deshace desde el detalle de esa venta («No fue a este proveedor»), no desde acá.',
        );
      }
      if (p.aplicado > EPS) {
        if (!desaplicar) throw new BadRequestException('El pago está aplicado a un documento: desaplicalo antes de anularlo.');
        const imps = await tx.select().from(proveedorImputaciones).where(eq(proveedorImputaciones.pagoId, id));
        for (const imp of imps) await this.borrarImputacion(tx, imp);
      }

      if (p.cajaMovimientoId) {
        // Con candado: ver `crear`. El cierre y este borrado se pelean la misma fila.
        const [sesion] = await tx.select().from(cajaSesiones)
          .where(eq(cajaSesiones.id, p.cajaSesionId!)).limit(1).for('update');
        if (sesion && sesion.estado !== 'abierta') {
          throw new BadRequestException(
            'Ese pago salió de un turno de caja ya cerrado: anularlo rompería el arqueo. Registrá el reintegro como ingreso de caja del turno actual.',
          );
        }
        await tx.delete(cajaMovimientos).where(eq(cajaMovimientos.id, p.cajaMovimientoId));
      }
      const nota = (motivo ?? '').trim();
      await tx.update(proveedorPagos).set({
        estado: 'anulado',
        cajaMovimientoId: null,
        observaciones: nota ? `${p.observaciones ? `${p.observaciones}\n` : ''}Anulado: ${nota}` : p.observaciones,
      }).where(eq(proveedorPagos.id, id));
      /* Un pago de Coffit (0228) de un mes ya cerrado con ella: el cierre lo
       * contó, así que su anulación entra como ajuste en el mes abierto. */
      if (p.medio === 'pago_coffit') {
        await ajustePorAnulacion(tx, {
          fechaCuenta: p.fecha, efecto: -Number(p.importe), documento: `el pago de Coffit #${id}`, usuarioId: null,
        });
      }

      /*
       * El puente (0068), rama de los compromisos MANUALES: los de factura ya
       * se reabrieron al desaplicar (anular exige aplicado = 0), pero el
       * compromiso manual se cerró con este pago SIN imputación — se reabre
       * acá. El echeq cobrado con este pago vuelve a la cartera por su pagoId.
       */
      await tx.update(proveedorCompromisos)
        .set({ pagado: false, pagoId: null })
        .where(eq(proveedorCompromisos.pagoId, id));
      // El echeq que nació de este pago (0268) se anula: no hay papel que volver a cobrar.
      await tx.update(proveedorEcheqs)
        .set({ estado: 'anulado', obs: `Se anuló el pago #${id} con el que se registró.` })
        .where(and(eq(proveedorEcheqs.pagoId, id), eq(proveedorEcheqs.delPago, true), eq(proveedorEcheqs.estado, 'cobrado')));
      await tx.update(proveedorEcheqs)
        .set({ estado: 'emitido', pagoId: null })
        .where(and(eq(proveedorEcheqs.pagoId, id), eq(proveedorEcheqs.delPago, false), eq(proveedorEcheqs.estado, 'cobrado')));
      // El que todavía espera al banco queda como cualquiera de la cartera: al debitarse registra su pago.
      await tx.update(proveedorEcheqs).set({ pagoId: null })
        .where(and(eq(proveedorEcheqs.pagoId, id), eq(proveedorEcheqs.delPago, false), inArray(proveedorEcheqs.estado, ECHEQ_EN_CARTERA)));
      // Lo que este pago dejó libre lo cubre la otra plata sin aplicar (cuenta libre).
      await this.aplicarCuentaLibre(p.proveedorId, tx);
    });
    return this.get(id);
  }

  /**
   * Si este pago al proveedor es el espejo de una transferencia viva a una
   * cuenta disponible (0095), de qué cobro vino. Desde Pagos no se anula.
   */
  private async origenCuentaDisponible(tx: any, proveedorPagoId: number): Promise<string | null> {
    const [f] = await tx.select({
      ventaPagoId: cuentaDisponiblePagos.ventaPagoId, cobranzaPagoId: cuentaDisponiblePagos.cobranzaPagoId, propio: cuentaDisponiblePagos.propio,
    }).from(cuentaDisponiblePagos)
      .where(and(eq(cuentaDisponiblePagos.proveedorPagoId, proveedorPagoId), isNull(cuentaDisponiblePagos.anuladoEn)))
      .limit(1);
    if (!f) return null;
    if (f.propio) return 'su pago propio o de un tercero (en Proveedores › Cuentas disponibles › Pagos)';
    if (f.ventaPagoId) return this.ventaDelRenglon(tx, f.ventaPagoId);
    const [r] = await tx.select({ puntoVenta: cobranzas.puntoVenta, numero: cobranzas.numero })
      .from(cobranzaPagos).innerJoin(cobranzas, eq(cobranzas.id, cobranzaPagos.cobranzaId))
      .where(eq(cobranzaPagos.id, f.cobranzaPagoId!)).limit(1);
    return r ? `el recibo ${numeroDoc(r.puntoVenta, r.numero)}` : 'un recibo';
  }

  /** «la venta 0034-00002430»: de qué venta es un renglón de pago. */
  private async ventaDelRenglon(tx: any, ventaPagoId: number): Promise<string> {
    const [v] = await tx.select({ puntoVenta: ventas.puntoVenta, numero: ventas.numero })
      .from(ventaPagos).innerJoin(ventas, eq(ventas.id, ventaPagos.ventaId))
      .where(eq(ventaPagos.id, ventaPagoId)).limit(1);
    return v ? `la venta ${numeroDoc(v.puntoVenta, v.numero)}` : 'una venta';
  }

  /* ==================================================================== *
   * Consultas por documento (las usa Gastos y Compras)
   * ==================================================================== */

  /** Pagos imputados a un documento, con los datos del pago que los originó. */
  async pagosDe(doc: { gastoId?: number; comprobanteId?: number }) {
    const cond = doc.gastoId
      ? eq(proveedorImputaciones.gastoId, doc.gastoId)
      : eq(proveedorImputaciones.comprobanteId, doc.comprobanteId!);
    return this.db.select({
      imputacionId: proveedorImputaciones.id,
      importe: proveedorImputaciones.importe,
      fecha: proveedorPagos.fecha,
      pagoId: proveedorPagos.id,
      medio: proveedorPagos.medio,
      // Para que el detalle de la factura pueda decir "de esto, $20.000 fue el
      // flete que se le adelantó al fletero", y no solo "un pago".
      esFlete: proveedorPagos.esFlete,
      concepto: proveedorPagos.concepto,
      referencia: proveedorPagos.referencia,
      cajaSesionId: proveedorPagos.cajaSesionId,
      sucursalNombre: sql<string>`coalesce(${sucursales.nombre}, '')`,
      usuarioNombre: sql<string>`coalesce(${usuarios.nombre}, '')`,
      estado: proveedorPagos.estado,
    }).from(proveedorImputaciones)
      .innerJoin(proveedorPagos, eq(proveedorPagos.id, proveedorImputaciones.pagoId))
      .leftJoin(sucursales, eq(sucursales.id, proveedorPagos.sucursalId))
      .leftJoin(usuarios, eq(usuarios.id, proveedorPagos.usuarioId))
      .where(cond)
      .orderBy(proveedorImputaciones.id);
  }
}

/* ------------------------------- Controller ------------------------------- */

/**
 * PLATA QUE SALE: TRES PERMISOS, PORQUE SON TRES CAMINOS LEGÍTIMOS.
 * ============================================================================
 * Este controller no tenía NINGÚN permiso, así que cualquier sesión —incluida
 * la del rol Cafetería, que ve una sola pantalla— podía crear un egreso de
 * efectivo, anular un pago ajeno o leer la cuenta corriente de un proveedor.
 *
 * Las tres claves son un OR, y ninguna está de más:
 *   * `compras.pagos` — administración pagando facturas.
 *   * `gastos.pagos_proveedor` — el mismo padrón de proveedores del lado de
 *     Gastos (el modelo es UN padrón con flags mercadería/gastos).
 *   * `ventas.caja` — **la cajera le paga al proveedor cuando llega el
 *     camión**. Es el caso más común de todos y sale de la pantalla de Caja
 *     (CajaModals, egreso con destino "proveedor"); dejarlo afuera habría roto
 *     el circuito real del mostrador.
 *
 * Lo que el permiso NO puede resolver es de qué cajón sale la plata: eso lo
 * cierra el candado de `crear`, que exige que el turno sea de la sucursal de la
 * sesión.
 */
/**
 * ADMINISTRACIÓN vs MOSTRADOR (25/9/2026).
 *
 * El permiso de clase deja entrar a los tres caminos, pero `ventas.caja` —la
 * cajera— estaba entrando a TODO: listaba los pagos de la empresa entera, veía
 * la cuenta corriente de cualquier proveedor y podía anular, desimputar o mover
 * de bandeja un pago bancario de otra sucursal. Anular borra el egreso del
 * cajón de donde salió: el arqueo de OTRA cajera cambiaba sin que ella tocara
 * nada.
 *
 * Regla del dueño: el mostrador ve y toca SOLO LOS PAGOS QUE HIZO ÉL.
 *   · crear — como siempre (el candado de `crear` ya fija la sucursal y el turno).
 *   · listar / ver / anular / completar el papel — solo los suyos.
 *   · imputar, desimputar, descontar fletes, mover de bandeja, resúmenes y
 *     cuentas de proveedor — solo administración (la caja no los usa).
 */
const ADMIN_PAGOS = ['compras.pagos', 'gastos.pagos_proveedor'] as const;
export const esAdminPagos = (s: Sesion) => tienePermiso(s?.permisos ?? [], [...ADMIN_PAGOS]);

/**
 * LO QUE EL MOSTRADOR PUEDE PAGAR (27/9/2026). La caja paga una sola cosa:
 * EFECTIVO de SU turno abierto (el candado de `crear` ya ata el turno a la
 * sucursal de la sesión). Sin esto, la cajera registraba un pago "por
 * transferencia" —que no sale de ningún cajón y nadie controla— y, con una
 * imputación, daba por pagado un gasto de cualquier sucursal que ni siquiera
 * puede ver (probado: un alquiler de $50.000 de la Distribuidora). Aplicar
 * pagos a documentos y descontar fletes es trabajo de administración.
 */
/**
 * LA FECHA DE UN PAGO (27/9/2026). Se aceptaba cualquiera: probado un pago
 * fechado en 1999 y otro en 2031. Un pago en el futuro todavía no salió; uno de
 * hace años corre saldos, conciliaciones y reportes ya cerrados. Se admite
 * hasta `DIAS_ATRAS_PAGO` para atrás — la transferencia que se registra tarde —
 * y nunca después de hoy. Lo usan las pantallas donde alguien teclea la fecha;
 * el pago contado de una factura lleva la fecha del papel y no pasa por acá.
 */
export const DIAS_ATRAS_PAGO = 90;
export function exigirFechaPago(fecha?: string, formas?: { fecha?: string }[]) {
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const tope = new Date(hoy); tope.setDate(tope.getDate() - DIAS_ATRAS_PAGO);
  const fmt = (d: Date) => d.toLocaleDateString('es-AR');
  for (const f of [fecha, ...(formas ?? []).map((x) => x.fecha)]) {
    if (!f) continue;
    const d = new Date(`${f.slice(0, 10)}T00:00:00`);
    if (d.getTime() > hoy.getTime()) {
      throw new BadRequestException(`El pago no puede tener fecha futura (${fmt(d)}): se registra cuando la plata sale.`);
    }
    if (d.getTime() < tope.getTime()) {
      throw new BadRequestException(
        `La fecha ${fmt(d)} tiene más de ${DIAS_ATRAS_PAGO} días: revisala. Un pago tan viejo corre saldos y conciliaciones ya cerrados.`,
      );
    }
  }
}

export function exigirPagoDeMostrador(dto: {
  medio?: string; formas?: { medio: string }[]; cajaSesionId?: number;
  imputaciones?: unknown[]; fletes?: unknown[]; notas?: unknown[];
}) {
  const soloEfectivo = (dto.formas?.length ? dto.formas.every((f) => f.medio === 'efectivo') : true)
    && (dto.formas?.length ? true : (dto.medio ?? 'efectivo') === 'efectivo');
  if (!soloEfectivo || !dto.cajaSesionId) {
    throw new ForbiddenException(
      'Desde la caja solo se registran pagos en EFECTIVO que salen de tu turno abierto. '
      + 'Las transferencias y los demás medios los registra administración.',
    );
  }
  if (dto.imputaciones?.length || dto.fletes?.length || dto.notas?.length) {
    throw new ForbiddenException(
      'Desde la caja el pago queda a cuenta del proveedor: aplicarlo a una factura o a un gasto lo hace administración.',
    );
  }
}

@Controller('pagos-proveedor')
@Permiso('compras.pagos', 'gastos.pagos_proveedor', 'ventas.caja')
export class PagosProveedorController {
  constructor(private readonly svc: PagosProveedorService) {}

  /** Para el mostrador: el pago tiene que ser suyo. Administración pasa siempre. */
  private async exigirPropio(id: number, auth: Sesion) {
    if (esAdminPagos(auth)) return;
    const p = await this.svc.get(id);
    if (p.usuarioId !== auth.usuarioId) {
      throw new ForbiddenException('Solo podés ver y corregir los pagos que hiciste vos.');
    }
  }

  /* Rutas fijas antes de `:id` — Nest resuelve por orden de declaración.
   * Un `@Permiso` de método REEMPLAZA al de la clase: estas quedan sin `ventas.caja`. */
  @Get('sin-aplicar') @Permiso(...ADMIN_PAGOS) sinAplicar(@Query('destino') destino?: string) {
    return this.svc.resumenSinAplicar(destino);
  }
  @Get('disponibles/:proveedorId') @Permiso(...ADMIN_PAGOS) disponibles(
    @Param('proveedorId', ParseIntPipe) id: number,
    @Query('destino') destino?: string,
  ) {
    return this.svc.disponibles(id, destino);
  }
  @Get('pendientes/:proveedorId') @Permiso(...ADMIN_PAGOS) pendientes(
    @Param('proveedorId', ParseIntPipe) id: number,
    @Query('destino') destino?: string,
  ) {
    return this.svc.documentosPendientes(id, destino);
  }
  @Get('notas-sueltas/:proveedorId') @Permiso(...ADMIN_PAGOS) notasSueltas(@Param('proveedorId', ParseIntPipe) id: number) {
    return this.svc.notasSueltas(id);
  }
  @Get('cuenta/:proveedorId') @Permiso(...ADMIN_PAGOS) cuenta(@Param('proveedorId', ParseIntPipe) id: number) {
    return this.svc.cuenta(id);
  }

  @Delete('imputaciones/:id') @Permiso(...ADMIN_PAGOS) desimputar(@Param('id', ParseIntPipe) id: number) {
    return this.svc.desimputar(id);
  }

  @Get() list(@Query() q: ListarPagosDto, @Auth() auth: Sesion) {
    return this.svc.list(esAdminPagos(auth) ? (q ?? {}) : { ...(q ?? {}), usuarioId: auth.usuarioId });
  }
  // La sucursal sale de la SESIÓN, no del body: es con lo que se compara el
  // turno de caja para que el egreso no pueda salir del cajón de otra sucursal.
  @Post() crear(@Body() dto: CrearPagoDto, @Auth() auth: Sesion) {
    if (!esAdminPagos(auth)) exigirPagoDeMostrador(dto);
    exigirFechaPago(dto.fecha, dto.formas);
    return this.svc.crear(dto, auth.sucursalId, esJefe(auth), false, { controlarDuplicado: true });
  }

  @Get(':id') async get(@Param('id', ParseIntPipe) id: number, @Auth() auth: Sesion) {
    await this.exigirPropio(id, auth);
    return this.svc.get(id);
  }
  // El jefe puede imputar cruzando sucursales; el mostrador, no (ver `aplicar`).
  @Post(':id/imputar') @Permiso(...ADMIN_PAGOS) imputar(
    @Param('id', ParseIntPipe) id: number, @Body() dto: ImputarDto, @Auth() auth: Sesion,
  ) {
    // Quién aplicó lo dice la sesión, no el cuerpo (17/11/2026: «Aplicar a facturas» del estado de cuenta).
    return this.svc.imputar(id, { ...dto, usuarioId: auth.usuarioId }, esJefe(auth));
  }
  @Post('descontar-fletes') @Permiso(...ADMIN_PAGOS) descontarFletes(@Body() dto: DescontarFletesDto, @Auth() auth: Sesion) {
    return this.svc.descontarFletes(dto.proveedorId, dto.fletes, dto.notas, dto.usuarioId, esJefe(auth));
  }
  @Post(':id/anular') async anular(@Param('id', ParseIntPipe) id: number, @Body() dto: AnularPagoDto, @Auth() auth: Sesion) {
    await this.exigirPropio(id, auth);
    return this.svc.anular(id, dto.motivo, undefined, dto.desaplicar === true);
  }
  @Patch(':id/destino') @Permiso(...ADMIN_PAGOS) destino(@Param('id', ParseIntPipe) id: number, @Body() dto: CambiarDestinoDto) {
    return this.svc.cambiarDestino(id, dto.destino);
  }
  /* Modificar el pago (19/11/2026): solo administración, y quién lo cambió lo dice la sesión. */
  @Get(':id/edicion') @Permiso(...ADMIN_PAGOS) edicion(@Param('id', ParseIntPipe) id: number) {
    return this.svc.edicion(id);
  }
  @Patch(':id') @Permiso(...ADMIN_PAGOS) editar(@Param('id', ParseIntPipe) id: number, @Body() dto: EditarPagoDto, @Auth() auth: Sesion) {
    return this.svc.editar(id, dto, auth.usuarioId ?? null);
  }
  @Patch(':id/papel') async papel(@Param('id', ParseIntPipe) id: number, @Body() dto: PapelPagoDto, @Auth() auth: Sesion) {
    await this.exigirPropio(id, auth);
    return this.svc.actualizarPapel(id, dto);
  }
}

@Module({
  controllers: [PagosProveedorController, CuentasPropiasController],
  providers: [PagosProveedorService, CuentasPropiasService],
  exports: [PagosProveedorService],
})
export class PagosModule {}
