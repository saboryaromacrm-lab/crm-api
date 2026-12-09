// api_asistencia.php de la app de sueldos: el TABLERO DE ASISTENCIAS (la planilla). Solo expone nombres, franjas
// horarias y asistencias; NUNCA montos, sueldos ni liquidaciones.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Ctx, Respuesta, NIVEL_VER, errorInterno, idemYa, idemReservar } from './base';
import { intval, floatval, strval, round, empty, boolval, trim, mbSubstr, fechaValida, finMesDe, ahoraAR } from './php';
import { asistenciaMarcarControlado, feriadosRango, compResumen, turnoProblema, ordenarMysql, col, fechasOk } from './registros_lib';

type Fila = Record<string, any>;
/** trim() de PHP 8 sin (string): con un array corta con TypeError (la app responde 'server'). */
const trimPhp = (v: unknown) => {
  if (v !== null && typeof v === 'object') throw new TypeError('trim(): Argument #1 ($string) must be of type string, array given');
  return trim(v);
};
/** date('Y-m-t', strtotime($f)): con un mes de más de 12 o un día de más de 31 strtotime falla y PHP da el 31/12/1969. */
const finMesPhp = (f: string) => (/^\d{4}-(1[3-9]|[2-9]\d)-|^\d{4}-\d{2}-(3[2-9]|[4-9]\d)$/.test(f) ? '1969-12-31' : finMesDe(f));
const MES_CERRADO = { error: 'mes_cerrado', detalle: 'Ese mes ya está cerrado y no se puede cambiar. Avisale al dueño.' };

/** Permiso que pide cada acción de la planilla (ver: entrar ya exige planilla >= ver) */
const PERMISO_PLANILLA: Record<string, [string, number]> = {
  list: ['planilla', 1], marcar: ['planilla', 2],
  libres: ['pagoslibres', 2], save_pago_libre: ['pagoslibres', 2],
  refuerzos: ['refuerzos', 2], save_turno_refuerzo: ['refuerzos', 2],
};

/** Libres o refuerzos activos: solo id, nombre y cargo. */
async function listaTipo(ctx: Ctx, tipo: string) {
  return ordenarMysql(await ctx.db.filas<Fila>('SELECT id, nombre, cargo FROM sue_empleados WHERE activo = 1 AND tipo = ? ORDER BY id', tipo), (r) => r.nombre)
    .map((r) => ({ id: intval(r.id), nombre: r.nombre, cargo: r.cargo }));
}

const ACCIONES: Record<string, (ctx: Ctx) => Promise<void>> = {
  /* ---- Empleados del tablero + asistencias de un mes ---- */
  list: async (ctx) => {
    const ahora = ahoraAR();
    const anio = intval(ctx.get.anio ?? ahora.anio);
    const mes = intval(ctx.get.mes ?? ahora.mes1 - 1);   // 0-11

    const emps = ordenarMysql(await ctx.db.filas<Fila>(`SELECT id, nombre, cargo, hora_desde, hora_hasta, hora_desde2, hora_hasta2, asist_default, francos_mes
        FROM sue_empleados WHERE activo = 1 AND en_asistencia = 1 ORDER BY id`), (e) => e.nombre);
    const empsOut = emps.map((e) => {
      const f = (e.hora_desde2 ?? '') !== '' && (e.hora_hasta2 ?? '') !== '' ? 2 : 1;   // franjas según el perfil (mínimo 1)
      return {
        id: intval(e.id), nombre: e.nombre, cargo: e.cargo,
        franjas: f,
        franja1: boolval(e.hora_desde) && boolval(e.hora_hasta) ? e.hora_desde + '–' + e.hora_hasta : '',
        franja2: f === 2 ? strval(e.hora_desde2) + '–' + strval(e.hora_hasta2) : '',
        def: intval(e.asist_default),   // 1 = verde por defecto, 0 = rojo
        // Horario pactado de cada franja: contra él se mide si un día vino de más o de menos
        t1d: e.hora_desde ?? '', t1h: e.hora_hasta ?? '',
        t2d: e.hora_desde2 ?? '', t2h: e.hora_hasta2 ?? '',
        // Cupo de francos del mes (en francos = turnos). Es un dato de asistencia, no de plata.
        francos: floatval(e.francos_mes ?? 0),
      };
    });
    const idsOk = new Set(empsOut.map((x) => x.id));

    // Rango explícito (vista semanal) o mes completo (vista mensual)
    const dq = ctx.get.desde ?? '', hq = ctx.get.hasta ?? '';
    let desde: string, hasta: string;
    if (/^\d{4}-\d{2}-\d{2}$/.test(dq) && /^\d{4}-\d{2}-\d{2}$/.test(hq)) { desde = dq; hasta = hq; }
    else { desde = `${String(anio).padStart(4, '0')}-${String(mes + 1).padStart(2, '0')}-01`; hasta = finMesPhp(desde); }
    // Fechas imposibles (30/02, mes 13): en MySQL un BETWEEN con una así no trae nada y <= / >= comparan como texto
    const enRango = fechasOk(desde, hasta);
    const reg: Record<string, any> = {};
    for (const r of !enRango ? [] : await ctx.db.filas<Fila>('SELECT emp_id, fecha, franja, estado, desde, hasta, ajuste, franco, fer_id FROM sue_asistencias WHERE fecha BETWEEN ? AND ?', desde, hasta)) {
      if (!idsOk.has(intval(r.emp_id))) continue;     // solo de la gente de la planilla
      // estado a secas, o [estado, desde, hasta, ajuste] si ese día tuvo horario propio u horas cargadas a mano
      const d = r.desde ?? '', h = r.hasta ?? '', aj = round(floatval(r.ajuste ?? 0), 2);
      reg[r.emp_id + '|' + r.fecha + '|' + r.franja] =
        !empty(r.franco) ? (!empty(r.fer_id) ? [0, '', '', 0, 1, intval(r.fer_id)] : [0, '', '', 0, 1])
          : ((d !== '' && h !== '') || aj !== 0 ? [intval(r.estado), d, h, aj] : intval(r.estado));
    }

    // Francos marcados en los MESES que toca el período visible (el cupo es mensual: hace falta el mes entero)
    const mIni = desde.slice(0, 7) + '-01';
    const mFin = finMesPhp(hasta);
    const francos: Record<number, string[]> = {};
    const francosFer: Record<number, Record<string, number>> = {};    // los que salen de un feriado trabajado
    for (const r of !fechasOk(mIni, mFin) ? [] : await ctx.db.filas<Fila>('SELECT emp_id, fecha, franja, fer_id FROM sue_asistencias WHERE franco = 1 AND fecha BETWEEN ? AND ? ORDER BY fecha, franja', mIni, mFin)) {
      if (!idsOk.has(intval(r.emp_id))) continue;
      (francos[intval(r.emp_id)] ||= []).push(r.fecha + '|' + intval(r.franja));
      if (!empty(r.fer_id)) (francosFer[intval(r.emp_id)] ||= {})[r.fecha + '|' + intval(r.franja)] = intval(r.fer_id);
    }

    // Vacaciones y reemplazos del período (se cargan en Registros): quién está de vacaciones y quién cubre a quién
    const vacP: Record<number, string[][]> = {};
    const reempP: any[] = [];
    for (const v of await ctx.db.filas<Fila>(`SELECT emp_id, desde, hasta FROM sue_vacaciones WHERE ${col('desde', hasta)} <= ? AND ${col('hasta', desde)} >= ? ORDER BY id`, hasta, desde))
      if (idsOk.has(intval(v.emp_id))) (vacP[intval(v.emp_id)] ||= []).push([v.desde, v.hasta]);
    for (const r of !enRango ? [] : await ctx.db.filas<Fila>(`SELECT r.fecha, r.franja, r.ausente_id, r.reemplazo_id, a.nombre AS an, b.nombre AS bn
        FROM sue_reemplazos r JOIN sue_empleados a ON a.id = r.ausente_id JOIN sue_empleados b ON b.id = r.reemplazo_id
        WHERE r.fecha BETWEEN ? AND ? ORDER BY r.id`, desde, hasta)) {
      if (!idsOk.has(intval(r.ausente_id)) && !idsOk.has(intval(r.reemplazo_id))) continue;
      reempP.push({ fecha: r.fecha, franja: intval(r.franja), aus: intval(r.ausente_id), rep: intval(r.reemplazo_id), ausNombre: r.an, repNombre: r.bn });
    }

    // FERIADOS del período (un feriado no trabajado no es falta) y los FRANCOS POR FERIADO de cada uno
    const ferP: Record<string, any> = {};
    for (const f of await feriadosRango(ctx, desde, hasta)) ferP[f.fecha] = { nombre: f.nombre, tipo: f.tipo };
    const compP = await compResumen(ctx, emps.filter((e) => idsOk.has(intval(e.id))));

    ctx.out({ empleados: empsOut, registros: reg, francosMarcados: francos, francosFer, vacaciones: vacP, reemplazos: reempP, feriados: ferP, comp: compP });
  },

  /* ---- Marcar presente/ausente (upsert) ---- */
  marcar: async (ctx) => {
    const b = ctx.body();
    const empId = intval(b.empId ?? 0);
    const fecha = strval(b.fecha ?? '');
    if (await ctx.fechaCerrada(fecha)) ctx.out(MES_CERRADO);
    const ferOut = { v: null as number | null };
    const err = await asistenciaMarcarControlado(ctx, empId, fecha, intval(b.franja ?? 1), !empty(b.estado) ? 1 : 0,
      b.desde !== undefined && b.desde !== null ? strval(b.desde) : null,
      b.hasta !== undefined && b.hasta !== null ? strval(b.hasta) : null,
      b.ajuste ?? null, !empty(b.franco) ? 1 : 0, ferOut);
    if (err !== '') ctx.out({ error: err });
    ctx.out({ ok: true, ferId: intval(ferOut.v ?? 0) });
  },

  /* ---- Empleados libres (solo nombre/cargo, sin datos de sueldos) ---- */
  libres: async (ctx) => {
    ctx.out({ libres: await listaTipo(ctx, 'libre') });
  },

  /* ---- Registrar pago a un libre (carga rápida) ---- */
  save_pago_libre: async (ctx) => {
    const b = ctx.body();
    if (await idemYa(ctx.db, b.idem ?? null)) ctx.out({ ok: true, duplicado: true });   // reintento: ya estaba
    const emp = intval(b.empId ?? 0);
    let nombre = mbSubstr(trimPhp(b.nombre ?? ''), 0, 160);
    const fecha = fechaValida(b.fecha ?? '') ? (b.fecha as string) : null;
    const monto = floatval(b.monto ?? 0);
    const nota = mbSubstr(trimPhp(b.nota ?? ''), 0, 255);
    if (!fecha) ctx.out({ error: 'fecha_invalida' });
    if (monto <= 0 || monto > 1e9) ctx.out({ error: 'monto_invalido' });
    if (await ctx.fechaCerrada(fecha as string)) ctx.out(MES_CERRADO);
    if (emp > 0) {
      // si viene un empleado, tiene que ser un libre activo
      if (!intval(await ctx.db.columna("SELECT COUNT(*) FROM sue_empleados WHERE id = ? AND tipo = 'libre' AND activo = 1", emp))) ctx.out({ error: 'empleado_invalido' });
      nombre = '';
    } else if (nombre === '') {
      ctx.out({ error: 'falta_nombre' });
    }
    const id = await ctx.tx(async () => {
      if (!(await idemReservar(ctx.db, b.idem ?? null, 'save_pago_libre'))) return null;
      return ctx.db.insertar('INSERT INTO sue_pagos_libres (emp_id, nombre, fecha, monto, nota) VALUES (?,?,?,?,?)', emp > 0 ? emp : null, nombre, fecha, monto, nota);
    });
    if (id === null) ctx.out({ ok: true, duplicado: true });
    ctx.out({ ok: true, id });
  },

  /* ---- Empleados refuerzo (solo nombre/cargo) ---- */
  refuerzos: async (ctx) => {
    ctx.out({ refuerzos: await listaTipo(ctx, 'refuerzo') });
  },

  /* ---- Registrar turno de refuerzo ---- */
  save_turno_refuerzo: async (ctx) => {
    const b = ctx.body();
    if (await idemYa(ctx.db, b.idem ?? null)) ctx.out({ ok: true, duplicado: true });   // reintento: ya estaba
    const emp = intval(b.empId ?? 0);
    const fecha = fechaValida(b.fecha ?? '') ? (b.fecha as string) : null;
    const desde = strval(b.desde ?? '');
    const hasta = strval(b.hasta ?? '');
    if (!emp || !fecha) ctx.out({ error: 'datos_invalidos' });
    if (await ctx.fechaCerrada(fecha as string)) ctx.out(MES_CERRADO);
    const tp = turnoProblema(desde, hasta, !empty(b.cruzaMedianoche), await ctx.db.filas<Fila>('SELECT desde, hasta FROM sue_turnos_refuerzo WHERE emp_id = ? AND fecha = ?', emp, fecha));
    if (tp !== '') ctx.out({ error: tp });
    // solo refuerzos activos
    if (!intval(await ctx.db.columna("SELECT COUNT(*) FROM sue_empleados WHERE id = ? AND tipo = 'refuerzo' AND activo = 1", emp))) ctx.out({ error: 'empleado_invalido' });
    const id = await ctx.tx(async () => {
      if (!(await idemReservar(ctx.db, b.idem ?? null, 'save_turno_refuerzo'))) return null;
      return ctx.db.insertar('INSERT INTO sue_turnos_refuerzo (emp_id, fecha, desde, hasta) VALUES (?,?,?,?)', emp, fecha, desde, hasta);
    });
    if (id === null) ctx.out({ ok: true, duplicado: true });
    ctx.out({ ok: true, id });
  },
};

export async function atender(ctx: Ctx): Promise<void> {
  // La planilla es una sección más: entra quien la tenga (esta_logueado_asistencia)
  if (ctx.permiso('planilla') < NIVEL_VER) ctx.out({ error: 'no_auth' }, 401);
  ctx.accion = ctx.get.accion ?? 'list';
  const req = Object.prototype.hasOwnProperty.call(PERMISO_PLANILLA, ctx.accion) ? PERMISO_PLANILLA[ctx.accion] : null;
  if (req && ctx.permiso(req[0]) < req[1]) ctx.out({ error: 'sin_permiso', detalle: 'No tenés permiso para hacer eso.' }, 403);
  try {
    const fn = Object.prototype.hasOwnProperty.call(ACCIONES, ctx.accion) ? ACCIONES[ctx.accion] : null;
    if (!fn) ctx.out({ error: 'accion_desconocida' }, 400);
    await fn(ctx);
  } catch (e) {
    if (e instanceof Respuesta) throw e;
    ctx.out(errorInterno(e), 500);
  }
}

/** Lo que guarda la planilla también queda en el REGISTRO, con quién lo hizo (solo el body). */
export function aRegistrar(ctx: Ctx, data: any) {
  if (!['marcar', 'save_pago_libre', 'save_turno_refuerzo'].includes(ctx.accion) || !data || typeof data !== 'object' || empty(data.ok) || !empty(data.duplicado)) return null;
  return { accion: ctx.accion === 'marcar' ? 'marcar_asistencia' : ctx.accion, det: ctx.body() };
}
