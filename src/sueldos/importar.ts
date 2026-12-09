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

export type Persona = { id: number; nombre: string; activo: boolean };
export type Propuesta = {
  propuesto: number | 'nuevo';
  /** adelantos: sus adelantos de la caja fueron a esa persona · nombre: se llama igual · parecido: hay que mirarlo · nuevo: no hay nadie */
  por: 'adelantos' | 'nombre' | 'parecido' | 'nuevo';
  detalle: string;
};

/** El nombre para comparar: sin tildes ni mayúsculas, y sin lo que va entre paréntesis («Agustin (Admin)» → «agustin»). */
const nombreBase = (s: unknown) => norm(String(s ?? '').replace(/\([^)]*\)/g, ' '));

/**
 * A QUIÉN DEL PERSONAL DEL ERP VA CADA FICHA (9/12/2026, pedido del dueño: «mapear los empleados de acá con los que
 * exporta la app»). En orden de seguridad:
 *  1. por sus ADELANTOS: los que la app trajo de la caja del ERP guardan de dónde vinieron (`ext_id` «caja-114»,
 *     «cashflow-296») y ese movimiento dice a qué persona fue. Es un dato, no un parecido.
 *  2. por NOMBRE igual (sin tildes, mayúsculas ni lo que va entre paréntesis);
 *  3. PARECIDO: el nombre de la ficha está dentro del de una sola persona («Sonia luz» → «Sonia Luz Gómez»), o el
 *     primer nombre coincide con uno solo. Se propone, pero se marca para mirarlo;
 *  4. si no hay nadie, se crea.
 * Una persona va a una sola ficha: la primera que la reclama por un dato más seguro se la queda.
 * `adelantosDe`: ficha → (persona → cuántos de sus adelantos fueron a ella).
 */
export function proponerEnlaces(fichas: { id: number; nombre: string }[], personal: Persona[],
  adelantosDe: Map<number, Map<number, number>>): Map<number, Propuesta> {
  const r = new Map<number, Propuesta>();
  const usados = new Set<number>();
  const quien = new Map(personal.map((p) => [p.id, p]));
  const libres = () => personal.filter((p) => !usados.has(p.id)).sort((a, b) => Number(b.activo) - Number(a.activo));
  const poner = (f: { id: number }, id: number | 'nuevo', por: Propuesta['por'], detalle: string) => {
    r.set(f.id, { propuesto: id, por, detalle });
    if (typeof id === 'number') usados.add(id);
  };
  for (const f of fichas) {
    const conteo = [...(adelantosDe.get(f.id) ?? new Map()).entries()].filter(([id]) => quien.has(id)).sort((a, b) => b[1] - a[1]);
    if (!conteo.length || usados.has(conteo[0][0])) continue;
    const [id, n] = conteo[0];
    const otros = conteo.slice(1).map(([o, k]) => `${quien.get(o)!.nombre} (${k})`);
    poner(f, id, otros.length ? 'parecido' : 'adelantos', `${n} adelanto${n === 1 ? '' : 's'} de la caja fueron a esta persona`
      + (otros.length ? `; otros a ${otros.join(', ')}: revisalo` : ''));
  }
  for (const f of fichas) {
    if (r.has(f.id)) continue;
    const p = libres().find((x) => nombreBase(x.nombre) === nombreBase(f.nombre));
    if (p) poner(f, p.id, 'nombre', 'Se llama igual');
  }
  for (const f of fichas) {
    if (r.has(f.id)) continue;
    const base = nombreBase(f.nombre);
    const palabras = base.split(' ').filter(Boolean);
    const contiene = libres().filter((x) => { const n = ` ${nombreBase(x.nombre)} `; return palabras.length > 0 && palabras.every((w) => n.includes(` ${w} `)); });
    const mismoPrimero = libres().filter((x) => nombreBase(x.nombre).split(' ')[0] === palabras[0]);
    const candidatos = contiene.length ? contiene : mismoPrimero;
    if (candidatos.length === 1) poner(f, candidatos[0].id, 'parecido', `Nombre parecido a «${candidatos[0].nombre}»: revisá que sea la misma persona`);
    else poner(f, 'nuevo', 'nuevo', candidatos.length > 1
      ? `Hay ${candidatos.length} parecidos (${candidatos.map((x) => x.nombre).join(', ')}): elegí cuál`
      : 'No está en el personal del ERP: se crea');
  }
  return r;
}

/** Los adelantos de la app que vinieron de la caja del ERP: a qué persona fue cada movimiento. ficha → persona → cuántos. */
async function adelantosPorFicha(db: Db, exp: Exportacion): Promise<Map<number, Map<number, number>>> {
  const deFicha = new Map<string, number>();
  for (const a of exp.tablas.adelantos ?? []) {
    const ext = String(a.ext_id ?? '');
    if (/^(caja|cashflow)-\d+$/.test(ext)) deFicha.set(ext, Number(a.emp_id));
  }
  const ids = (pre: string) => [...deFicha.keys()].filter((k) => k.startsWith(`${pre}-`)).map((k) => Number(k.slice(pre.length + 1)));
  const r = new Map<number, Map<number, number>>();
  if (!deFicha.size) return r;
  const filas = await db.filas<{ k: string; p: number }>(`SELECT 'caja-' || id AS k, personal_id AS p FROM caja_movimientos WHERE id = ANY(?::int[]) AND personal_id IS NOT NULL
    UNION ALL SELECT 'cashflow-' || id, personal_id FROM cashflow_movimientos WHERE id = ANY(?::int[]) AND personal_id IS NOT NULL`, ids('caja'), ids('cashflow'));
  for (const f of filas) {
    const ficha = deFicha.get(String(f.k));
    if (ficha === undefined) continue;
    const m = r.get(ficha) ?? new Map<number, number>();
    m.set(Number(f.p), (m.get(Number(f.p)) ?? 0) + 1);
    r.set(ficha, m);
  }
  return r;
}

/** Lo que trae el archivo y a quién del personal del ERP iría cada ficha (ver `proponerEnlaces`). No toca nada. */
export async function verImportacion(db: Db, exp: Exportacion) {
  const personal = await personalErp(db);
  const base = exp.tablas.empleados.map((e) => ({ id: Number(e.id), nombre: String(e.nombre), activo: Number(e.activo ?? 1) === 1 }));
  const propuestas = proponerEnlaces(base, personal, await adelantosPorFicha(db, exp));
  const fichas = base.map((f) => ({ ...f, ...propuestas.get(f.id)! }));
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
