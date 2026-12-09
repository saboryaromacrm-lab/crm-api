/**
 * TODO EL ESTADO DE SUELDOS, SIN FILTRAR POR USUARIO: datos_list() de api.php, con las mismas formas que devuelve la
 * acción 'list' (lo filtra por usuario api.ts). Copia línea por línea; el orden de las listas es el que daba MySQL.
 */
import type { Db } from './db';

/** Campos de texto del recibo => largo máximo en la base (RECIBO_TXT). */
export const RECIBO_TXT: Record<string, number> = {
  nombre_pdf: 160, cuil: 24, legajo: 24, categoria: 120, modalidad: 120, obra_social: 80, periodo_dev: 40,
};
export const RECIBO_NUM = [
  'bruto', 'neto', 'remunerativo', 'no_remun', 'desc_trab', 'contrib', 'costo_total',
  'c_seg_social', 'c_obra_social', 'c_inssjp', 'c_svco', 'c_sindical', 'c_art', 'c_camaras', 'c_otros',
];

/** recibo_salida(): fila de la base => objeto JSON para el front. */
export function reciboSalida(r: Record<string, unknown>) {
  const o: Record<string, unknown> = { id: n(r.id), empId: n(r.emp_id), anio: n(r.anio), mes: n(r.mes), origen: r.origen ?? 'manual' };
  for (const c of Object.keys(RECIBO_TXT)) o[c] = s(r[c]);
  for (const c of RECIBO_NUM) o[c] = n(r[c]);
  return o;
}

/** Año al que cuentan unas vacaciones si no se dice: enero a abril → el anterior (vac_periodo_regla). */
export function vacPeriodoRegla(desde: string): number {
  const y = Math.trunc(Number(String(desde).slice(0, 4))) || 0;
  return (Math.trunc(Number(String(desde).slice(5, 7))) || 0) <= 4 ? y - 1 : y;
}

const n = (v: unknown) => Number(v ?? 0);
const nn = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
/** json_decode($x, true): null si no se entiende. */
const jsonDe = (x: unknown) => { try { return JSON.parse(s(x)); } catch { return null; } };
const vacio = (x: unknown) => x === null || x === false || x === 0 || x === '' || (Array.isArray(x) && !x.length);

export async function leerTodo(db: Db) {
  const empleados = (await db.filas('SELECT * FROM sue_empleados ORDER BY id')).map((e) => ({
    id: n(e.id), nombre: e.nombre, cargo: e.cargo, ingreso: e.ingreso ?? null, tipo: e.tipo, monto: n(e.monto), activo: e.activo === null ? 1 : n(e.activo),
    registracion: e.registracion ?? 'negro', banco: n(e.banco), version: n(e.version),
    horasPactadas: n(e.horas_pactadas), valorHora: n(e.valor_hora), diasSemana: n(e.dias_semana),
    horaDesde: e.hora_desde, horaHasta: e.hora_hasta, horaDesde2: e.hora_desde2 ?? '', horaHasta2: e.hora_hasta2 ?? '',
    fechaCierre: e.fecha_cierre ?? '', vigAnio: nn(e.vig_anio), vigMes: nn(e.vig_mes), enAsistencia: n(e.en_asistencia),
    asistDefault: e.asist_default === null ? 1 : n(e.asist_default), blancoAprox: nn(e.blanco_aprox), francosMes: n(e.francos_mes),
    cobraAgui: e.cobra_agui === null ? 1 : n(e.cobra_agui),
    negroPct: e.negro_pct !== null && n(e.negro_pct) > 0 ? n(e.negro_pct) : null,
    personalId: e.personal_id ?? null,                    // solo el ERP: el empleado de la caja
  }));

  const mov: Record<string, unknown> = {};
  for (const m of await db.filas('SELECT * FROM sue_movimientos'))
    mov[`${m.emp_id}-${m.anio}-${m.mes}`] = {
      extra: n(m.extra), adelantos: n(m.adelantos), descuentos: n(m.descuentos), valor: nn(m.valor),
      plusOff: n(m.plus_off), propOff: n(m.prop_off), sacOff: n(m.sac_off), recBase: nn(m.rec_base),
    };

  const movSem: Record<string, unknown> = {};
  for (const m of await db.filas('SELECT * FROM sue_movimientos_sem'))
    movSem[`${m.emp_id}|${m.lunes}`] = {
      extra: n(m.extra), adelantos: n(m.adelantos), descuentos: n(m.descuentos), pagado: n(m.pagado), valor: nn(m.valor), plusOff: n(m.plus_off),
    };

  // Formato compacto: el estado a secas si el turno fue normal; [estado, desde, hasta, ajuste] si tuvo horario propio u
  // horas a mano; [0,"","",0,1] franco; [0,"","",0,1,idFeriado] franco que sale de un feriado trabajado.
  const asist: Record<string, unknown> = {};
  for (const a of await db.filas('SELECT emp_id, fecha, franja, estado, desde, hasta, ajuste, franco, fer_id FROM sue_asistencias')) {
    const d = s(a.desde), h = s(a.hasta), aj = Math.round(n(a.ajuste) * 100) / 100;
    asist[`${a.emp_id}|${a.fecha}|${a.franja}`] = n(a.franco)
      ? (n(a.fer_id) ? [0, '', '', 0, 1, n(a.fer_id)] : [0, '', '', 0, 1])
      : ((d !== '' && h !== '') || aj !== 0 ? [n(a.estado), d, h, aj] : n(a.estado));
  }

  // Aguinaldo cargado a mano: por persona y semestre (MySQL los daba por su clave)
  const aguinaldos = (await db.filas('SELECT emp_id, anio, semestre, corresponde, monto, cuotas FROM sue_aguinaldos ORDER BY emp_id, anio, semestre')).map((a) => {
    const c = jsonDe(a.cuotas);
    return { empId: n(a.emp_id), anio: n(a.anio), sem: n(a.semestre), corresponde: n(a.corresponde), monto: nn(a.monto), cuotas: vacio(c) ? [] : c };
  });
  const aguiPagos = (await db.filas('SELECT id, emp_id, anio, semestre, medio, fecha, monto, quien, creado FROM sue_agui_pagos ORDER BY fecha, id')).map((p) => ({
    id: n(p.id), empId: n(p.emp_id), anio: n(p.anio), sem: n(p.semestre), medio: p.medio, fecha: p.fecha, monto: n(p.monto), quien: p.quien, creado: p.creado,
  }));
  const aguiRecibos = (await db.filas('SELECT emp_id, anio, semestre, neto, bruto, costo_total, nombre_pdf FROM sue_agui_recibos ORDER BY emp_id, anio, semestre')).map((r) => ({
    empId: n(r.emp_id), anio: n(r.anio), sem: n(r.semestre), neto: n(r.neto), bruto: n(r.bruto), costo: n(r.costo_total), nombrePdf: r.nombre_pdf,
  }));

  // empId 0 = pago suelto a alguien que no es empleado; manda 'nombre'
  const pagos = (await db.filas('SELECT id, emp_id, nombre, fecha, monto, nota FROM sue_pagos_libres ORDER BY fecha DESC, id DESC')).map((p) => ({
    id: n(p.id), empId: p.emp_id === null ? 0 : n(p.emp_id), nombre: s(p.nombre), fecha: p.fecha, monto: n(p.monto), nota: p.nota ?? '',
  }));
  const turnos = (await db.filas('SELECT id, emp_id, fecha, desde, hasta FROM sue_turnos_refuerzo ORDER BY fecha DESC, id DESC')).map((t) => ({
    id: n(t.id), empId: n(t.emp_id), fecha: t.fecha, desde: t.desde, hasta: t.hasta,
  }));
  const recibos = (await db.filas('SELECT * FROM sue_recibos ORDER BY anio DESC, mes DESC, id DESC')).map(reciboSalida);

  const porEmp = <T>(o: Record<number, T[]>, id: unknown, x: T) => { (o[n(id)] ||= []).push(x); };
  const sueldos: Record<number, unknown[]> = {};
  for (const r of await db.filas('SELECT emp_id, anio, mes, monto FROM sue_sueldos ORDER BY emp_id, anio, mes'))
    porEmp(sueldos, r.emp_id, { anio: n(r.anio), mes: n(r.mes), monto: n(r.monto) });

  const adelantos = (await db.filas('SELECT id, emp_id, fecha, monto, nota, anio, mes, lunes, ext_id FROM sue_adelantos ORDER BY fecha, id')).map((a) => ({
    id: n(a.id), empId: n(a.emp_id), fecha: a.fecha, extId: a.ext_id, monto: n(a.monto), nota: s(a.nota), anio: nn(a.anio), mes: nn(a.mes), lunes: a.lunes,
  }));
  const horasExtra = (await db.filas('SELECT id, emp_id, fecha, horas, nota, anio, mes, lunes FROM sue_horas_extra ORDER BY fecha, id')).map((a) => ({
    id: n(a.id), empId: n(a.emp_id), fecha: a.fecha, horas: n(a.horas), nota: s(a.nota), anio: nn(a.anio), mes: nn(a.mes), lunes: a.lunes,
  }));

  const cierres: Record<string, unknown> = {};
  for (const c of await db.filas('SELECT anio, mes, cerrado, quien, foto FROM sue_cierres ORDER BY anio, mes'))
    cierres[`${n(c.anio)}-${n(c.mes)}`] = { cerrado: c.cerrado, quien: c.quien, foto: jsonDe(c.foto) };

  const vacaciones = (await db.filas('SELECT id, emp_id, desde, hasta, dias, nota, periodo FROM sue_vacaciones ORDER BY desde, id')).map((v) => ({
    id: n(v.id), empId: n(v.emp_id), desde: v.desde, hasta: v.hasta, dias: n(v.dias), nota: s(v.nota),
    periodo: v.periodo === null ? vacPeriodoRegla(s(v.desde)) : n(v.periodo),
  }));
  const vacManual = (await db.filas('SELECT id, emp_id, periodo, dias, nota FROM sue_vac_manual ORDER BY periodo, id')).map((v) => ({
    id: n(v.id), empId: n(v.emp_id), periodo: n(v.periodo), dias: n(v.dias), nota: s(v.nota),
  }));
  const vacCorr: Record<string, number> = {};
  for (const v of await db.filas('SELECT emp_id, periodo, dias FROM sue_vac_corresponden')) vacCorr[`${n(v.emp_id)}|${n(v.periodo)}`] = n(v.dias);

  const reemplazos = (await db.filas('SELECT id, fecha, franja, ausente_id, reemplazo_id, motivo, vac_id, horas, extra FROM sue_reemplazos ORDER BY fecha, id')).map((r) => ({
    id: n(r.id), fecha: r.fecha, franja: n(r.franja), ausenteId: n(r.ausente_id), reemplazoId: r.reemplazo_id === null ? 0 : n(r.reemplazo_id),
    motivo: r.motivo, vacId: r.vac_id === null ? 0 : n(r.vac_id), horas: n(r.horas), extra: n(r.extra),
  }));
  // ORDER BY orden, nombre: MySQL compara los nombres sin mayúsculas ni tildes (se ordena acá igual)
  const locales = (await db.filas('SELECT id, nombre, activo, orden FROM sue_locales ORDER BY orden, id'))
    .sort((a, b) => n(a.orden) - n(b.orden) || (plano(a.nombre) < plano(b.nombre) ? -1 : plano(a.nombre) > plano(b.nombre) ? 1 : 0))
    .map((l) => ({ id: n(l.id), nombre: l.nombre, activo: n(l.activo) }));
  const empLocal: Record<number, unknown[]> = {};
  for (const r of await db.filas('SELECT emp_id, desde, local_id FROM sue_emp_local ORDER BY emp_id, desde'))
    porEmp(empLocal, r.emp_id, { desde: r.desde, localId: r.local_id === null ? 0 : n(r.local_id) });

  const feriados = (await db.filas('SELECT id, fecha, nombre, tipo FROM sue_feriados ORDER BY fecha')).map((f) => ({ id: n(f.id), fecha: f.fecha, nombre: f.nombre, tipo: f.tipo }));
  const feriadoTrab = (await db.filas(`SELECT fe.feriado_id, fe.emp_id, f.fecha, fe.modo, fe.horas, fe.francos, fe.horas_pago FROM sue_feriado_emp fe
      JOIN sue_feriados f ON f.id = fe.feriado_id WHERE f.tipo = 'feriado' ORDER BY f.fecha, fe.feriado_id, fe.emp_id`)).map((t) => ({
    feriadoId: n(t.feriado_id), empId: n(t.emp_id), fecha: t.fecha, modo: t.modo, horas: n(t.horas), francos: n(t.francos), horasPago: n(t.horas_pago),
  }));

  // Sobres de "A pagar" ya preparados: "anio-mes" -> [empId, ...] (en el orden de la clave, como MySQL)
  const apTildes: Record<string, number[]> = {};
  for (const t of await db.filas('SELECT emp_id, anio, mes FROM sue_ap_tildes ORDER BY emp_id, anio, mes')) (apTildes[`${n(t.anio)}-${n(t.mes)}`] ||= []).push(n(t.emp_id));

  const regHist: Record<number, unknown[]> = {};
  for (const r of await db.filas('SELECT emp_id, anio, mes, registracion, negro_pct FROM sue_emp_registracion ORDER BY emp_id, anio, mes'))
    porEmp(regHist, r.emp_id, { anio: n(r.anio), mes: n(r.mes), registracion: r.registracion, negroPct: r.negro_pct !== null && n(r.negro_pct) > 0 ? n(r.negro_pct) : null });
  const plusHist: Record<number, unknown[]> = {};
  for (const p of await db.filas('SELECT emp_id, anio, mes, pct FROM sue_emp_plus ORDER BY emp_id, anio, mes'))
    porEmp(plusHist, p.emp_id, { anio: n(p.anio), mes: n(p.mes), pct: n(p.pct) });

  const sug: Record<string, unknown> = {};
  for (const x of await db.filas('SELECT scope, emp_id, periodo, tipo, cant, n, monto, descartado FROM sue_sugerencias'))
    sug[`${x.scope}|${x.emp_id}|${x.periodo}|${x.tipo}`] = { cant: n(x.cant), n: n(x.n), monto: n(x.monto), descartado: n(x.descartado) };

  const acuerdoHist: Record<number, unknown[]> = {};
  for (const a of await db.filas('SELECT emp_id, desde, tipo, monto, horas_pactadas, valor_hora, nota FROM sue_emp_acuerdo ORDER BY emp_id, desde'))
    porEmp(acuerdoHist, a.emp_id, { desde: a.desde, tipo: a.tipo, monto: n(a.monto), horasPactadas: n(a.horas_pactadas), valorHora: n(a.valor_hora), nota: s(a.nota) });

  return {
    empleados, mov, movSem, acuerdoHist, asist, pagos, turnos, recibos, sug, sueldos, plusHist, regHist, adelantos, horasExtra,
    apTildes, vacaciones, vacManual, vacCorr, cierres, reemplazos, locales, empLocal, feriados, feriadoTrab, aguinaldos, aguiPagos, aguiRecibos,
  };
}
export type DatosSueldos = Awaited<ReturnType<typeof leerTodo>>;

/** Para ordenar como la collation de MySQL (*_ci): sin mayúsculas ni tildes. */
const plano = (x: unknown) => s(x).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
