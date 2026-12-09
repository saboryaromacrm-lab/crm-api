/**
 * QUIÉN ENTRA A SUELDOS EN EL ERP. El superadmin (permiso '*') es el DUEÑO de la app de sueldos: todo, siempre, y es
 * el único que da permisos. Los demás usuarios del ERP entran con las secciones y niveles que el dueño les dio en
 * Sueldos → Usuarios (tabla sue_usuarios, las mismas secciones de la app). Se lee de la base en cada pedido: un
 * cambio o una desactivación rige desde el próximo clic.
 */
import { sql } from 'drizzle-orm';
import type { Database } from '../db/drizzle';
import type { Db } from './db';
import { permisosLimpios, usuarioDueno, type Usuario } from './servidor/base';

/**
 * EL MENÚ DEL PANEL: quien tiene acceso a Sueldos (una fila activa en sue_usuarios) recibe la clave `sueldos` en sus
 * permisos de sesión, y con ella ve el módulo. No es una clave de ROL (no está en el catálogo ni en el editor de
 * roles): la da el dueño persona por persona en Sueldos → Usuarios. El superadmin ya ve todo ('*').
 */
export const PERMISO_SUELDOS = 'sueldos';
/** Para el SELECT de la sesión (auth/sesiones.service): ¿tiene acceso a Sueldos ese usuario? */
export const tieneSueldosSql = (usuarioId: unknown) =>
  sql<boolean>`exists(select 1 from sue_usuarios su where su.usuario_id = ${usuarioId} and su.activo = 1)`;
export async function tieneSueldos(db: Pick<Database, 'execute'>, usuarioId: number): Promise<boolean> {
  const r: any = await db.execute(sql`select ${tieneSueldosSql(usuarioId)} as si`);
  return !!r.rows[0]?.si;
}
export const conSueldos = (permisos: string[], tiene: boolean) => (tiene ? [...permisos, PERMISO_SUELDOS] : permisos);

export type SesionErp = { usuarioId: number; nombre: string; permisos: string[] };

export const esDuenoErp = (s: SesionErp) => s.permisos.includes('*');

/** Los permisos guardados de un usuario (o null si no tiene, está desactivado o no le queda ninguna sección). */
export function usuarioDeFila(id: number, nombre: string, r: Record<string, unknown> | null): Usuario | null {
  if (!r) return null;
  let p: unknown = null;
  try { p = JSON.parse(String(r.permisos ?? '{}')); } catch { p = null; }
  const montos = Number(r.montos) === 1;
  const permisos = permisosLimpios(p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {}, montos);
  return Object.values(permisos).some((n) => n > 0) ? { id, nombre, dueno: false, montos, permisos } : null;
}

export async function usuarioSueldos(db: Db, s: SesionErp): Promise<Usuario | null> {
  if (esDuenoErp(s)) return usuarioDueno(s.nombre);
  const r = await db.fila('SELECT montos, permisos FROM sue_usuarios WHERE usuario_id = ? AND activo = 1', s.usuarioId);
  return usuarioDeFila(s.usuarioId, s.nombre, r);
}
