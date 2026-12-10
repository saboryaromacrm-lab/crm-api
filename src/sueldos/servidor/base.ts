/**
 * LO COMÚN DEL SERVIDOR DE SUELDOS: copia de permisos.php, auth.php y las funciones compartidas de db.php y
 * registros_lib.php (idempotencia) de la app de sueldos. Cada pedido tiene su Ctx: quién es, qué mandó y la base
 * (la normal o la de una transacción). `ctx.out(...)` corta y responde, como out() en PHP.
 *
 * TRANSACCIONES: `await ctx.tx(async () => { ... })` = beginTransaction/commit. Un out() (o cualquier error) ADENTRO
 * deshace todo, igual que un rollBack + out() de la app. Si la app hace commit y DESPUÉS out(), acá se devuelve el
 * valor del callback y el out() va afuera.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Pool } from 'pg';
import { Db, enTransaccion } from '../db';
import { aFecha, diaSemana, fechaValida, intval, isNumeric, jsonPhp, mbSubstr, round } from './php';

/* ------------------------------------------------------------------ usuarios y permisos (permisos.php) */
export const NIVEL_NADA = 0, NIVEL_VER = 1, NIVEL_EDITAR = 2;
/** sección => [nombre, ¿necesita "ver montos"?, niveles posibles] */
export const SECCIONES: Record<string, [string, boolean, number[]]> = {
  empleados: ['Empleados (fichas)', false, [0, 1, 2]],
  liquidacion: ['Liq. mensual', true, [0, 1, 2]],
  semanal: ['Liq. semanal', true, [0, 1, 2]],
  adelantos: ['Adelantos', true, [0, 1, 2]],
  pagoslibres: ['Pagos libres y sueltos', false, [0, 1, 2]],
  refuerzos: ['Cargar turnos de refuerzo', false, [0, 2]],
  blanco: ['Sueldos en blanco (recibos PDF)', true, [0, 1, 2]],
  recibos: ['Recibos', true, [0, 1, 2]],
  resumen: ['Resumen', true, [0, 1, 2]],
  registros: ['Registros (locales, francos, vacaciones)', false, [0, 1, 2]],
  vacaciones: ['Vacaciones de la ficha (sin el resto de la ficha)', false, [0, 1, 2]],
  feriados: ['Feriados (quién trabajó)', false, [0, 1, 2]],
  planilla: ['Planilla de asistencias', false, [0, 1, 2]],
  aguinaldo: ['Aguinaldo', true, [0, 1, 2]],
  registro: ['Registro de cambios', true, [0, 1]],
};

/** El usuario de un pedido. En el ERP: `id` es el del usuario del ERP (0 = el dueño, el superadmin). */
export type Usuario = { id: number; nombre: string; dueno: boolean; montos: boolean; permisos: Record<string, number> };

/** El dueño: todo, siempre (usuario_dueno). En el ERP es el superadmin; `nombre` va al registro de cambios. */
export function usuarioDueno(nombre = 'Dueño'): Usuario {
  const p: Record<string, number> = {};
  for (const [sec, [, , niveles]] of Object.entries(SECCIONES)) p[sec] = Math.max(...niveles);
  return { id: 0, nombre, dueno: true, montos: true, permisos: p };
}

/** Deja los permisos coherentes: niveles válidos y nada de plata sin "ver montos" (permisos_limpios). */
export function permisosLimpios(p: Record<string, unknown>, montos: boolean): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [sec, [, reqMontos, niveles]] of Object.entries(SECCIONES)) {
    let n = intval(p[sec] ?? 0);
    if (!niveles.includes(n)) n = n > 0 ? Math.max(...niveles) : 0;
    if (!montos && reqMontos) n = 0;
    if (!montos && sec === 'empleados') n = Math.min(n, NIVEL_VER);
    out[sec] = n;
  }
  return out;
}

export function nivelDe(u: Usuario | null, sec: string): number {
  if (!u) return NIVEL_NADA;
  if (u.dueno) return Math.max(...(SECCIONES[sec]?.[2] ?? [NIVEL_EDITAR]));
  return intval(u.permisos?.[sec] ?? 0);
}

/** solo_planilla(): tiene la planilla y nada más (entra directo a ella). */
export function soloPlanilla(u: Usuario | null): boolean {
  if (!u || u.dueno) return false;
  return nivelDe(u, 'planilla') >= NIVEL_VER && Object.entries(u.permisos).every(([s, n]) => s === 'planilla' || n <= 0);
}

/* ------------------------------------------------------------------ el pedido */
export class Respuesta {
  constructor(public data: any, public status = 200) {}
}

/** Un error que nadie esperaba (un 500): al usuario, un texto general; el detalle técnico, al log del servidor. */
export function errorInterno(e: unknown) {
  console.error('[sueldos] error interno:', e);
  return { error: 'server', detalle: 'Algo falló en el servidor. Probá de nuevo y, si sigue, avisá.' };
}

export type Pedido = {
  metodo: 'GET' | 'POST';
  get: Record<string, string>;           // $_GET
  cuerpo: string;                        // php://input
  appV: number;                          // cabecera X-App-V
  yo: Usuario | null;
  archivo?: { nombre: string; tipo: string; bytes: Buffer; error?: number } | null;   // $_FILES (import_recibo)
  /** ERP: los adelantos de la caja de un período (src/adelantos-externo), para erp_adelantos. */
  adelantosCaja?: (desde: string, hasta: string) => Promise<{ adelantos: unknown[] }>;
};

export class Ctx {
  db: Db;
  accion = '';
  logExtra: Record<string, any> = {};
  private _body: Record<string, any> | null = null;
  private cerrados: Set<string> | null = null;
  private dbPool: Db;
  constructor(public pool: Pool, public p: Pedido) { this.db = this.dbPool = new Db(pool); }
  /** ¿Hay una transacción abierta? (PDO::inTransaction) */
  get enTx(): boolean { return this.db !== this.dbPool; }

  get yo(): Usuario { return this.p.yo as Usuario; }
  get get(): Record<string, string> { return this.p.get; }
  /** body(): el JSON del pedido (objeto; {} si no hay o no se entiende). */
  body(): Record<string, any> {
    if (this._body === null) {
      let j: any = null;
      try { j = JSON.parse(this.p.cuerpo || 'null'); } catch { j = null; }
      this._body = j !== null && typeof j === 'object' ? j : {};
    }
    return this._body as Record<string, any>;
  }
  out(data: any, status = 200): never { throw new Respuesta(data, status); }
  sinPermiso(detalle = 'No tenés permiso para hacer eso.'): never { throw new Respuesta({ error: 'sin_permiso', detalle }, 403); }
  permiso(sec: string) { return nivelDe(this.p.yo, sec); }
  verMontos() { return !!this.p.yo?.montos; }
  esDueno() { return !!this.p.yo?.dueno; }
  /** Va a las columnas quien (varchar 60): en la app el nombre tenía hasta 40; un usuario del ERP puede tener más. */
  quienSoy() { return this.p.yo ? this.p.yo.nombre.slice(0, 60) : '¿?'; }

  async tx<T>(fn: () => Promise<T>): Promise<T> {
    const antes = this.db;
    return enTransaccion(this.pool, async (d) => {
      this.db = d;
      try { return await fn(); } finally { this.db = antes; }
    });
  }

  /* ---- cierres (db.php): se leen una vez por pedido ---- */
  async mesCerrado(anio: number, mes: number): Promise<boolean> {
    if (this.cerrados === null) {
      this.cerrados = new Set((await this.db.filas('SELECT anio, mes FROM sue_cierres')).map((r) => `${intval(r.anio)}-${intval(r.mes)}`));
    }
    return this.cerrados.has(`${anio}-${mes}`);
  }
  async fechaCerrada(fecha: string): Promise<boolean> {
    const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(fecha);
    return m ? this.mesCerrado(Number(m[1]), Number(m[2]) - 1) : false;
  }
  /** ¿Algún día de esa semana (lunes a sábado) cae en un mes cerrado? */
  async semanaCerrada(lunes: string): Promise<boolean> {
    if (!fechaValida(lunes)) return false;
    const d = aFecha(lunes);
    const s = new Date(d); s.setUTCDate(s.getUTCDate() + 5);
    return (await this.mesCerrado(d.getUTCFullYear(), d.getUTCMonth())) || this.mesCerrado(s.getUTCFullYear(), s.getUTCMonth());
  }
  async rangoCerrado(desde: string, hasta: string): Promise<boolean> {
    if (!fechaValida(desde) || !fechaValida(hasta)) return false;
    const d = aFecha(desde), h = aFecha(hasta);
    d.setUTCDate(1);
    while (d <= h) {
      if (await this.mesCerrado(d.getUTCFullYear(), d.getUTCMonth())) return true;
      d.setUTCMonth(d.getUTCMonth() + 1);
    }
    return false;
  }
}

/* ------------------------------------------------------------------ registro de cambios (db.php registrar) */
/** La hora la pone la base (hora argentina, ver la migración). */
export async function registrar(db: Db, quien: string, accion: string, det: Record<string, any>): Promise<void> {
  try {
    const empId = det.empId !== undefined && det.empId !== null ? intval(det.empId)
      : (det.id !== undefined && det.id !== null && accion === 'save_empleado' ? intval(det.id) : null);
    // json_encode de PHP: un array vacío sale [] y las barras, \/
    await db.ejecutar('INSERT INTO sue_registro (quien, accion, emp_id, detalle) VALUES (?,?,?,?)',
      quien, accion, empId, mbSubstr(jsonPhp(Object.keys(det).length ? det : []), 0, 6000));
  } catch { /* el registro es secundario: la plata ya se guardó */ }
}

/** Lo ya pagado de aguinaldo a una persona en un semestre, en mano o por banco (agui_pagado). En mano, en el ERP,
 *  también lo pagado desde la caja (egreso «Sueldos» con ese aguinaldo, 10/12/2026: ver aguiPagosCaja). */
export async function aguiPagado(db: Db, emp: number, anio: number, sem: number, medio: string): Promise<number> {
  const aca = Number(await db.columna('SELECT COALESCE(SUM(monto), 0) FROM sue_agui_pagos WHERE emp_id = ? AND anio = ? AND semestre = ? AND medio = ?', emp, anio, sem, medio));
  const caja = medio !== 'mano' ? 0 : Number(await db.columna(`SELECT COALESCE(SUM(m.importe), 0)
    FROM (SELECT personal_id, sueldo_mes, importe, tipo, anulado_en FROM cashflow_movimientos
          UNION ALL SELECT personal_id, sueldo_mes, importe, tipo, anulado_en FROM caja_movimientos) m
    JOIN sue_empleados e ON e.personal_id = m.personal_id
   WHERE e.id = ? AND m.sueldo_mes = ? AND m.tipo = 'egreso' AND m.anulado_en IS NULL`, emp, `${anio}-A${sem}`));
  return round(aca + caja, 2);
}

/* ------------------------------------------------------------------ idempotencia (registros_lib.php) */
const CLAVE_IDEM = /^[A-Za-z0-9_-]{8,64}$/;
export async function idemYa(db: Db, clave: unknown): Promise<boolean> {
  if (typeof clave !== 'string' || !CLAVE_IDEM.test(clave)) return false;
  try { return !!(await db.columna('SELECT 1 FROM sue_idempotencia WHERE clave = ?', clave)); } catch { return false; }
}
export async function idemReservar(db: Db, clave: unknown, accion: string): Promise<boolean> {
  if (typeof clave !== 'string' || !CLAVE_IDEM.test(clave)) return true;
  try {
    if (Math.floor(Math.random() * 50) === 0)
      await db.ejecutar("DELETE FROM sue_idempotencia WHERE creado < (now() AT TIME ZONE 'America/Argentina/Buenos_Aires') - interval '14 days'");
    return (await db.ejecutar('INSERT INTO sue_idempotencia (clave, accion) VALUES (?, ?) ON CONFLICT (clave) DO NOTHING', clave, accion)) > 0;
  } catch { return true; }
}

/* ------------------------------------------------------------------ asistencia (db.php) */
export function asistenciaNormalizar(estado: unknown, desde: string | null, hasta: string | null, ajuste: unknown = null, franco: unknown = 0):
  { estado: number; desde: string; hasta: string; ajuste: number; franco: number } | { error: string } {
  const hora = (h: unknown) => (typeof h === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(h) ? h : '');
  let d = hora(desde), h = hora(hasta);
  if ((desde !== null && desde !== '' && d === '') || (hasta !== null && hasta !== '' && h === '')) return { error: 'hora_invalida' };
  if ((d === '') !== (h === '')) return { error: 'rango_incompleto' };
  if (d !== '' && d === h) return { error: 'rango_vacio' };
  let aj = 0;
  if (ajuste !== null && ajuste !== undefined && ajuste !== '') {
    const raw = typeof ajuste === 'string' ? ajuste.trim().replace(/,/g, '.') : ajuste;
    if (!isNumeric(raw)) return { error: 'ajuste_invalido' };
    aj = round(Number(raw), 2);
    if (aj < -24 || aj > 24) return { error: 'ajuste_fuera_rango' };
    if (aj === 0) aj = 0;
  }
  if (franco && franco !== '0') return { estado: 0, desde: '', hasta: '', ajuste: 0, franco: 1 };
  let est = estado && estado !== '0' ? 1 : 0;
  if (d !== '' || aj !== 0) est = 1;
  if (!est) { d = ''; h = ''; aj = 0; }
  return { estado: est, desde: d, hasta: h, ajuste: aj, franco: 0 };
}

/** Marca presente/ausente (asistencia_marcar). '' si salió bien, si no el código de error. */
export async function asistenciaMarcar(db: Db, empId: number, fecha: string, franja: number, estado: unknown,
  desde: string | null = null, hasta: string | null = null, ajuste: unknown = null, franco: unknown = 0, ferId: number | null = null): Promise<string> {
  if (empId <= 0) return 'empleado_invalido';
  if (!fechaValida(fecha)) return 'fecha_invalida';
  if (franco && franco !== '0' && diaSemana(fecha) === 0) return 'franco_domingo';
  const n = asistenciaNormalizar(estado, desde, hasta, ajuste, franco);
  if ('error' in n) return n.error;
  // fer_id: de qué feriado trabajado sale el franco. null = si sigue siendo franco, queda el que tenía; 0 = franco
  // común. Sin franco, nunca tiene.
  await db.ejecutar(`INSERT INTO sue_asistencias (emp_id, fecha, franja, estado, desde, hasta, ajuste, franco, fer_id)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT (emp_id, fecha, franja) DO UPDATE SET estado = EXCLUDED.estado, desde = EXCLUDED.desde, hasta = EXCLUDED.hasta,
        ajuste = EXCLUDED.ajuste,
        fer_id = CASE WHEN EXCLUDED.franco = 0 THEN NULL WHEN ?::int = 1 THEN EXCLUDED.fer_id ELSE sue_asistencias.fer_id END,
        franco = EXCLUDED.franco`,
    empId, fecha, franja === 2 ? 2 : 1, n.estado, n.desde, n.hasta, n.ajuste, n.franco, n.franco && ferId ? ferId : null, ferId !== null ? 1 : 0);
  return '';
}
