/**
 * DEPÓSITOS DEL COLABORADOR (0262) — las reglas sin base de datos.
 *
 * El pedido guarda el cuerpo de `/cashflow/pagos` tal como lo armó el dueño.
 * Al depositar se registra ESE pago, con lo que solo se sabe en ese momento:
 * el día del depósito, el comprobante y quién lo hizo.
 */
import { HttpException } from '@nestjs/common';

export const PERMISO_DEPOSITOS = 'depositos.hacer';
/**
 * LA LLAVE ES DE LA PERSONA (0263, 17/12/2026, pedido de Lucas): no está en el
 * catálogo de roles —dada por rol entraban todos los de ese puesto—; la sesión
 * se la suma a quien tiene la marca «Hace los depósitos» (`usuarios.hace_depositos`).
 */
export const conDepositos = (permisos: string[], hace: boolean) =>
  (hace && !permisos.includes(PERMISO_DEPOSITOS) ? [...permisos, PERMISO_DEPOSITOS] : permisos);

const ZONA = 'America/Argentina/Buenos_Aires';
export const hoyAr = () => new Date().toLocaleDateString('sv-SE', { timeZone: ZONA });

/** Un día que EXISTE ('2026-02-30' no). */
export const esDia = (v: unknown): v is string => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

/** Lo que se define recién al depositar (o no aplica a un depósito): no se guarda en el pedido. */
const SE_DEFINE_AL_DEPOSITAR = new Set(['medio', 'fecha', 'referencia', 'conceptoId', 'cambioPor', 'controlarDuplicado', 'confirmarDuplicado', 'confirmado']);
export const pagoPedido = (pago: object) =>
  Object.fromEntries(Object.entries(pago).filter(([k, v]) => v !== undefined && !SE_DEFINE_AL_DEPOSITAR.has(k)));

/**
 * El pago que se registra al depositar. `aCuenta`: el reintento del dueño
 * cuando lo pedido ya no se puede aplicar (por ejemplo, la factura se pagó por
 * otro lado): queda todo a cuenta, sin facturas, fletes, notas de crédito ni parte de Coffit.
 */
export function pagoAlDepositar(
  pago: Record<string, unknown>,
  d: { id: number; fechaDeposito: string; comprobante: string; quien: string },
  aCuenta = false,
) {
  const detalle = [`depósito #${d.id} de ${d.quien}`, String(pago.detalle ?? '').trim()].filter(Boolean).join(' · ');
  return {
    ...pago,
    ...(aCuenta ? { imputaciones: [], fletes: undefined, notas: undefined, parteCoffit: undefined, cuentaCoffitId: undefined, cuentaCoffitAMano: undefined } : {}),
    medio: 'deposito' as const,
    fecha: d.fechaDeposito,
    referencia: (d.comprobante ? `Depósito ${d.comprobante}` : `Depósito #${d.id}`).slice(0, 200),
    detalle: detalle.slice(0, 300),
    controlarDuplicado: false,
    confirmado: true,
  };
}

/** El texto que se le muestra al dueño cuando el pago no se pudo registrar. */
export function motivoDelError(e: unknown): string {
  if (e instanceof HttpException) {
    const r = e.getResponse() as { message?: unknown } | string;
    const m = typeof r === 'string' ? r : r?.message;
    return (Array.isArray(m) ? m.join(' ') : String(m ?? e.message)).slice(0, 500);
  }
  return 'Error del servidor al registrar el pago: probá «Registrar el pago» de nuevo.';
}

/** La cuenta como se copia en el banco: alias/CBU, titular y lo que diga la ficha. */
export const textoCuenta = (c: { cbuAlias?: string | null; titular?: string | null; descripcion?: string | null }) =>
  [c.cbuAlias, c.titular, c.descripcion].map((x) => String(x ?? '').trim()).filter(Boolean).join(' · ');
