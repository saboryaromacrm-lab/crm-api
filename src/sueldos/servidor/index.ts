/**
 * EL SERVIDOR DE SUELDOS: atiende los mismos pedidos que api.php, api_registros.php y api_asistencia.php de la app de
 * sueldos y responde exactamente lo mismo. Cada archivo de la app es un módulo con su `atender` (el preámbulo y el
 * switch) y su `aRegistrar` (qué queda en el registro de cambios, lo que hacía su out()).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Pool } from 'pg';
import { Ctx, Respuesta, errorInterno, registrar, type Pedido } from './base';
import * as api from './api';
import * as apiRegistros from './api_registros';
import * as apiAsistencia from './api_asistencia';

export type Modulo = {
  atender(ctx: Ctx): Promise<void>;
  /** Lo que out() anotaba en el registro para esta respuesta, o null. */
  aRegistrar(ctx: Ctx, data: any): { accion: string; det: Record<string, any> } | null;
};

export const MODULOS: Record<string, Modulo> = { api, api_registros: apiRegistros, api_asistencia: apiAsistencia };

export async function manejar(pool: Pool, archivo: string, p: Pedido): Promise<{ status: number; data: any }> {
  if (!Object.prototype.hasOwnProperty.call(MODULOS, archivo)) return { status: 404, data: { error: 'no_existe' } };
  const mod = MODULOS[archivo];
  const ctx = new Ctx(pool, p);
  try {
    await mod.atender(ctx);
    throw new Error('la acción no respondió');
  } catch (e) {
    if (e instanceof Respuesta) {
      const r = mod.aRegistrar(ctx, e.data);
      if (r) await registrar(ctx.db, ctx.quienSoy(), r.accion, r.det);
      return { status: e.status, data: e.data };
    }
    return { status: 500, data: errorInterno(e) };
  }
}
