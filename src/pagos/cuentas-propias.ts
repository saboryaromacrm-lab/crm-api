/**
 * MIS CUENTAS (0207, 28/10/2026, pedido del dueño: «tengo varias cuentas
 * digitales, quiero elegir desde dónde sale el dinero»).
 *
 * Las cuentas propias de las que sale una transferencia (Mercado Pago, un
 * banco…). Las carga el superadmin en Gerencia › Cash Flow › Configuración;
 * las ve todo el que paga, para elegir.
 *
 * LA REGLA, en un solo lugar (`cuentaDeTransferencia`): con al menos una cuenta
 * activa, todo pago por transferencia dice de cuál salió — también cada parte
 * transferida de un pago mixto. Las demás formas no llevan cuenta: el efectivo
 * (y el efectivo por transferencia, que es efectivo nuestro) sale del cajón, el
 * depósito es efectivo que se lleva al banco y el echeq tiene su banco.
 *
 * DE QUIÉN ES CADA CUENTA (0256, 10/12/2026, pedido del dueño: «cafefit y
 * coffit son cuentas de COFFIT, solo me las tiene que habilitar cuando opto
 * pagar con Coffit; saboryaroma es la única de Sabor y Aroma»). Cada cuenta es
 * de un negocio. La transferencia de Sabor y Aroma sale de una cuenta SUYA; lo
 * que paga Coffit («Lo pagó Coffit») sale de una cuenta DE COFFIT. Cruzarlas
 * es plata mal asentada: un pago de Coffit anotado como de la empresa (que
 * Coffit no ve a su favor) o al revés.
 */
import {
  BadRequestException, Body, ConflictException, Controller, Get, Inject, Injectable, NotFoundException, Param,
  ParseIntPipe, Patch, Post,
} from '@nestjs/common';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { CualquierUsuario, Permiso } from '../auth/auth.decoradores';
import { PERMISO_CASHFLOW } from '../cashflow/a-controlar';
import { DRIZZLE, Database } from '../db/drizzle';
import { cuentasPropias } from '../db/schema';

const esUnico = (e: any) => e?.code === '23505' || e?.cause?.code === '23505';

export const NEGOCIOS_CUENTA = ['sya', 'coffit'] as const;
export type NegocioCuenta = (typeof NEGOCIOS_CUENTA)[number];

export class CuentaPropiaDto {
  @IsOptional() @IsString() @MaxLength(60) nombre?: string;
  @IsOptional() @IsString() @MaxLength(120) detalle?: string;
  @IsOptional() @IsBoolean() activa?: boolean;
  /** De quién es (0256): Sabor y Aroma o Coffit. */
  @IsOptional() @IsIn(NEGOCIOS_CUENTA as unknown as string[], { message: 'La cuenta es de Sabor y Aroma o de Coffit.' }) negocio?: NegocioCuenta;
}

/** Lo que el pago dice de su cuenta: una de Mis cuentas o, en su lugar, otra escrita a mano (0215). */
export type CuentaElegida = { cuentaPropiaId?: number | null; cuentaAMano?: string | null };

/** A qué negocio tiene que ser la cuenta de un pago, según el medio (null: no lleva cuenta). */
export function negocioDelMedio(medio: string, cambioPor?: string | null): NegocioCuenta | null {
  if (medio === 'pago_coffit') return 'coffit';
  if (medio === 'transferencia' && !cambioPor) return 'sya';
  return null;
}

const NOMBRE_NEGOCIO: Record<NegocioCuenta, string> = { sya: 'Sabor y Aroma', coffit: 'Coffit' };

/** La cuenta elegida, como está en Mis cuentas (null: no existe). */
type FilaCuenta = { id: number; nombre: string; activa: boolean; negocio: string } | null;

/**
 * La decisión, sin base (para probarla): qué se guarda en el pago, o por qué
 * no. `tolerar`: las cuentas que el pago YA tenía — al modificarlo, un dato
 * viejo mal asentado no traba corregir la referencia; se arregla anulándolo.
 */
export function decidirCuenta(o: {
  negocio: NegocioCuenta; elegida: CuentaElegida; fila: FilaCuenta; hayDelNegocio: boolean; exigir: boolean; tolerar?: Array<number | null>;
}): { cuentaPropiaId: number | null; cuentaAMano: string | null } {
  const { negocio, elegida, fila } = o;
  const aMano = String(elegida.cuentaAMano ?? '').trim().replace(/\s+/g, ' ');
  if (elegida.cuentaAMano != null && !elegida.cuentaPropiaId) {
    if (aMano.length < 2) {
      throw new BadRequestException(negocio === 'coffit'
        ? 'Escribí de qué cuenta de Coffit salió el pago.'
        : 'Escribí de qué cuenta salió la transferencia (por ejemplo «Cuenta de mi hermano»).');
    }
    return { cuentaPropiaId: null, cuentaAMano: aMano };
  }
  if (elegida.cuentaPropiaId) {
    const ya = (o.tolerar ?? []).includes(elegida.cuentaPropiaId);
    if (!fila || (!fila.activa && !ya)) throw new BadRequestException('Esa cuenta no existe o está desactivada: elegí otra.');
    if (fila.negocio !== negocio && !ya) {
      throw new BadRequestException(negocio === 'sya'
        ? `«${fila.nombre}» es una cuenta de ${NOMBRE_NEGOCIO[fila.negocio as NegocioCuenta] ?? fila.negocio}: un pago de Sabor y Aroma no sale de ahí. Si lo pagó Coffit, registralo como «Lo pagó Coffit».`
        : `«${fila.nombre}» es una cuenta de ${NOMBRE_NEGOCIO[fila.negocio as NegocioCuenta] ?? fila.negocio}: lo que paga Coffit sale de una cuenta de Coffit. Si salió de Sabor y Aroma, es un pago tuyo, no de Coffit.`);
    }
    return { cuentaPropiaId: fila.id, cuentaAMano: null };
  }
  if (o.hayDelNegocio && o.exigir) {
    throw new BadRequestException(negocio === 'coffit'
      ? 'Elegí de qué cuenta de Coffit salió el pago.'
      : 'Elegí de qué cuenta tuya salió la transferencia.');
  }
  return { cuentaPropiaId: null, cuentaAMano: null };
}

/**
 * De qué cuenta salió un pago: lo que se guarda en el pago (o en la parte del
 * pago mixto). La transferencia de Sabor y Aroma, de una cuenta suya; «Lo pagó
 * Coffit», de una de Coffit (0256). Efectivo por transferencia u otro medio →
 * nada. Con cuentas de ese negocio cargadas, decirlo es obligatorio (salvo
 * `exigir: false`): una cuenta activa o OTRA CUENTA ESCRITA A MANO (0215, «la
 * de mi hermano»), que no se agrega a Mis cuentas y queda asentada en el pago.
 */
export async function cuentaDeTransferencia(
  db: Pick<Database, 'select'>, medio: string, elegida: CuentaElegida = {}, cambioPor?: string | null,
  opciones: { exigir?: boolean; tolerar?: Array<number | null> } = {},
): Promise<{ cuentaPropiaId: number | null; cuentaAMano: string | null }> {
  const negocio = negocioDelMedio(medio, cambioPor);
  if (!negocio) return { cuentaPropiaId: null, cuentaAMano: null };
  const [fila] = elegida.cuentaPropiaId
    ? await db.select({ id: cuentasPropias.id, nombre: cuentasPropias.nombre, activa: cuentasPropias.activa, negocio: cuentasPropias.negocio })
      .from(cuentasPropias).where(eq(cuentasPropias.id, elegida.cuentaPropiaId)).limit(1)
    : [];
  const [hay] = elegida.cuentaPropiaId || elegida.cuentaAMano != null ? [] : await db.select({ id: cuentasPropias.id }).from(cuentasPropias)
    .where(and(eq(cuentasPropias.activa, true), eq(cuentasPropias.negocio, negocio))).limit(1);
  return decidirCuenta({ negocio, elegida, fila: fila ?? null, hayDelNegocio: !!hay, exigir: opciones.exigir !== false, tolerar: opciones.tolerar });
}

/** El nombre a mostrar: la de Mis cuentas, o la escrita a mano marcada como tal (`alias` = tabla del pago o de la parte). */
export const nombreCuentaSql = (alias: 'proveedor_pagos' | 'pago_formas') =>
  sql<string | null>`coalesce(${sql.raw('cuentas_propias.nombre')}, ${sql.raw(`${alias}.cuenta_a_mano`)} || ' (a mano)')`;

@Injectable()
export class CuentasPropiasService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /** Activas primero, de Sabor y Aroma antes que de Coffit, por nombre; `usos` = pagos que salieron de cada una (de un solo medio o en partes). */
  listar() {
    return this.db.select({
      id: cuentasPropias.id, nombre: cuentasPropias.nombre, detalle: cuentasPropias.detalle, activa: cuentasPropias.activa,
      negocio: cuentasPropias.negocio,
      /* `cuentas_propias.id` escrito con la tabla: sin joins, drizzle pone «"id"» pelado y adentro
       * de la subconsulta se leía como el id del pago. */
      usos: sql<number>`(select count(*)::int from proveedor_pagos p where p.cuenta_propia_id = cuentas_propias.id)
        + (select count(*)::int from pago_formas f where f.cuenta_propia_id = cuentas_propias.id)`,
    }).from(cuentasPropias).orderBy(desc(cuentasPropias.activa), desc(sql`${cuentasPropias.negocio} = 'sya'`), asc(cuentasPropias.nombre));
  }

  async crear(dto: CuentaPropiaDto) {
    return this.guardar(() => this.db.insert(cuentasPropias).values(this.validar(dto)).returning());
  }

  async editar(id: number, dto: CuentaPropiaDto) {
    const [actual] = await this.db.select().from(cuentasPropias).where(eq(cuentasPropias.id, id)).limit(1);
    if (!actual) throw new NotFoundException('Esa cuenta no existe.');
    return this.guardar(() => this.db.update(cuentasPropias).set(this.validar(dto, actual))
      .where(eq(cuentasPropias.id, id)).returning());
  }

  private validar(dto: CuentaPropiaDto, actual?: typeof cuentasPropias.$inferSelect) {
    const nombre = String(dto.nombre ?? actual?.nombre ?? '').trim().replace(/\s+/g, ' ');
    if (!nombre) throw new BadRequestException('La cuenta necesita un nombre (por ejemplo «Mercado Pago»).');
    const negocio = dto.negocio ?? (actual?.negocio as NegocioCuenta | undefined) ?? 'sya';
    return {
      nombre,
      detalle: String(dto.detalle ?? actual?.detalle ?? '').trim(),
      activa: dto.activa ?? actual?.activa ?? true,
      negocio,
      /* La de Mercado Pago conectada al ERP es plata de la empresa: una de Coffit no puede serlo. */
      ...(negocio === 'coffit' ? { esMercadoPago: false } : {}),
    };
  }

  private async guardar(escribir: () => Promise<Array<typeof cuentasPropias.$inferSelect>>) {
    try {
      const [c] = await escribir();
      return c;
    } catch (e) {
      if (esUnico(e)) throw new ConflictException('Ya hay una cuenta con ese nombre.');
      throw e;
    }
  }
}

/** Leerlas, cualquiera que pague; cargarlas y cambiarlas, solo quien maneja el Cash Flow (el superadmin). */
@Controller('cuentas-propias')
export class CuentasPropiasController {
  constructor(private readonly svc: CuentasPropiasService) {}

  @Get() @CualquierUsuario() listar() { return this.svc.listar(); }
  @Post() @Permiso(PERMISO_CASHFLOW) crear(@Body() dto: CuentaPropiaDto) { return this.svc.crear(dto); }
  @Patch(':id') @Permiso(PERMISO_CASHFLOW) editar(@Param('id', ParseIntPipe) id: number, @Body() dto: CuentaPropiaDto) {
    return this.svc.editar(id, dto);
  }
}
