/**
 * DEPÓSITOS DEL COLABORADOR (0262, 16/12/2026, pedido de Lucas).
 * ============================================================================
 * Antes: el dueño le pasaba por el grupo la cuenta del proveedor y el monto, el
 * colaborador depositaba y mandaba la foto, y cada cambio de cuenta había que
 * volver a pasarlo. Ahora todo pasa por el ERP:
 *
 *   1. El dueño PIDE el depósito desde donde paga hoy (Proveedores › Pagarle o
 *      Cash Flow › pago a un proveedor), con el mismo pago de la caja central:
 *      facturas, fletes, parte de Coffit. No se mueve plata ni deuda.
 *   2. El colaborador ve la cuenta VIVA de la ficha del proveedor (si se cambió
 *      el CBU y el proveedor tiene una sola cuenta, ya ve la nueva), deposita,
 *      sube la foto y aprieta «Depositado».
 *   3. Ahí nace el pago al proveedor y el egreso de la caja central, con
 *      `CashflowService.pagarProveedor`: el mismo camino que si lo pagara el
 *      dueño. Si eso falla, el depósito igual queda hecho (la plata ya está en
 *      el banco) y el dueño ve el motivo y lo registra de nuevo.
 *   4. El dueño mira la foto y lo controla; «Anular» deshace el pago y el
 *      egreso y el pedido vuelve a pendiente.
 *
 * Quién: el colaborador con `depositos.hacer`; el dueño con el permiso del Cash
 * Flow, porque el pedido termina sacando plata de la caja central.
 */
import {
  BadRequestException, Body, Controller, Get, Inject, Injectable, Logger, Module, NotFoundException, Param, ParseIntPipe,
  Patch, Post, Query, Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { Auth, Permiso, type Sesion } from '../auth/auth.decoradores';
import { tienePermiso } from '../auth/auth.guard';
import { DRIZZLE, type Database } from '../db/drizzle';
import { depositos, proveedorCuentas } from '../db/schema';
import { MAX_BYTES_COMPROBANTE, enviarComprobante, leerComprobante, nombreSeguro } from '../common/archivos';
import { PERMISO_CASHFLOW } from '../cashflow/a-controlar';
import { CashflowModule, CashflowService, PagoProveedorDto } from '../cashflow/cashflow.module';
import { PERMISO_DEPOSITOS, esDia, hoyAr, motivoDelError, pagoAlDepositar, pagoPedido, textoCuenta } from './reglas';

class PedirDepositoDto {
  @ValidateNested() @Type(() => PagoProveedorDto) pago!: PagoProveedorDto;
  @IsInt() cuentaId!: number;
  @IsOptional() @IsString() paraCuando?: string | null;
  @IsOptional() @IsString() @MaxLength(300) nota?: string;
}
class EditarDepositoDto {
  @IsOptional() @IsInt() cuentaId?: number;
  @IsOptional() @IsString() paraCuando?: string | null;
  @IsOptional() @IsString() @MaxLength(300) nota?: string;
}
class DepositadoDto {
  /** La foto (o PDF) del comprobante, como data URL. */
  @IsString() foto!: string;
  @IsOptional() @IsString() @MaxLength(160) fotoNombre?: string;
  @IsString() fecha!: string;
  @IsOptional() @IsString() @MaxLength(80) comprobante?: string;
}
class MotivoDto {
  @IsString() @MinLength(3) @MaxLength(300) motivo!: string;
}
class RegistrarDto {
  @IsOptional() @IsBoolean() aCuenta?: boolean;
}

/**
 * LA CUENTA A LA QUE SE DEPOSITA: la elegida, o —si se borró al cambiar el CBU
 * en la ficha (la ficha reemplaza las cuentas)— la única que tenga el proveedor.
 * Con varias, el dueño tiene que elegir de nuevo.
 */
const CUENTA = sql.raw(`coalesce(d.cuenta_id,
  (select min(pc.id) from proveedor_cuentas pc where pc.proveedor_id = d.proveedor_id having count(*) = 1))`);

const COLUMNAS = sql`
  d.id, d.estado, d.importe, d.pago->>'destino' as destino, coalesce(d.pago->>'detalle', '') as detalle,
  jsonb_array_length(coalesce(d.pago->'imputaciones', '[]'::jsonb))::int as documentos,
  to_char(d.para_cuando, 'YYYY-MM-DD') as "paraCuando", d.nota, d.motivo,
  d.pedido_en as "pedidoEn", coalesce(up.nombre, '') as "pedidoPor",
  d.depositado_en as "depositadoEn", coalesce(ud.nombre, '') as "depositadoPor",
  to_char(d.fecha_deposito, 'YYYY-MM-DD') as "fechaDeposito", d.comprobante,
  d.foto_mime as "fotoMime", d.foto_nombre as "fotoNombre", d.error_pago as "errorPago",
  d.movimiento_id as "movimientoId", m.pago_id as "pagoId",
  d.controlado_en as "controladoEn", coalesce(uc.nombre, '') as "controladoPor",
  p.id as "proveedorId", p.nombre as proveedor, p.cuit,
  d.cuenta_usada as "cuentaUsada", c.id as "cuentaId", c.cbu_alias as "cbuAlias", c.titular, c.descripcion`;
const DESDE = sql`
  from depositos d
  join proveedores p on p.id = d.proveedor_id
  left join proveedor_cuentas c on c.id = ${CUENTA}
  left join cashflow_movimientos m on m.id = d.movimiento_id
  left join usuarios up on up.id = d.pedido_por
  left join usuarios ud on ud.id = d.depositado_por
  left join usuarios uc on uc.id = d.controlado_por`;

type Fila = Record<string, any>;

@Injectable()
export class DepositosService {
  private readonly log = new Logger('Depositos');
  constructor(@Inject(DRIZZLE) private readonly db: Database, private readonly cashflow: CashflowService) {}

  /** `abiertos`: lo que falta hacer o controlar; `historial`: lo cerrado, lo último primero. */
  async lista(vista: string) {
    const historial = vista === 'historial';
    const r = await this.db.execute(sql`select ${COLUMNAS} ${DESDE}
      where ${historial ? sql`d.estado in ('controlado', 'cancelado')` : sql`d.estado in ('pendiente', 'no_pude', 'depositado')`}
      order by ${historial ? sql`d.id desc` : sql`d.para_cuando asc nulls last, d.id asc`}
      limit ${historial ? 200 : 500}`);
    return r.rows;
  }

  /**
   * El número del menú y del aviso. Al dueño (con el Cash Flow) le pide lo que
   * es suyo: controlar, lo que no se pudo hacer y lo que quedó a medias; al
   * colaborador, lo que tiene que depositar.
   */
  async contador(sesion: Sesion) {
    const r = await this.db.execute(sql`select
        count(*) filter (where d.estado = 'pendiente')::int as pendientes,
        count(*) filter (where d.estado = 'pendiente' and ${CUENTA} is null)::int as "sinCuenta",
        count(*) filter (where d.estado = 'no_pude')::int as "noPude",
        count(*) filter (where d.estado = 'depositado' and d.movimiento_id is not null)::int as "paraControlar",
        count(*) filter (where d.estado = 'depositado' and d.movimiento_id is null)::int as "sinRegistrar"
      from depositos d where d.estado in ('pendiente', 'no_pude', 'depositado')`);
    const n = r.rows[0] as Record<string, number>;
    const esDueno = tienePermiso(sesion?.permisos ?? [], [PERMISO_CASHFLOW]);
    return { ...n, esDueno, aviso: esDueno ? n.sinCuenta + n.noPude + n.paraControlar + n.sinRegistrar : n.pendientes };
  }

  /** Quiénes depositan: los usuarios activos cuyo rol tiene la llave (el comodín no cuenta). */
  async colaboradores() {
    const r = await this.db.execute(sql`select u.id, u.nombre from usuarios u join roles r on r.id = u.rol_id
      where u.activo and r.permisos @> ${JSON.stringify([PERMISO_DEPOSITOS])}::jsonb order by u.nombre`);
    return r.rows;
  }

  private async uno(tx: Pick<Database, 'execute'>, id: number, bloquear = false): Promise<Fila> {
    const r = await tx.execute(sql`select ${COLUMNAS}, d.pago ${DESDE} where d.id = ${id} ${bloquear ? sql`for update of d` : sql``}`);
    const d = r.rows[0] as Fila | undefined;
    if (!d) throw new NotFoundException('Ese depósito no existe.');
    return d;
  }

  private async exigirCuenta(proveedorId: number, cuentaId: number) {
    const [c] = await this.db.select({ id: proveedorCuentas.id }).from(proveedorCuentas)
      .where(and(eq(proveedorCuentas.id, cuentaId), eq(proveedorCuentas.proveedorId, proveedorId))).limit(1);
    if (!c) throw new BadRequestException('Esa cuenta no es de este proveedor: elegí una de su ficha.');
  }

  private paraCuando(v: string | null | undefined) {
    if (v == null || v === '') return null;
    if (!esDia(v)) throw new BadRequestException('«Para cuándo» tiene que ser un día válido.');
    return v;
  }

  /** Un cambio de estado que solo vale desde ciertos estados: si no se aplicó, dice por qué. */
  private async cambiar(id: number, desde: string[], set: Partial<typeof depositos.$inferInsert>, extra?: SQL) {
    const r = await this.db.update(depositos).set(set)
      .where(and(eq(depositos.id, id), inArray(depositos.estado, desde), extra)).returning({ id: depositos.id });
    if (r.length) return;
    const [d] = await this.db.select({ estado: depositos.estado }).from(depositos).where(eq(depositos.id, id)).limit(1);
    if (!d) throw new NotFoundException('Ese depósito no existe.');
    throw new BadRequestException('Ese depósito cambió mientras lo mirabas: actualizá la pantalla.');
  }

  async pedir(dto: PedirDepositoDto, sesion: Sesion) {
    const pago = dto.pago;
    await this.exigirCuenta(pago.proveedorId, dto.cuentaId);
    const [d] = await this.db.insert(depositos).values({
      proveedorId: pago.proveedorId, cuentaId: dto.cuentaId, importe: Math.round(pago.importe * 100) / 100,
      pago: pagoPedido(pago), paraCuando: this.paraCuando(dto.paraCuando), nota: String(dto.nota ?? '').trim(),
      pedidoPor: sesion?.usuarioId ?? null,
    }).returning({ id: depositos.id });
    return { ok: true, id: d.id };
  }

  /** Corregir la cuenta, el día o la nota; si no se pudo hacer, vuelve a quedar pendiente. */
  async editar(id: number, dto: EditarDepositoDto) {
    const [d] = await this.db.select({ proveedorId: depositos.proveedorId }).from(depositos).where(eq(depositos.id, id)).limit(1);
    if (!d) throw new NotFoundException('Ese depósito no existe.');
    if (dto.cuentaId != null) await this.exigirCuenta(d.proveedorId, dto.cuentaId);
    await this.cambiar(id, ['pendiente', 'no_pude'], {
      estado: 'pendiente', motivo: '',
      ...(dto.cuentaId != null ? { cuentaId: dto.cuentaId } : {}),
      ...(dto.paraCuando !== undefined ? { paraCuando: this.paraCuando(dto.paraCuando) } : {}),
      ...(dto.nota !== undefined ? { nota: String(dto.nota).trim() } : {}),
    });
    return { ok: true };
  }

  async cancelar(id: number, motivo: string) {
    await this.cambiar(id, ['pendiente', 'no_pude'], { estado: 'cancelado', motivo: motivo.trim() });
    return { ok: true };
  }

  async noPude(id: number, motivo: string) {
    await this.cambiar(id, ['pendiente'], { estado: 'no_pude', motivo: motivo.trim() });
    return { ok: true };
  }

  /**
   * EL COLABORADOR DEPOSITÓ. Primero queda asentado el depósito con su foto y
   * la cuenta tal como estaba (la plata ya salió, pase lo que pase después);
   * después se registra el pago.
   */
  async depositado(id: number, dto: DepositadoDto, sesion: Sesion) {
    if (!esDia(dto.fecha) || dto.fecha > hoyAr()) throw new BadRequestException('La fecha del depósito tiene que ser un día válido y no futuro.');
    const foto = leerComprobante(dto.foto, MAX_BYTES_COMPROBANTE);
    if ('error' in foto) throw new BadRequestException(foto.error);
    await this.db.transaction(async (tx) => {
      const d = await this.uno(tx, id, true);
      if (d.estado !== 'pendiente') throw new BadRequestException('Ese depósito ya no está pendiente: actualizá la pantalla.');
      if (!d.cuentaId) throw new BadRequestException('Falta la cuenta del proveedor: quien pidió el depósito tiene que elegirla.');
      await tx.update(depositos).set({
        estado: 'depositado', depositadoPor: sesion?.usuarioId ?? null, depositadoEn: new Date(), fechaDeposito: dto.fecha,
        comprobante: String(dto.comprobante ?? '').trim(), cuentaUsada: textoCuenta(d), errorPago: '', motivo: '',
        fotoNombre: nombreSeguro(String(dto.fotoNombre ?? ''), 'deposito'), fotoMime: foto.mime, fotoData: foto.buf.toString('base64'),
      }).where(eq(depositos.id, id));
    });
    return this.registrar(id, sesion);
  }

  /**
   * EL PAGO DEL DEPÓSITO: el de la caja central, con el día y el comprobante
   * del depósito. El candado de la fila hace que dos intentos a la vez no
   * paguen dos veces. Si falla, queda el motivo para el dueño en vez del error:
   * el depósito ya está hecho.
   */
  async registrar(id: number, sesion: Sesion, aCuenta = false) {
    return this.db.transaction(async (tx) => {
      const d = await this.uno(tx, id, true);
      if (d.estado !== 'depositado') throw new BadRequestException('Ese depósito no está hecho: no hay pago para registrar.');
      if (d.movimientoId) return { ok: true, registrado: true, error: '' };
      const pago = pagoAlDepositar(d.pago, { id, fechaDeposito: d.fechaDeposito, comprobante: d.comprobante, quien: d.depositadoPor }, aCuenta);
      let movimientoId: number | null = null;
      let error = '';
      try {
        movimientoId = (await this.cashflow.pagarProveedor(pago as unknown as PagoProveedorDto, sesion)).id;
      } catch (e) {
        error = motivoDelError(e);
        if (error.startsWith('Error del servidor')) this.log.error(`Depósito #${id}: no se pudo registrar el pago`, e as Error);
      }
      await tx.update(depositos).set({ movimientoId, errorPago: error }).where(eq(depositos.id, id));
      return { ok: true, registrado: !error, error };
    });
  }

  async controlar(id: number, sesion: Sesion) {
    await this.cambiar(id, ['depositado'], { estado: 'controlado', controladoPor: sesion?.usuarioId ?? null, controladoEn: new Date() },
      sql`${depositos.movimientoId} is not null`);
    return { ok: true };
  }

  /**
   * DESHACER UN DEPÓSITO REGISTRADO (foto equivocada, lo marcó sin hacerlo): se
   * anula el egreso del Cash Flow, que anula el pago al proveedor por su camino,
   * y el pedido vuelve a pendiente sin la foto. El motivo queda en el pedido y
   * en el egreso anulado.
   */
  async anular(id: number, motivo: string, sesion: Sesion) {
    return this.db.transaction(async (tx) => {
      const d = await this.uno(tx, id, true);
      if (!['depositado', 'controlado'].includes(d.estado)) throw new BadRequestException('Solo se anula un depósito hecho.');
      if (d.movimientoId) {
        await this.cashflow.anularMovimiento(d.movimientoId, { motivo: `Depósito #${id}: ${motivo.trim()}` }, sesion?.usuarioId ?? null);
      }
      await tx.update(depositos).set({
        estado: 'pendiente', motivo: `Se anuló el depósito: ${motivo.trim()}`, movimientoId: null, errorPago: '',
        depositadoPor: null, depositadoEn: null, fechaDeposito: null, comprobante: '', cuentaUsada: '',
        fotoNombre: '', fotoMime: null, fotoData: null, controladoPor: null, controladoEn: null,
      }).where(eq(depositos.id, id));
      return { ok: true };
    });
  }

  async foto(id: number, res: Response) {
    const [d] = await this.db.select({ mime: depositos.fotoMime, nombre: depositos.fotoNombre, data: depositos.fotoData })
      .from(depositos).where(eq(depositos.id, id)).limit(1);
    if (!d?.data || !d.mime) throw new NotFoundException('Ese depósito no tiene foto.');
    enviarComprobante(res, { mime: d.mime, nombre: d.nombre, data: d.data });
  }
}

@Controller('depositos')
export class DepositosController {
  constructor(private readonly svc: DepositosService) {}

  @Get() @Permiso(PERMISO_DEPOSITOS, PERMISO_CASHFLOW)
  lista(@Query('vista') vista?: string) { return this.svc.lista(vista ?? 'abiertos'); }
  @Get('contador') @Permiso(PERMISO_DEPOSITOS, PERMISO_CASHFLOW)
  contador(@Auth() s: Sesion) { return this.svc.contador(s); }
  @Get('colaboradores') @Permiso(PERMISO_CASHFLOW)
  colaboradores() { return this.svc.colaboradores(); }
  /** La foto también la ve quien mira el estado de cuenta del proveedor. */
  @Get(':id/foto') @Permiso(PERMISO_DEPOSITOS, PERMISO_CASHFLOW, 'proveedores.edoc')
  foto(@Param('id', ParseIntPipe) id: number, @Res() res: Response) { return this.svc.foto(id, res); }

  @Post() @Permiso(PERMISO_CASHFLOW)
  pedir(@Body() dto: PedirDepositoDto, @Auth() s: Sesion) { return this.svc.pedir(dto, s); }
  @Patch(':id') @Permiso(PERMISO_CASHFLOW)
  editar(@Param('id', ParseIntPipe) id: number, @Body() dto: EditarDepositoDto) { return this.svc.editar(id, dto); }
  @Post(':id/cancelar') @Permiso(PERMISO_CASHFLOW)
  cancelar(@Param('id', ParseIntPipe) id: number, @Body() dto: MotivoDto) { return this.svc.cancelar(id, dto.motivo); }

  @Post(':id/no-pude') @Permiso(PERMISO_DEPOSITOS, PERMISO_CASHFLOW)
  noPude(@Param('id', ParseIntPipe) id: number, @Body() dto: MotivoDto) { return this.svc.noPude(id, dto.motivo); }
  @Post(':id/depositado') @Permiso(PERMISO_DEPOSITOS, PERMISO_CASHFLOW)
  depositado(@Param('id', ParseIntPipe) id: number, @Body() dto: DepositadoDto, @Auth() s: Sesion) { return this.svc.depositado(id, dto, s); }

  @Post(':id/registrar') @Permiso(PERMISO_CASHFLOW)
  registrar(@Param('id', ParseIntPipe) id: number, @Body() dto: RegistrarDto, @Auth() s: Sesion) { return this.svc.registrar(id, s, dto?.aCuenta === true); }
  @Post(':id/controlado') @Permiso(PERMISO_CASHFLOW)
  controlar(@Param('id', ParseIntPipe) id: number, @Auth() s: Sesion) { return this.svc.controlar(id, s); }
  @Post(':id/anular') @Permiso(PERMISO_CASHFLOW)
  anular(@Param('id', ParseIntPipe) id: number, @Body() dto: MotivoDto, @Auth() s: Sesion) { return this.svc.anular(id, dto.motivo, s); }
}

@Module({
  imports: [CashflowModule],
  controllers: [DepositosController],
  providers: [DepositosService],
})
export class DepositosModule {}
