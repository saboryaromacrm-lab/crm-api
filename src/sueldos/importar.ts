/**
 * IMPORTACIÓN DESDE LA APP DE SUELDOS (su acción 'exportar', solo el dueño): las filas se copian TAL CUAL a las
 * tablas sue_*, con los mismos ids (así todas las claves —"empId-año-mes", feriados, vacaciones— siguen valiendo).
 * Reemplaza todo lo que haya en sue_* (menos sue_usuarios, que es del ERP): se puede repetir. Lo que solo existe en el
 * ERP se conserva: la sucursal elegida para cada local (Sueldos › Locales) sigue con el local del mismo id.
 * TODO O NADA, en una sola transacción.
 */
import type { Pool } from 'pg';
import { Db, enTransaccion } from './db';

export type Exportacion = {
  ok: boolean; version: number; schema: number; exportado: string;
  tablas: Record<string, Record<string, unknown>[]>;
  list: unknown;
};

/** Padres primero (las claves foráneas): empleados, locales y feriados antes que lo que cuelga de ellos. */
export const TABLAS = ['empleados', 'locales', 'feriados', 'movimientos', 'movimientos_sem', 'asistencias', 'turnos_refuerzo',
  'pagos_libres', 'recibos', 'sugerencias', 'sueldos', 'aguinaldos', 'agui_recibos', 'agui_pagos', 'cierres', 'registro',
  'vacaciones', 'ap_tildes', 'emp_registracion', 'emp_plus', 'emp_acuerdo', 'horas_extra', 'adelantos', 'emp_local',
  'reemplazos', 'feriado_emp', 'vac_corresponden', 'vac_manual'] as const;
/** Las que tienen id serial (hay que dejar su contador después del último id importado). */
const CON_ID = new Set(['empleados', 'locales', 'feriados', 'movimientos', 'movimientos_sem', 'asistencias', 'turnos_refuerzo',
  'pagos_libres', 'recibos', 'sugerencias', 'sueldos', 'agui_pagos', 'registro', 'vacaciones', 'emp_registracion', 'emp_plus',
  'emp_acuerdo', 'horas_extra', 'adelantos', 'emp_local', 'reemplazos', 'vac_manual']);
/** La versión de la app con la que se probó este servidor (SCHEMA_V de api.php). */
export const SCHEMA_APP = 44;

export function validarExportacion(x: unknown): Exportacion {
  const e = x as Exportacion;
  if (!e || e.ok !== true || e.version !== 2 || typeof e.tablas !== 'object' || !Array.isArray(e.tablas?.empleados))
    throw new Error('Ese archivo no es una exportación de la app de sueldos.');
  if (e.schema !== SCHEMA_APP)
    throw new Error(`La exportación es de otra versión de la app de sueldos (${e.schema}; el ERP espera la ${SCHEMA_APP}).`);
  return e;
}

async function columnas(db: Db, tabla: string): Promise<Set<string>> {
  const r = await db.filas<{ c: string }>("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?", tabla);
  return new Set(r.map((x) => x.c));
}

/** Copia las filas (reemplazando todo). `enlaces`: el personal del ERP de cada ficha (id de la ficha → id de personal o
 *  null). `contadores`: el próximo id de cada tabla (si no, el último importado + 1). */
export async function copiarFilas(db: Db, exp: Exportacion, o: { enlaces?: Record<number, number | null>; contadores?: Record<string, number> } = {}) {
  const filas: Record<string, number> = {};
  const sucursal = new Map((await db.filas('SELECT id, sucursal_id FROM sue_locales WHERE sucursal_id IS NOT NULL'))
    .map((l) => [Number(l.id), Number(l.sucursal_id)]));
  for (const t of [...TABLAS].reverse()) await db.ejecutar(`DELETE FROM sue_${t}`);
  for (const t of TABLAS) {
    let todas = exp.tablas[t] ?? [];
    if (t === 'empleados') todas = todas.map((e) => ({ ...e, personal_id: o.enlaces?.[Number(e.id)] ?? null }));
    if (t === 'locales') todas = todas.map((l) => ({ ...l, sucursal_id: sucursal.get(Number(l.id)) ?? null }));
    const cols = await columnas(db, `sue_${t}`);
    filas[t] = todas.length;
    for (let i = 0; i < todas.length; i += 200) {
      const tanda = todas.slice(i, i + 200);
      const usa = [...new Set(tanda.flatMap((f) => Object.keys(f)))].filter((c) => cols.has(c));
      const ph = `(${usa.map(() => '?').join(',')})`;
      await db.ejecutar(`INSERT INTO sue_${t} (${usa.map((c) => `"${c}"`).join(',')}) VALUES ${tanda.map(() => ph).join(',')}`,
        ...tanda.flatMap((f) => usa.map((c) => (f[c] === undefined ? null : f[c]))));
    }
    if (CON_ID.has(t)) {
      const prox = o.contadores?.[t] ?? Number(await db.columna(`SELECT COALESCE(MAX(id), 0) + 1 FROM sue_${t}`));
      await db.columna(`SELECT setval(pg_get_serial_sequence('sue_${t}', 'id'), ?::bigint, false)`, prox);
    }
  }
  return filas;
}

/** Importa todo o nada. */
export function importarSueldos(pool: Pool, exp: Exportacion, o: { enlaces?: Record<number, number | null>; contadores?: Record<string, number> } = {}) {
  return enTransaccion(pool, (db) => copiarFilas(db, exp, o));
}

/* =============================== LA PANTALLA DE IMPORTAR (Sueldos → Importar, solo el superadmin) =============================== */

/** Para comparar nombres: sin acentos, mayúsculas ni espacios de más. */
const norm = (s: unknown) => String(s ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

/** El personal del ERP (los de los adelantos de la caja): con usuario, su nombre de usuario. */
async function personalErp(db: Db) {
  return (await db.filas(`SELECT p.id, COALESCE(u.nombre, p.nombre) AS nombre, (p.activo AND (p.usuario_id IS NULL OR u.activo)) AS activo
    FROM personal p LEFT JOIN usuarios u ON u.id = p.usuario_id ORDER BY lower(COALESCE(u.nombre, p.nombre)), p.id`))
    .map((p) => ({ id: Number(p.id), nombre: String(p.nombre), activo: Number(p.activo) === 1 }));
}

/** Lo que trae el archivo y a quién del personal del ERP iría cada ficha (mismo nombre; si no, se crea). No toca nada. */
export async function verImportacion(db: Db, exp: Exportacion) {
  const personal = await personalErp(db);
  const porNombre = new Map<string, number>();
  for (const p of [...personal].sort((a, b) => Number(b.activo) - Number(a.activo))) if (!porNombre.has(norm(p.nombre))) porNombre.set(norm(p.nombre), p.id);
  const usados = new Set<number>();
  const fichas = exp.tablas.empleados.map((e) => {
    const p = porNombre.get(norm(e.nombre));
    const propuesto = p !== undefined && !usados.has(p) ? p : 'nuevo';
    if (typeof propuesto === 'number') usados.add(propuesto);
    return { id: Number(e.id), nombre: String(e.nombre), activo: Number(e.activo ?? 1) === 1, propuesto };
  });
  const hoy: Record<string, number> = {};
  for (const t of TABLAS) hoy[t] = Number(await db.columna(`SELECT count(*) FROM sue_${t}`));
  return {
    exportado: exp.exportado,
    filas: Object.fromEntries(TABLAS.map((t) => [t, (exp.tablas[t] ?? []).length])),
    hoy, fichas, personal,
  };
}

export class ImportacionNoCuadra extends Error {
  constructor(readonly fallas: string[]) { super('Lo importado no da igual que la app: no se importó nada.'); }
}

/**
 * Importa (reemplaza todo lo de Sueldos) y controla que quede igual a la app: todo o nada. `enlaces`: ficha → id de
 * personal, 'nuevo' (se crea en el personal del ERP con el nombre de la ficha) o null (sin enlace: sus adelantos de la
 * caja no se reconocen). `controlar` corre adentro de la transacción y devuelve las diferencias con la app.
 */
export function importarYControlar(pool: Pool, exp: Exportacion, enlaces: Record<number, number | 'nuevo' | null>,
  controlar: (db: Db) => Promise<string[]>) {
  return enTransaccion(pool, async (db) => {
    const personal = new Set((await personalErp(db)).map((p) => p.id));
    const ids: Record<number, number | null> = {};
    const usados = new Set<number>();
    let nuevos = 0;
    for (const e of exp.tablas.empleados) {
      const v = enlaces[Number(e.id)];
      if (v === 'nuevo') {
        ids[Number(e.id)] = await db.insertar('INSERT INTO personal (nombre, activo) VALUES (?, ?)', String(e.nombre).trim().slice(0, 80), Number(e.activo ?? 1) === 1);
        nuevos++;
      } else if (typeof v === 'number') {
        if (!personal.has(v)) throw new Error(`${e.nombre}: ese empleado del ERP no existe.`);
        if (usados.has(v)) throw new Error(`${e.nombre}: ese empleado del ERP ya está elegido para otra ficha.`);
        usados.add(v);
        ids[Number(e.id)] = v;
      } else ids[Number(e.id)] = null;
    }
    const filas = await copiarFilas(db, exp, { enlaces: ids });
    const fallas = await controlar(db);
    if (fallas.length) throw new ImportacionNoCuadra(fallas);
    return { filas, nuevos };
  });
}

/** No se compara: el empleado de la caja de cada ficha y sus pagos de sueldo de la caja (solo el ERP) y quién mira (lo suma 'list'; el archivo no lo trae). */
const NO_COMPARAR = new Set(['personalId', 'yo', 'secciones', 'pagosCaja']);

type MarcaFeriado = { fecha: string; feriadoId: number; empId: number };
/**
 * 'list' de la app, listo para comparar: sus feriadoTrab vienen ordenados solo por fecha (entre los del mismo día, MySQL
 * los da en cualquier orden; la app siempre los filtra por persona o por feriado) y los del ERP por fecha, feriado y
 * empleado: se ordenan igual antes de comparar.
 */
export function listParaComparar(list: unknown): unknown {
  const l = list as { feriadoTrab?: MarcaFeriado[] };
  if (!Array.isArray(l?.feriadoTrab)) return list;
  return { ...l, feriadoTrab: [...l.feriadoTrab].sort((a, b) => a.fecha.localeCompare(b.fecha) || a.feriadoId - b.feriadoId || a.empId - b.empId) };
}

/** Diferencias entre dos valores JSON (números con tolerancia de medio centavo), hasta 20. */
export function diferencias(a: unknown, b: unknown, ruta = '', out: string[] = []): string[] {
  if (out.length >= 20) return out;
  if (typeof a === 'number' && typeof b === 'number') { if (Math.abs(a - b) > 0.005) out.push(`${ruta}: ${a} ≠ ${b}`); return out; }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (a !== b) out.push(`${ruta}: ${JSON.stringify(a)?.slice(0, 80)} ≠ ${JSON.stringify(b)?.slice(0, 80)}`);
    return out;
  }
  for (const k of new Set([...Object.keys(a as object), ...Object.keys(b as object)])) if (!NO_COMPARAR.has(k))
    diferencias((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], ruta ? `${ruta}.${k}` : k, out);
  return out;
}
