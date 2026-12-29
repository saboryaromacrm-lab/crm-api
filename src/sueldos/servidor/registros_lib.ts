// REGISTROS — locales, francos, reemplazos y vacaciones (registros_lib.php de la app de sueldos, línea por línea).
// Reglas compartidas por las tres APIs (dueño, planilla y registros). Nada de acá devuelve montos: días y horas.
// Las funciones con base reciben el Ctx del pedido (ctx.db: la base, o la de la transacción en curso).
// fer_migrar_bolsa no está: era una migración de una sola vez de la app (ensure_schema), no hace falta en el ERP.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Ctx, idemYa, idemReservar, asistenciaMarcar, asistenciaNormalizar } from './base';
import { fechaValida, intval, floatval, isNumeric, round, empty, trim, mbSubstr, aFecha, isoDe, diaSemana, diaSemanaN, finDeMes, finMesDe } from './php';

export { fechaValida, idemYa, idemReservar, asistenciaMarcar, asistenciaNormalizar };

export const TIPOS_CON_FRANCOS = ['mensual', 'semanal', 'porhora'];             // pueden tener francos y vacaciones
export const TIPOS_REEMPLAZO = ['mensual', 'semanal', 'porhora', 'refuerzo'];   // pueden cubrir a otro
export const TIPOS_FERIADO = ['mensual', 'semanal', 'porhora', 'refuerzo'];     // se les paga el feriado trabajado

/** 1 franco = 1 TURNO = medio día = 4,5 hs. */
export const HORAS_FRANCO = 4.5;

type Fila = Record<string, any>;

/** Francos que gasta UN turno marcado: 1 con horario cortado; 2 si trabaja de corrido. */
export const francosPorFranja = (e: Fila) => 2 / empFranjas(e);

/* ---------- Texto como lo compara/ordena MySQL (utf8mb4_0900_ai_ci: sin mayúsculas ni tildes) ---------- */
/** Clave de comparación de MySQL para un texto. */
export const claveMysql = (s: unknown) => String(s ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
/** Ordena (estable) como ORDER BY de MySQL: los textos sin mayúsculas ni tildes, los números como números. */
export function ordenarMysql<T>(filas: T[], ...claves: ((x: T) => unknown)[]): T[] {
  const k = (v: unknown) => (typeof v === 'number' ? v : claveMysql(v));
  const cmp = (a: any, b: any) => (a < b ? -1 : a > b ? 1 : 0);
  return filas.map((x, i) => ({ x, i, k: claves.map((f) => k(f(x))) }))
    .sort((a, b) => { for (let j = 0; j < a.k.length; j++) { const c = cmp(a.k[j], b.k[j]); if (c) return c; } return a.i - b.i; })
    .map((o) => o.x);
}

/* ---------- Funciones PURAS ---------- */

/** Horas entre dos horarios "HH:MM". Cruza medianoche. 0 si falta alguno. */
export function horasEntre(d: string, h: string): number {
  const a = /^(\d{2}):(\d{2})$/.exec(d), b = /^(\d{2}):(\d{2})$/.exec(h);
  if (!a || !b) return 0;
  let m = (intval(b[1]) * 60 + intval(b[2])) - (intval(a[1]) * 60 + intval(a[2]));
  if (m < 0) m += 24 * 60;
  return round(m / 60, 2);
}

/** Cantidad de franjas de un empleado: 2 si tiene horario cortado. */
export const empFranjas = (e: Fila) => ((e.hora_desde2 ?? '') !== '' && (e.hora_hasta2 ?? '') !== '' ? 2 : 1);

/** Horas de un turno según su ficha. franja 0 = el día entero (todas). */
export function horasTurnoEmp(e: Fila, franja: number): number {
  const h1 = horasEntre(String(e.hora_desde ?? ''), String(e.hora_hasta ?? ''));
  const h2 = empFranjas(e) === 2 ? horasEntre(String(e.hora_desde2), String(e.hora_hasta2)) : 0;
  if (franja === 1) return h1;
  if (franja === 2) return h2;
  return round(h1 + h2, 2);
}

/** Días que TRABAJA alguien en un período (lunes en adelante según sus días por semana; el domingo nunca).
 *  $fin: si está dado de baja, no después de esa fecha. */
export function diasLaborables(desde: string, hasta: string, diasSemana: number, fin: string | null = null): string[] {
  const n = diasSemana >= 1 && diasSemana <= 6 ? diasSemana : 6;
  if (!fechaValida(desde) || !fechaValida(hasta)) return [];
  const d = aFecha(desde), h = aFecha(hasta);
  const out: string[] = [];
  for (; d <= h; d.setUTCDate(d.getUTCDate() + 1)) {
    const iso = isoDe(d);
    const w = diaSemanaN(iso);                  // 1 = lunes … 7 = domingo
    if (w === 7 || w > n) continue;
    if (fin && iso > fin) break;
    out.push(iso);
  }
  return out;
}

/** ¿Entra un franco más en el cupo del mes? (cupo en francos = turnos) */
export function cupoAlcanza(cupo: number, franjas: number, marcados: number, nuevas: number): boolean {
  const valor = 2 / Math.max(1, franjas);
  return (marcados + nuevas) * valor <= cupo + 1e-9;
}

export type Credito = { fecha: string; nombre?: string; credito?: number; usado?: number; queda: number };
/** FRANCOS POR FERIADO TRABAJADO: el id del feriado más viejo (antes de $fecha) con lugar, o 0. Actualiza $extra. */
export function ferElegir(creditos: Map<number, Credito>, fecha: string, valor: number, extra: Record<number, number>): number {
  for (const [fid, c] of creditos) {
    if (c.fecha >= fecha) continue;                       // solo después del feriado
    if (floatval(c.queda) - (extra[fid] ?? 0) + 1e-9 >= valor) {
      extra[fid] = round((extra[fid] ?? 0) + valor, 2);
      return intval(fid);
    }
  }
  return 0;
}

/** SUGERENCIA de francos por un feriado compensado: día entero 2, medio día 1. */
export function francosDeHoras(horas: number, horasDia = 0): number {
  return Math.max(1, Math.min(2, Math.trunc(round(horas / (horasDia > 0 ? horasDia / 2 : HORAS_FRANCO)))));
}

/** Minutos de un turno (desde-hasta). Si termina antes de empezar, cruza la medianoche. */
export function turnoRango(d: string, h: string): [number, number] {
  const a = intval(d.slice(0, 2)) * 60 + intval(d.slice(3, 5));
  let b = intval(h.slice(0, 2)) * 60 + intval(h.slice(3, 5));
  if (b <= a) b += 1440;
  return [a, b];
}
/** ¿Se puede guardar este turno de refuerzo? '' o el motivo. */
export function turnoProblema(desde: string, hasta: string, cruza: boolean, existentes: Fila[]): string {
  const hh = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!hh.test(desde) || !hh.test(hasta)) return 'hora_invalida';
  if (desde === hasta) return 'turno_vacio';
  if (hasta < desde && !cruza) return 'turno_cruza';
  const [a, b] = turnoRango(desde, hasta);
  if (b - a > 16 * 60) return 'turno_largo';
  for (const t of existentes) {
    const [x, y] = turnoRango(String(t.desde ?? ''), String(t.hasta ?? ''));
    if (a < y && x < b) return 'turno_superpuesto';
  }
  return '';
}

/** Año al que cuentan unas vacaciones si no se dice: enero a abril → el anterior. */
export function vacPeriodoRegla(desde: string): number {
  const y = intval(desde.slice(0, 4));
  return intval(desde.slice(5, 7)) <= 4 ? y - 1 : y;
}
/** El mismo período en SQL (COALESCE(periodo, …) de la app). */
export const SQL_PERIODO = 'COALESCE(periodo, CASE WHEN EXTRACT(MONTH FROM desde) <= 4 THEN EXTRACT(YEAR FROM desde)::int - 1 ELSE EXTRACT(YEAR FROM desde)::int END)';

/* ---------- Con base ---------- */

/** Una fecha imposible que deja pasar la planilla (30/02, mes 13): MySQL la compara igual contra una columna DATE con
 *  <, <=, =…, sin error (como texto aaaa-mm-dd); Postgres cortaría. Con una así, la columna se compara como texto.
 *  Ojo: un BETWEEN con un borde imposible, en cambio, en MySQL no trae nada (ver fechasOk). */
export const col = (c: string, fecha: string) => (fechaValida(fecha) ? c : `${c}::text`);
/** ¿Los dos bordes de un BETWEEN son fechas reales? Si no, en MySQL el BETWEEN no trae ninguna fila. */
export const fechasOk = (desde: string, hasta: string) => fechaValida(desde) && fechaValida(hasta);

/** json_encode de la app para comparar historiales: lo numérico va como float y null/'' como el entero 0 (no son iguales). */
function jsonVig(v: any[]): string {
  return '[' + v.map((x) => (isNumeric(x) ? 'f' + round(floatval(x), 2) : x === null || x === undefined || x === '' ? 'i0' : JSON.stringify(x))).join(',') + ']';
}
/** ¿Un historial con fecha cambia lo que regía en algún mes CERRADO? Índice (anio*12+mes) del primero, o null. */
export function histCambiaCerrado(viejo: any[][], nuevo: any[][], cerrados: number[], baseViejo: any[] | null = null, baseNuevo: any[] | null = null): number | null {
  const vig = (filas: any[][], idx: number, base: any[] | null) => {
    let v = base;
    for (const f of filas) { if (intval(f[0]) * 12 + intval(f[1]) <= idx) v = f.slice(2); }
    return v === null ? null : jsonVig(v);
  };
  for (const idx of [...cerrados].sort((a, b) => a - b)) if (vig(viejo, idx, baseViejo) !== vig(nuevo, idx, baseNuevo)) return idx;
  return null;
}
/** ETAPAS DEL ACUERDO contra meses cerrados: índice del primer mes cerrado que cambia, o null. */
export function acuerdoCambiaCerrado(viejo: any[][], nuevo: any[][], cerrados: number[], base: any[]): number | null {
  const norm = (r: any[]) => [r[0], r[0] === 'semanal' ? round(floatval(r[1]), 2) : 0, round(floatval(r[2]), 2)];
  const mes = (filas: any[][], d1: string, d2: string) => {
    let v: any[] | null = filas.length ? filas[0] : null;
    for (const f of filas) { if (f[0] <= d1) v = f; }
    const adentro = filas.filter((f) => f[0] > d1 && f[0] <= d2);
    return JSON.stringify([norm(v === null ? base : v.slice(1)), adentro.map((f) => [f[0], ...norm(f.slice(1))])]);
  };
  for (const idx of [...cerrados].sort((a, b) => a - b)) {
    const a = Math.floor(idx / 12), m = (idx % 12) + 1;
    const d1 = `${String(a).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`;
    const d2 = finDeMes(a, m);
    if (mes(viejo, d1, d2) !== mes(nuevo, d1, d2)) return idx;
  }
  return null;
}
/** Tipo de acuerdo que regía ese día (etapas); sin etapas, el de la ficha. Antes de la primera rige la primera. */
export async function acuerdoTipoEn(ctx: Ctx, emp: number, fecha: string, tipoFicha: string): Promise<string> {
  try {
    let t = await ctx.db.fila<Fila>('SELECT tipo FROM sue_emp_acuerdo WHERE emp_id = ? AND desde <= ? ORDER BY desde DESC LIMIT 1', emp, fecha);
    if (!t) t = await ctx.db.fila<Fila>('SELECT tipo FROM sue_emp_acuerdo WHERE emp_id = ? ORDER BY desde LIMIT 1', emp);
    return !t ? tipoFicha : String(t.tipo);
  } catch { return tipoFicha; }
}
/** Meses cerrados como índices anio*12+mes. */
export async function mesesCerrados(ctx: Ctx): Promise<number[]> {
  try { return (await ctx.db.filas<Fila>('SELECT anio, mes FROM sue_cierres')).map((c) => intval(c.anio) * 12 + intval(c.mes)); }
  catch { return []; }
}

/** Créditos por feriado de un empleado, en orden de fecha: fid => {fecha, nombre, credito, usado, queda} (en francos). */
export async function ferCreditos(ctx: Ctx, e: Fila): Promise<Map<number, Required<Credito>>> {
  let rows: Fila[]; const usos: Record<number, number> = {};
  try {
    rows = await ctx.db.filas<Fila>(`SELECT f.id, f.fecha, f.nombre, fe.francos FROM sue_feriado_emp fe JOIN sue_feriados f ON f.id = fe.feriado_id
        WHERE fe.emp_id = ? AND fe.modo IN ('franco', 'ambos') AND f.tipo = 'feriado' AND fe.francos > 0 ORDER BY f.fecha, f.id`, intval(e.id));
    if (!rows.length) return new Map();
    for (const u of await ctx.db.filas<Fila>('SELECT fer_id, COUNT(*) AS n FROM sue_asistencias WHERE emp_id = ? AND franco = 1 AND fer_id IS NOT NULL GROUP BY fer_id', intval(e.id)))
      usos[intval(u.fer_id)] = intval(u.n);
  } catch { return new Map(); }
  const valor = francosPorFranja(e);
  const out = new Map<number, Required<Credito>>();
  for (const r of rows) {
    const usado = round(intval(usos[intval(r.id)] ?? 0) * valor, 2);
    out.set(intval(r.id), { fecha: r.fecha, nombre: r.nombre, credito: floatval(r.francos), usado, queda: round(Math.max(0, floatval(r.francos) - usado), 2) });
  }
  return out;
}
/** Para las pantallas: empId => [{id, fecha, nombre, credito, usado, queda}], solo quien tiene alguno. */
export async function compResumen(ctx: Ctx, emps: Fila[]): Promise<Record<number, any[]>> {
  const out: Record<number, any[]> = {};
  for (const e of emps) {
    const c = await ferCreditos(ctx, e);
    for (const [fid, x] of c) (out[intval(e.id)] ||= []).push({ id: fid, ...x });
  }
  return out;
}
/** Francos puestos por un feriado (de una persona, o de todas). */
export async function ferFrancosPuestos(ctx: Ctx, fid: number, emp = 0): Promise<Fila[]> {
  const sql = 'SELECT emp_id, fecha, franja FROM sue_asistencias WHERE fer_id = ? AND franco = 1' + (emp ? ' AND emp_id = ?' : '') + ' ORDER BY fecha DESC, franja DESC';
  return emp ? ctx.db.filas<Fila>(sql, fid, emp) : ctx.db.filas<Fila>(sql, fid);
}
/** Saca del mapa esos francos (y sus reemplazos). Llamar dentro de una transacción. */
export async function ferQuitarFrancos(ctx: Ctx, filas: Fila[]): Promise<void> {
  for (const r of filas) {
    await ctx.db.ejecutar('DELETE FROM sue_asistencias WHERE emp_id = ? AND fecha = ? AND franja = ? AND franco = 1', intval(r.emp_id), r.fecha, intval(r.franja));
    await reemplazosLimpiarFranco(ctx, intval(r.emp_id), r.fecha, intval(r.franja));
  }
}
/** Al dar (o agrandar) el franco de un feriado: los francos comunes que se pasaban del cupo de su mes, DESPUÉS del
 *  feriado y en meses abiertos, se cubren con él, los más viejos primero. Devuelve las fechas cubiertas. */
export async function ferCubrirExcesos(ctx: Ctx, e: Fila, fid: number, ferFecha: string): Promise<string[]> {
  const c = (await ferCreditos(ctx, e)).get(fid) ?? null;
  if (!c || c.queda <= 0) return [];
  const valor = francosPorFranja(e);
  const entran = Math.floor(floatval(e.francos_mes) / valor + 1e-9);
  let queda = floatval(c.queda);
  const porMes = new Map<string, Fila[]>();
  for (const r of await ctx.db.filas<Fila>('SELECT fecha, franja FROM sue_asistencias WHERE emp_id = ? AND franco = 1 AND fer_id IS NULL AND fecha > ? ORDER BY fecha, franja', intval(e.id), ferFecha)) {
    const m = String(r.fecha).slice(0, 7);
    if (!porMes.has(m)) porMes.set(m, []);
    porMes.get(m)!.push(r);
  }
  const out: string[] = [];
  for (const [mes, lista] of porMes) {
    if (await ctx.fechaCerrada(mes + '-01')) continue;
    // Lo común del mes cuenta desde el día 1 (aunque el feriado caiga a mitad de mes)
    const antes = mes === ferFecha.slice(0, 7)
      ? intval(await ctx.db.columna('SELECT COUNT(*) FROM sue_asistencias WHERE emp_id = ? AND franco = 1 AND fer_id IS NULL AND fecha >= ? AND fecha <= ?', intval(e.id), mes + '-01', ferFecha))
      : 0;
    for (const r of lista.slice(Math.max(0, entran - antes))) {
      if (queda + 1e-9 < valor) return out;
      await ctx.db.ejecutar('UPDATE sue_asistencias SET fer_id = ? WHERE emp_id = ? AND fecha = ? AND franja = ? AND franco = 1', fid, intval(e.id), r.fecha, intval(r.franja));
      queda = round(queda - valor, 2);
      out.push(r.fecha);
    }
  }
  return out;
}
/** "02/06 tarde, 15/06" — para avisos. */
export function ferFrancosTxt(filas: Fila[], nf: number): string {
  return [...filas].reverse().map((r) => String(r.fecha).slice(8, 10) + '/' + String(r.fecha).slice(5, 7)
    + (nf === 2 ? (intval(r.franja) === 1 ? ' mañana' : ' tarde') : '')).join(', ');
}
/** Feriado (tipo 'feriado' o 'no_laborable') de una fecha, o null. */
export async function feriadoEn(ctx: Ctx, fecha: string): Promise<Fila | null> {
  if (!fechaValida(fecha)) return null;                // MySQL corta con una fecha imposible: la app atrapa el error
  try { return await ctx.db.fila<Fila>('SELECT id, fecha, nombre, tipo FROM sue_feriados WHERE fecha = ?', fecha); }
  catch { return null; }
}
/** Feriados de un rango, para mostrar: [{fecha, nombre, tipo}, …]. */
export async function feriadosRango(ctx: Ctx, desde: string, hasta: string): Promise<Fila[]> {
  if (!fechasOk(desde, hasta)) return [];
  try { return await ctx.db.filas<Fila>('SELECT fecha, nombre, tipo FROM sue_feriados WHERE fecha BETWEEN ? AND ? ORDER BY fecha', desde, hasta); }
  catch { return []; }
}

/** Ficha mínima de un empleado (sin plata). null si no existe. */
export async function empBasico(ctx: Ctx, id: number): Promise<Fila | null> {
  return ctx.db.fila<Fila>(`SELECT id, nombre, tipo, activo, fecha_cierre, hora_desde, hora_hasta, hora_desde2, hora_hasta2,
      dias_semana, francos_mes FROM sue_empleados WHERE id = ?`, id);
}
/** ¿Trabaja (todavía) ese día? Activo, o dado de baja después de esa fecha. */
export function empVigente(e: Fila, fecha: string): boolean {
  if (intval(e.activo) === 1) return true;
  return !empty(e.fecha_cierre) && fecha <= e.fecha_cierre;
}
/** Vacaciones que tocan ese día (o null). */
export async function vacacionEn(ctx: Ctx, empId: number, fecha: string): Promise<Fila | null> {
  return ctx.db.fila<Fila>(`SELECT id, desde, hasta FROM sue_vacaciones WHERE emp_id = ? AND ${col('desde', fecha)} <= ? AND ${col('hasta', fecha)} >= ?
      ORDER BY id LIMIT 1`, empId, fecha, fecha);
}
/** Franjas con franco marcado ese día: [1], [2], [1,2] o []. */
export async function francosDelDia(ctx: Ctx, empId: number, fecha: string): Promise<number[]> {
  return (await ctx.db.filas<Fila>(`SELECT franja FROM sue_asistencias WHERE emp_id = ? AND ${col('fecha', fecha)} = ? AND franco = 1 ORDER BY franja`, empId, fecha)).map((r) => intval(r.franja));
}
/** Local de un empleado en una fecha (id o null). */
export async function localEn(ctx: Ctx, empId: number, fecha: string): Promise<number | null> {
  const v = await ctx.db.columna('SELECT local_id FROM sue_emp_local WHERE emp_id = ? AND desde <= ? ORDER BY desde DESC LIMIT 1', empId, fecha);
  return v === null || v === undefined ? null : intval(v);
}
/** Si ese día cubre a alguien, el nombre de a quién (o null). */
export async function cubreA(ctx: Ctx, empId: number, fecha: string): Promise<string | null> {
  const r = await ctx.db.fila<Fila>(`SELECT e.nombre FROM sue_reemplazos r JOIN sue_empleados e ON e.id = r.ausente_id
      WHERE r.reemplazo_id = ? AND ${col('r.fecha', fecha)} = ? ORDER BY r.id LIMIT 1`, empId, fecha);
  return r ? String(r.nombre ?? '') : null;
}

/** ¿Se puede marcar franco en esas franjas ([1] / [2] / [1,2])? '' o el motivo. En `tags` deja, por franja, de qué
 *  feriado sale (0 = del cupo del mes de su ficha). */
export async function francoPermitido(ctx: Ctx, e: Fila, fecha: string, franjas: number[], tags: Record<number, number> = {}): Promise<string> {
  for (const k of Object.keys(tags)) delete tags[k as any];
  if (!TIPOS_CON_FRANCOS.includes(e.tipo)) return 'tipo_sin_francos';
  if (diaSemana(fecha) === 0) return 'franco_domingo';
  if (await vacacionEn(ctx, intval(e.id), fecha)) return 'de_vacaciones';
  if ((await cubreA(ctx, intval(e.id), fecha)) !== null) return 'cubre_ese_dia';
  // Cupo del mes de la ficha: solo los francos comunes (los de feriado no lo gastan)
  const mes = fecha.slice(0, 7);
  let comunes = 0;
  for (const r of await ctx.db.filas<Fila>('SELECT fecha, franja, fer_id FROM sue_asistencias WHERE emp_id = ? AND franco = 1 AND fecha BETWEEN ? AND ?',
    intval(e.id), mes + '-01', finMesDe(mes + '-01'))) {
    if (r.fecha === fecha && franjas.includes(intval(r.franja))) continue;   // las que se pisan
    if (empty(r.fer_id)) comunes++;
  }
  const valor = francosPorFranja(e);
  const cupo = floatval(e.francos_mes);
  let creds: Map<number, Credito> | null = null; const extra: Record<number, number> = {};
  for (const fr of franjas) {
    if ((comunes + 1) * valor <= cupo + 1e-9) { comunes++; tags[fr] = 0; continue; }
    if (creds === null) creds = await ferCreditos(ctx, e);       // se pasa del cupo: ¿tiene un feriado a favor?
    const fid = ferElegir(creds, fecha, valor, extra);
    if (!fid) return 'cupo_francos';
    tags[fr] = fid;
  }
  return '';
}

/** Se sacó un franco: el reemplazo de ese franco se borra. franja 0 = todo el día. */
export async function reemplazosLimpiarFranco(ctx: Ctx, empId: number, fecha: string, franja: number): Promise<void> {
  if (franja === 0) await ctx.db.ejecutar("DELETE FROM sue_reemplazos WHERE ausente_id = ? AND fecha = ? AND motivo = 'franco'", empId, fecha);
  else await ctx.db.ejecutar("DELETE FROM sue_reemplazos WHERE ausente_id = ? AND fecha = ? AND motivo = 'franco' AND franja IN (0, ?)", empId, fecha, franja);
}

/** Marcar un turno desde CUALQUIER planilla, con las reglas de Registros. '' o el código del error.
 *  `ferOut.v`: si quedó un franco nuevo, de qué feriado sale (0 = común). */
export async function asistenciaMarcarControlado(ctx: Ctx, empId: number, fecha: string, franja: number, estado: number,
  desde: string | null, hasta: string | null, ajuste: unknown, franco: number, ferOut: { v: number | null } = { v: null }): Promise<string> {
  const e = await empBasico(ctx, empId);
  if (!e) return 'empleado_invalido';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return 'fecha_invalida';
  if (await vacacionEn(ctx, empId, fecha)) return 'de_vacaciones';
  const fr = franja === 2 ? 2 : 1;
  const era = (await francosDelDia(ctx, empId, fecha)).includes(fr);
  let ferId: number | null = null;                 // null = el franco que ya estaba queda como estaba
  if (franco && !era) {
    const tags: Record<number, number> = {};
    const err = await francoPermitido(ctx, e, fecha, [fr], tags);
    if (err !== '') return err;
    ferId = ferOut.v = intval(tags[fr] ?? 0);      // > 0: sale de un feriado trabajado
  }
  const err = await asistenciaMarcar(ctx.db, empId, fecha, fr, estado, desde, hasta, ajuste, franco, ferId);
  if (err === '' && !franco) await reemplazosLimpiarFranco(ctx, empId, fecha, fr);
  return err;
}

/** ¿Puede $rep cubrir a $aus ese día? Tipo que trabaja por horas o sueldo, vigente, y que no esté él mismo de franco
 *  o de vacaciones. '' o el motivo. */
export async function reemplazanteOk(ctx: Ctx, aus: Fila, rep: Fila, fecha: string, franja = 0): Promise<string> {
  if (intval(rep.id) === intval(aus.id)) return 'mismo_empleado';
  if (!TIPOS_REEMPLAZO.includes(rep.tipo)) return 'tipo_no_reemplaza';
  if (!empVigente(rep, fecha)) return 'reemplazo_inactivo';
  if (await vacacionEn(ctx, intval(rep.id), fecha)) return 'reemplazo_de_vacaciones';
  if ((await francosDelDia(ctx, intval(rep.id), fecha)).length) return 'reemplazo_de_franco';
  // No puede cubrir a DOS personas en el mismo turno. Sí la mañana de uno y la tarde de otro.
  for (const r of await ctx.db.filas<Fila>('SELECT franja FROM sue_reemplazos WHERE reemplazo_id = ? AND fecha = ? AND ausente_id <> ?', intval(rep.id), fecha, intval(aus.id))) {
    const f = intval(r.franja);
    if (f === 0 || franja === 0 || f === franja) return 'ya_cubre';
  }
  return '';
}

/** ¿Ese período tiene sentido para unas vacaciones que empiezan en $desde? (2 años de atraso, 1 de adelanto) */
export function vacPeriodoValido(periodo: number, desde: string): boolean {
  const y = intval(desde.slice(0, 4));
  return periodo >= y - 2 && periodo <= y + 1;
}
/** TOPE de vacaciones: null si entra, o el error con lo que le queda. */
export function vacTopeProblema(corr: number | null, tomados: number, dias: number, periodo: number): Record<string, any> | null {
  if (corr === null) return { error: 'sin_corresponden', periodo,
    detalle: `Primero hay que poner en la ficha del empleado cuántos días de vacaciones le corresponden en ${periodo}.` };
  const quedan = corr - tomados;
  if (dias > quedan) return { error: 'excede_corresponden', periodo, corresponden: corr, tomados, quedan: Math.max(0, quedan),
    detalle: `En ${periodo} le corresponden ${corr} días y ya tiene ${tomados} cargados: le ` + (quedan === 1 ? 'queda 1' : 'quedan ' + Math.max(0, quedan)) + `, y estas son ${dias}.` };
  return null;
}
/** Le corresponden / ya tomó en ese período. `bloquear`: dentro de una transacción, traba el renglón del tope. */
export async function vacSaldo(ctx: Ctx, emp: number, periodo: number, excluirId = 0, bloquear = false): Promise<{ corr: number | null; tomados: number }> {
  const c = await ctx.db.fila<Fila>('SELECT dias FROM sue_vac_corresponden WHERE emp_id = ? AND periodo = ?' + (bloquear ? ' FOR UPDATE' : ''), emp, periodo);
  let tomados = intval(await ctx.db.columna(`SELECT COALESCE(SUM(dias), 0) FROM sue_vacaciones WHERE emp_id = ? AND id <> ? AND ${SQL_PERIODO} = ?`, emp, excluirId, periodo));
  // + lo cargado a mano en la ficha (ya tomado, sin fechas)
  tomados += intval(await ctx.db.columna('SELECT COALESCE(SUM(dias), 0) FROM sue_vac_manual WHERE emp_id = ? AND periodo = ?', emp, periodo));
  return { corr: c ? intval(c.dias) : null, tomados };
}

/** Crea un período de vacaciones (mismas reglas para el dueño y la encargada). Los francos marcados adentro se quitan.
 *  {ok, id, dias, francosQuitados} o {error…}. Usa la transacción del que llama, si hay. */
export async function vacacionCrear(ctx: Ctx, emp: number, desde: string, hasta: string, nota: string, periodo: number | null = null): Promise<Record<string, any>> {
  const e = await empBasico(ctx, emp);
  if (!e) return { error: 'empleado_inexistente' };
  if (!TIPOS_CON_FRANCOS.includes(e.tipo)) return { error: 'tipo_sin_vacaciones' };
  if (!fechaValida(desde) || !fechaValida(hasta)) return { error: 'fecha_invalida' };
  if (hasta < desde) return { error: 'hasta_antes' };
  const dias = Math.round((aFecha(hasta).getTime() - aFecha(desde).getTime()) / 86_400_000) + 1;
  if (dias > 60) return { error: 'demasiados_dias' };
  if (periodo === null) periodo = vacPeriodoRegla(desde);
  if (!vacPeriodoValido(periodo, desde)) return { error: 'periodo_invalido' };
  if (await ctx.rangoCerrado(desde, hasta)) return { error: 'mes_cerrado', detalle: 'Ese mes está cerrado. Para cambiarlo, hay que reabrirlo desde la Liq. mensual.' };
  if (intval(await ctx.db.columna('SELECT COUNT(*) FROM sue_vacaciones WHERE emp_id = ? AND desde <= ? AND hasta >= ?', emp, hasta, desde))) return { error: 'se_pisa' };
  // Si en esos días CUBRE a alguien, primero hay que cambiar ese reemplazo
  if (intval(await ctx.db.columna('SELECT COUNT(*) FROM sue_reemplazos WHERE reemplazo_id = ? AND fecha BETWEEN ? AND ?', emp, desde, hasta))) return { error: 'cubre_en_esos_dias' };
  // Un feriado TRABAJADO en esos días: estar de vacaciones y cobrarlo doble no va
  if (intval(await ctx.db.columna('SELECT COUNT(*) FROM sue_feriado_emp fe JOIN sue_feriados f ON f.id = fe.feriado_id WHERE fe.emp_id = ? AND f.fecha BETWEEN ? AND ?', emp, desde, hasta)))
    return { error: 'feriado_trabajado_en_esos_dias' };
  const per = periodo;
  const cuerpo = async (): Promise<Record<string, any>> => {
    const s = await vacSaldo(ctx, emp, per, 0, true);       // el tope, trabado hasta terminar
    const p = vacTopeProblema(s.corr, s.tomados, dias, per);
    if (p) return p;
    const id = await ctx.db.insertar('INSERT INTO sue_vacaciones (emp_id, desde, hasta, dias, nota, periodo) VALUES (?,?,?,?,?,?)', emp, desde, hasta, dias, mbSubstr(trim(nota), 0, 160), per);
    const quitados = intval(await ctx.db.columna('SELECT COUNT(*) FROM sue_asistencias WHERE emp_id = ? AND franco = 1 AND fecha BETWEEN ? AND ?', emp, desde, hasta));
    await ctx.db.ejecutar('DELETE FROM sue_asistencias WHERE emp_id = ? AND franco = 1 AND fecha BETWEEN ? AND ?', emp, desde, hasta);
    await ctx.db.ejecutar("DELETE FROM sue_reemplazos WHERE ausente_id = ? AND motivo = 'franco' AND fecha BETWEEN ? AND ?", emp, desde, hasta);
    return { ok: true, id, dias, francosQuitados: quitados };
  };
  return ctx.enTx ? cuerpo() : ctx.tx(cuerpo);       // si ya hay una (la del que llama), se usa esa
}

/** Borra unas vacaciones y sus reemplazos. */
export async function vacacionBorrar(ctx: Ctx, id: number): Promise<Record<string, any>> {
  const row = await ctx.db.fila<Fila>('SELECT id, emp_id, desde, hasta, dias FROM sue_vacaciones WHERE id = ?', id);
  if (!row) return { ok: true };
  if (await ctx.rangoCerrado(row.desde, row.hasta)) return { error: 'mes_cerrado', detalle: 'Ese mes está cerrado. Para cambiarlo, hay que reabrirlo desde la Liq. mensual.' };
  await ctx.tx(async () => {
    await ctx.db.ejecutar('DELETE FROM sue_reemplazos WHERE vac_id = ?', id);
    await ctx.db.ejecutar('DELETE FROM sue_vacaciones WHERE id = ?', id);
  });
  return { ok: true, borrado: row };
}

/** Arma los reemplazos día por día de unas vacaciones con el "reemplazo de todo el período". No toca lo puesto a mano
 *  ni lo de un mes cerrado. {dias, sinCubrir: [fechas]}.
 *  SIN horas extra (29/12/2026, pedido del dueño): el que cubre solo rota. Si un día corresponde pagarlas, se tilda
 *  en ese día (acción `reemplazo`). */
export async function vacRegenerar(ctx: Ctx, vacId: number): Promise<{ dias: number; sinCubrir: string[] }> {
  const v = await ctx.db.fila<Fila>('SELECT id, emp_id, desde, hasta, reemplazo_id FROM sue_vacaciones WHERE id = ?', vacId);
  if (!v) return { dias: 0, sinCubrir: [] };
  const aus = await empBasico(ctx, intval(v.emp_id));
  const fin = aus && intval(aus.activo) === 0 && !empty(aus.fecha_cierre) ? aus.fecha_cierre : null;
  const dias = aus ? diasLaborables(v.desde, v.hasta, intval(aus.dias_semana), fin) : [];
  const rep = v.reemplazo_id ? await empBasico(ctx, intval(v.reemplazo_id)) : null;
  const horas = aus ? horasTurnoEmp(aus, 0) : 0;

  const quedan = new Set<string>();             // no se tocan: lo puesto a mano y lo de un mes cerrado
  for (const r of await ctx.db.filas<Fila>('SELECT id, fecha, manual FROM sue_reemplazos WHERE vac_id = ? ORDER BY id', vacId)) {
    if (intval(r.manual) === 1 || (await ctx.fechaCerrada(r.fecha))) { quedan.add(r.fecha); continue; }
    await ctx.db.ejecutar('DELETE FROM sue_reemplazos WHERE id = ?', intval(r.id));   // se rehace todo lo automático
  }
  const sinCubrir: string[] = [];
  for (const f of dias) {
    if (quedan.has(f) || (await ctx.fechaCerrada(f))) continue;
    if (!rep) { sinCubrir.push(f); continue; }
    if ((await reemplazanteOk(ctx, aus!, rep, f, 0)) !== '') { sinCubrir.push(f); continue; }
    await ctx.db.ejecutar(`INSERT INTO sue_reemplazos (fecha, franja, ausente_id, reemplazo_id, motivo, vac_id, manual, horas, extra, local_id)
        VALUES (?, 0, ?, ?, 'vacaciones', ?, 0, ?, 0, ?)`, f, intval(aus!.id), intval(rep.id), vacId, horas, await localEn(ctx, intval(aus!.id), f));
  }
  return { dias: dias.length, sinCubrir };
}

/** Error de un catch como texto ($ex->getMessage()). */
export const mensaje = (e: unknown) => (e instanceof Error ? e.message : String(e));
