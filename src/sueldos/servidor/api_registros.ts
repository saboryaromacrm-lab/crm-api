// api_registros.php de la app de sueldos: locales, francos, reemplazos y vacaciones. La usan el dueño y las encargadas
// (desde su planilla). NUNCA devuelve montos ni sueldos: días, horarios y horas.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Ctx, Respuesta, NIVEL_VER, NIVEL_EDITAR, errorInterno, asistenciaMarcar } from './base';
import { intval, floatval, strval, round, empty, trim, mbSubstr, fechaValida, finMesDe, diasEntre, diaSemanaN, ahoraAR, hoyAR } from './php';
import {
  TIPOS_CON_FRANCOS, TIPOS_REEMPLAZO, empFranjas, empBasico, empVigente, francosDelDia, francoPermitido, reemplazosLimpiarFranco,
  vacacionEn, cubreA, francosPorFranja, ferCreditos, ferElegir, reemplazanteOk, localEn, vacRegenerar, vacacionCrear,
  vacacionBorrar, feriadosRango, compResumen, diasLaborables, vacPeriodoRegla, mensaje, claveMysql, ordenarMysql, SQL_PERIODO,
} from './registros_lib';

type Fila = Record<string, any>;

const SOLO_LEER = ['datos', 'vacaciones', 'extras'];
const CERRADO = { error: 'mes_cerrado', detalle: 'Ese mes está cerrado y no se puede cambiar.' };
const fechaOk = (f: unknown): f is string => fechaValida(f);
/** (array)$x */
const aLista = (x: unknown): any[] => (Array.isArray(x) ? x : x !== null && typeof x === 'object' ? Object.values(x) : [x]);
/** Para TypeScript: después de `if (!x) ctx.out(...)` ya no es null (out() corta). */
const sacar = <T>(x: T | null | undefined): T => x as T;

const ACCIONES: Record<string, (ctx: Ctx) => Promise<void>> = {
  /* ---- Todo lo que hace falta para dibujar un período ---- */
  datos: async (ctx) => {
    const desde = ctx.get.desde ?? '', hasta = ctx.get.hasta ?? '';
    if (!fechaOk(desde) || !fechaOk(hasta) || hasta < desde) ctx.out({ error: 'fecha_invalida' });
    if (diasEntre(desde, hasta) > 62) ctx.out({ error: 'rango_largo' });

    const locales = ordenarMysql(await ctx.db.filas<Fila>('SELECT id, nombre, activo, orden FROM sue_locales ORDER BY id'), (l) => intval(l.orden), (l) => l.nombre)
      .map((l) => ({ id: intval(l.id), nombre: l.nombre, activo: intval(l.activo), orden: intval(l.orden) }));

    // Empleados que pueden tener francos o cubrir (nunca libres ni servicios)
    const emps = new Map<number, any>();
    const rows = ordenarMysql(await ctx.db.filas<Fila>(`SELECT id, nombre, cargo, tipo, activo, fecha_cierre, ingreso, hora_desde, hora_hasta, hora_desde2, hora_hasta2,
        dias_semana, francos_mes FROM sue_empleados WHERE tipo IN ('mensual','semanal','porhora','refuerzo') ORDER BY id`), (e) => e.nombre);
    for (const e of rows) {
      const id = intval(e.id);
      if (intval(e.activo) === 0 && (empty(e.fecha_cierre) || e.fecha_cierre < desde)) continue;
      emps.set(id, {
        id, nombre: e.nombre, cargo: e.cargo, tipo: e.tipo,
        activo: intval(e.activo), fechaCierre: e.fecha_cierre ?? '', ingreso: e.ingreso ?? '',
        franjas: empFranjas(e),
        t1d: e.hora_desde ?? '', t1h: e.hora_hasta ?? '', t2d: e.hora_desde2 ?? '', t2h: e.hora_hasta2 ?? '',
        diasSemana: intval(e.dias_semana), cupo: floatval(e.francos_mes),
      });
    }
    const esMio = (id: unknown) => emps.has(intval(id));

    const empLocal: Record<number, any[]> = {};
    for (const r of await ctx.db.filas<Fila>('SELECT emp_id, desde, local_id FROM sue_emp_local ORDER BY emp_id, desde')) {
      if (!esMio(r.emp_id)) continue;
      (empLocal[intval(r.emp_id)] ||= []).push({ desde: r.desde, localId: r.local_id === null ? 0 : intval(r.local_id) });
    }

    // Francos de los MESES enteros que toca el período (el cupo es mensual)
    const mIni = desde.slice(0, 7) + '-01';
    const mFin = finMesDe(hasta);
    const francos: Record<number, string[]> = {};
    const francosFer: Record<number, Record<string, number>> = {};    // los que salen de un feriado trabajado
    for (const r of await ctx.db.filas<Fila>('SELECT emp_id, fecha, franja, fer_id FROM sue_asistencias WHERE franco = 1 AND fecha BETWEEN ? AND ? ORDER BY fecha, franja', mIni, mFin)) {
      if (!esMio(r.emp_id)) continue;
      (francos[intval(r.emp_id)] ||= []).push(r.fecha + '|' + intval(r.franja));
      if (!empty(r.fer_id)) (francosFer[intval(r.emp_id)] ||= {})[r.fecha + '|' + intval(r.franja)] = intval(r.fer_id);
    }

    const vacs: any[] = [];
    for (const v of await ctx.db.filas<Fila>('SELECT id, emp_id, desde, hasta, dias, nota, reemplazo_id FROM sue_vacaciones WHERE desde <= ? AND hasta >= ? ORDER BY desde, id', mFin, mIni))
      if (esMio(v.emp_id))
        vacs.push({ id: intval(v.id), empId: intval(v.emp_id), desde: v.desde, hasta: v.hasta, dias: intval(v.dias), nota: v.nota,
          reemplazoId: v.reemplazo_id === null ? 0 : intval(v.reemplazo_id) });

    const reemp: any[] = [];
    for (const r of await ctx.db.filas<Fila>(`SELECT id, fecha, franja, ausente_id, reemplazo_id, motivo, vac_id, manual, horas, extra, local_id, nota
        FROM sue_reemplazos WHERE fecha BETWEEN ? AND ? ORDER BY fecha, id`, mIni, mFin)) {
      if (!esMio(r.ausente_id)) continue;
      reemp.push({ id: intval(r.id), fecha: r.fecha, franja: intval(r.franja), ausenteId: intval(r.ausente_id),
        reemplazoId: r.reemplazo_id === null ? 0 : intval(r.reemplazo_id), motivo: r.motivo,
        vacId: r.vac_id === null ? 0 : intval(r.vac_id), manual: intval(r.manual),
        horas: floatval(r.horas), extra: intval(r.extra), localId: r.local_id === null ? 0 : intval(r.local_id), nota: r.nota });
    }

    // Feriados del período y francos por feriado trabajado de cada uno (cuánto dio cada feriado y cuánto queda)
    const ferP: Record<string, any> = {};
    for (const f of await feriadosRango(ctx, mIni, mFin)) ferP[f.fecha] = { nombre: f.nombre, tipo: f.tipo };
    const compP = await compResumen(ctx, rows.filter((e) => emps.has(intval(e.id))));

    const cerrados = (await ctx.db.filas<Fila>('SELECT anio, mes FROM sue_cierres')).map((c) => intval(c.anio) + '-' + intval(c.mes));

    ctx.out({ esDueno: ctx.esDueno(), puedeEditar: ctx.permiso('registros') >= NIVEL_EDITAR, locales,
      empleados: [...emps.values()], empLocal, francos, francosFer,
      vacaciones: vacs, reemplazos: reemp, cerrados, hoy: hoyAR(),
      feriados: ferP, comp: compP });
  },

  /* ---- Pestaña EXTRAS: las horas de más de cada uno en el período, con su origen (solo horas) ---- */
  extras: async (ctx) => {
    const desde = ctx.get.desde ?? '', hasta = ctx.get.hasta ?? '';
    if (!fechaOk(desde) || !fechaOk(hasta) || hasta < desde) ctx.out({ error: 'fecha_invalida' });
    if (diasEntre(desde, hasta) > 62) ctx.out({ error: 'rango_largo' });
    const emp = new Map<number, Fila>();
    for (const e of await ctx.db.filas<Fila>('SELECT id, nombre, cargo, tipo FROM sue_empleados'))
      if (['mensual', 'semanal', 'porhora', 'refuerzo'].includes(e.tipo)) emp.set(intval(e.id), e);
    const items: any[] = [];
    const add = (empId: unknown, fecha: string | null, tipo: string, horas: number, det: Record<string, any> = {}) => {
      const id = intval(empId);
      const e = emp.get(id);
      if (!e) return;
      items.push({ empId: id, nombre: e.nombre, cargo: e.cargo, fecha, tipo, horas, ...det });
    };
    for (const r of await ctx.db.filas<Fila>('SELECT emp_id, fecha, horas, nota FROM sue_horas_extra WHERE fecha BETWEEN ? AND ? ORDER BY fecha, id', desde, hasta))
      add(r.emp_id, r.fecha, 'registrada', floatval(r.horas), { nota: r.nota });
    for (const r of await ctx.db.filas<Fila>(`SELECT fecha, ausente_id, reemplazo_id, motivo, horas FROM sue_reemplazos
        WHERE extra = 1 AND reemplazo_id IS NOT NULL AND horas > 0 AND fecha BETWEEN ? AND ? ORDER BY fecha, id`, desde, hasta))
      add(r.reemplazo_id, r.fecha, 'reemplazo', floatval(r.horas), { ausente: emp.get(intval(r.ausente_id))?.nombre ?? '—', motivo: r.motivo });
    for (const r of await ctx.db.filas<Fila>(`SELECT fe.emp_id, f.fecha, f.nombre, fe.modo, fe.horas, fe.francos, fe.horas_pago FROM sue_feriado_emp fe
        JOIN sue_feriados f ON f.id = fe.feriado_id WHERE f.tipo = 'feriado' AND f.fecha BETWEEN ? AND ? ORDER BY f.fecha, fe.emp_id`, desde, hasta))
      add(r.emp_id, r.fecha, 'feriado', floatval(r.horas), { feriado: r.nombre, modo: r.modo, francos: floatval(r.francos), horasPago: floatval(r.horas_pago) });
    // Casilla Hs extra: la del MES solo si se mira el mes entero; la de cada semana, si su lunes cae en el período
    if (desde.slice(8) === '01' && hasta === finMesDe(desde)) {
      for (const r of await ctx.db.filas<Fila>('SELECT emp_id, extra FROM sue_movimientos WHERE anio = ? AND mes = ? AND extra <> 0 ORDER BY id', intval(desde.slice(0, 4)), intval(desde.slice(5, 7)) - 1))
        add(r.emp_id, null, 'casilla', floatval(r.extra));
    }
    for (const r of await ctx.db.filas<Fila>('SELECT emp_id, lunes, extra FROM sue_movimientos_sem WHERE lunes BETWEEN ? AND ? AND extra <> 0 ORDER BY lunes, id', desde, hasta))
      add(r.emp_id, r.lunes, 'casilla_sem', floatval(r.extra));
    ctx.out({ items });
  },

  /* ---- Lista de vacaciones (pestaña Vacaciones): del año pasado en adelante ---- */
  vacaciones: async (ctx) => {
    const desde = (ahoraAR().anio - 1) + '-01-01';
    const lista: any[] = [];
    for (const v of await ctx.db.filas<Fila>(`SELECT v.id, v.emp_id, v.desde, v.hasta, v.dias, v.nota, v.reemplazo_id, v.periodo, e.nombre
        FROM sue_vacaciones v JOIN sue_empleados e ON e.id = v.emp_id WHERE v.hasta >= ? ORDER BY v.desde DESC, v.id`, desde)) {
      const c = await ctx.db.fila<Fila>('SELECT COUNT(*) AS n, SUM(CASE WHEN reemplazo_id IS NULL THEN 1 ELSE 0 END) AS sin FROM sue_reemplazos WHERE vac_id = ?', intval(v.id));
      const aus = await empBasico(ctx, intval(v.emp_id));
      const fin = aus && intval(aus.activo) === 0 && !empty(aus.fecha_cierre) ? aus.fecha_cierre : null;
      const lab = aus ? diasLaborables(v.desde, v.hasta, intval(aus.dias_semana), fin).length : 0;
      lista.push({ id: intval(v.id), empId: intval(v.emp_id), nombre: v.nombre, desde: v.desde, hasta: v.hasta,
        dias: intval(v.dias), nota: v.nota, reemplazoId: v.reemplazo_id === null ? 0 : intval(v.reemplazo_id),
        laborables: lab, cubiertos: intval(c?.n) - intval(c?.sin),
        periodo: v.periodo === null ? vacPeriodoRegla(v.desde) : intval(v.periodo) });
    }
    // TOPES: cuántos le corresponden y cuántos ya tiene cargados, por persona y año ("empId|año")
    const saldos: Record<string, { corr: number | null; tomados: number }> = {};
    for (const c of await ctx.db.filas<Fila>('SELECT emp_id, periodo, dias FROM sue_vac_corresponden'))
      saldos[intval(c.emp_id) + '|' + intval(c.periodo)] = { corr: intval(c.dias), tomados: 0 };
    for (const t of await ctx.db.filas<Fila>(`SELECT emp_id, ${SQL_PERIODO} AS per, SUM(dias) AS d FROM sue_vacaciones GROUP BY emp_id, per`)) {
      const k = intval(t.emp_id) + '|' + intval(t.per);
      saldos[k] = { corr: saldos[k]?.corr ?? null, tomados: intval(t.d) };
    }
    // + las ya tomadas cargadas a mano en la ficha (sin fechas)
    for (const t of await ctx.db.filas<Fila>('SELECT emp_id, periodo, SUM(dias) AS d FROM sue_vac_manual GROUP BY emp_id, periodo')) {
      const k = intval(t.emp_id) + '|' + intval(t.periodo);
      saldos[k] = { corr: saldos[k]?.corr ?? null, tomados: (saldos[k]?.tomados ?? 0) + intval(t.d) };
    }
    ctx.out({ vacaciones: lista, saldos });
  },

  /* ---- Locales (solo el dueño los crea, renombra o desactiva) ---- */
  local_guardar: async (ctx) => {
    if (!ctx.esDueno()) ctx.out({ error: 'solo_dueno' });
    const b = ctx.body();
    const nombre = mbSubstr(trim(strval(b.nombre ?? '')), 0, 80);
    if (nombre === '') ctx.out({ error: 'nombre_vacio' });
    let id = intval(b.id ?? 0);
    // LOWER(nombre) = LOWER(?) en MySQL tampoco distingue tildes
    const otros = await ctx.db.filas<Fila>('SELECT nombre FROM sue_locales WHERE id <> ?', id);
    if (otros.some((l) => claveMysql(l.nombre) === claveMysql(nombre))) ctx.out({ error: 'local_repetido' });
    if (id > 0) {
      if (!intval(await ctx.db.columna('SELECT COUNT(*) FROM sue_locales WHERE id = ?', id))) ctx.out({ error: 'local_inexistente' });
      await ctx.db.ejecutar('UPDATE sue_locales SET nombre = ?, activo = ? WHERE id = ?', nombre, !empty(b.activo) ? 1 : 0, id);
    } else {
      const orden = intval(await ctx.db.columna('SELECT COALESCE(MAX(orden), 0) + 1 FROM sue_locales'));
      id = await ctx.db.insertar('INSERT INTO sue_locales (nombre, activo, orden) VALUES (?,1,?)', nombre, orden);
    }
    ctx.out({ ok: true, id });
  },

  /* ---- Asignar a alguien a un local desde una fecha (0 = sin local) ---- */
  local_asignar: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0);
    const local = intval(b.localId ?? 0);
    const desde = strval(b.desde ?? '');
    if (!fechaOk(desde)) ctx.out({ error: 'fecha_invalida' });
    const e = sacar(await empBasico(ctx, emp));
    if (!e) ctx.out({ error: 'empleado_inexistente' });
    if (local > 0 && !intval(await ctx.db.columna('SELECT COUNT(*) FROM sue_locales WHERE id = ?', local))) ctx.out({ error: 'local_inexistente' });
    await ctx.db.ejecutar('INSERT INTO sue_emp_local (emp_id, desde, local_id) VALUES (?,?,?) ON CONFLICT (emp_id, desde) DO UPDATE SET local_id = EXCLUDED.local_id',
      emp, desde, local > 0 ? local : null);
    ctx.logExtra = { nombre: e.nombre };
    ctx.out({ ok: true });
  },
  local_quitar_cambio: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0);
    const desde = strval(b.desde ?? '');
    if (!fechaOk(desde)) ctx.out({ error: 'fecha_invalida' });
    await ctx.db.ejecutar('DELETE FROM sue_emp_local WHERE emp_id = ? AND desde = ?', emp, desde);
    ctx.out({ ok: true });
  },

  /* ---- Franco: marcar o quitar (franja 0 = el día entero). Es el MISMO dato que la planilla de asistencia. ---- */
  franco: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0);
    const fecha = strval(b.fecha ?? '');
    const franja = intval(b.franja ?? 0);
    const on = !empty(b.on);
    if (!fechaOk(fecha) || ![0, 1, 2].includes(franja)) ctx.out({ error: 'datos_invalidos' });
    const e = sacar(await empBasico(ctx, emp));
    if (!e) ctx.out({ error: 'empleado_inexistente' });
    if (await ctx.fechaCerrada(fecha)) ctx.out(CERRADO);
    const nf = empFranjas(e);
    if (franja > nf) ctx.out({ error: 'franja_invalida' });
    const franjas = franja === 0 ? Array.from({ length: nf }, (_, i) => i + 1) : [franja];
    ctx.logExtra = { nombre: e.nombre };
    const ya = await francosDelDia(ctx, emp, fecha);
    if (on) {
      if (!empVigente(e, fecha)) ctx.out({ error: 'empleado_inactivo' });
      // Solo los turnos que todavía no son franco (los que ya están, quedan como están)
      const nuevas = franjas.filter((f) => !ya.includes(f));
      if (!nuevas.length) ctx.out({ ok: true, porFeriado: 0 });
      const tags: Record<number, number> = {};
      const err = await francoPermitido(ctx, e, fecha, nuevas, tags);
      if (err !== '') ctx.out({ error: err });
      try {
        await ctx.tx(async () => {
          for (const fr of nuevas) { const x = await asistenciaMarcar(ctx.db, emp, fecha, fr, 0, null, null, null, 1, intval(tags[fr] ?? 0)); if (x !== '') throw new Error(x); }
        });
      } catch (ex) { if (ex instanceof Respuesta) throw ex; ctx.out({ error: mensaje(ex) }); }
      ctx.out({ ok: true, porFeriado: Object.values(tags).filter((t) => t).length });
    } else {
      await ctx.tx(async () => {
        // Quitar el franco devuelve el turno a lo de siempre (su color por defecto)
        for (const fr of franjas) await ctx.db.ejecutar('DELETE FROM sue_asistencias WHERE emp_id = ? AND fecha = ? AND franja = ? AND franco = 1', emp, fecha, fr);
        await reemplazosLimpiarFranco(ctx, emp, fecha, franja);
      });
    }
    ctx.out({ ok: true });
  },

  /* ---- Francos de un MES entero de una persona, de una vez: llega cómo tienen que quedar ("aaaa-mm-dd|franja");
     se agregan los nuevos y se sacan los que ya no están, todo junto o nada. Mismas reglas que de a uno. ---- */
  francos_mes: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0);
    const mes = strval(b.mes ?? '');
    if (!/^\d{4}-\d{2}$/.test(mes) || !fechaOk(mes + '-01')) ctx.out({ error: 'datos_invalidos' });
    const ini = mes + '-01', fin = finMesDe(ini);
    const e = sacar(await empBasico(ctx, emp));
    if (!e) ctx.out({ error: 'empleado_inexistente' });
    if (!TIPOS_CON_FRANCOS.includes(e.tipo)) ctx.out({ error: 'tipo_sin_francos' });
    if (await ctx.fechaCerrada(ini)) ctx.out(CERRADO);
    const nf = empFranjas(e);
    const ingreso = strval((await ctx.db.columna('SELECT ingreso FROM sue_empleados WHERE id = ?', emp)) || '');
    const dias = intval(e.dias_semana) >= 1 && intval(e.dias_semana) <= 6 ? intval(e.dias_semana) : 6;
    const quiero = new Map<string, [string, number]>();
    for (const k of aLista(b.francos ?? [])) {
      const m = sacar(typeof k === 'string' ? /^(\d{4}-\d{2}-\d{2})\|([12])$/.exec(k) : null);
      if (!m || !fechaOk(m[1]) || m[1].slice(0, 7) !== mes || intval(m[2]) > nf) ctx.out({ error: 'datos_invalidos' });
      quiero.set(k, [m[1], intval(m[2])]);
    }
    if (quiero.size > 62) ctx.out({ error: 'datos_invalidos' });
    const hay = new Map<string, [string, number]>(); const ferDe: Record<string, number> = {};
    for (const r of await ctx.db.filas<Fila>('SELECT fecha, franja, fer_id FROM sue_asistencias WHERE emp_id = ? AND franco = 1 AND fecha BETWEEN ? AND ? ORDER BY fecha, franja', emp, ini, fin)) {
      hay.set(r.fecha + '|' + intval(r.franja), [r.fecha, intval(r.franja)]);
      ferDe[r.fecha + '|' + intval(r.franja)] = intval(r.fer_id ?? 0);
    }
    let nuevos = [...quiero].filter(([k]) => !hay.has(k));
    const saca = [...hay].filter(([k]) => !quiero.has(k));
    if (!nuevos.length && !saca.length) ctx.out({ ok: true, agregados: 0, quitados: 0 });
    for (const [, [f]] of nuevos) {
      const w = diaSemanaN(f);
      if (w === 7) ctx.out({ error: 'franco_domingo', fecha: f });
      if (w > dias) ctx.out({ error: 'no_trabaja_ese_dia', fecha: f });
      if (!empVigente(e, f) || (ingreso !== '' && f < ingreso)) ctx.out({ error: 'empleado_inactivo', fecha: f });
      if (await vacacionEn(ctx, emp, f)) ctx.out({ error: 'de_vacaciones', fecha: f });
      if ((await cubreA(ctx, emp, f)) !== null) ctx.out({ error: 'cubre_ese_dia', fecha: f });
    }
    // Cupo: primero el de su ficha (solo comunes); lo que se pasa sale de un feriado trabajado ANTES de ese día. Lo que
    // no cubre ninguno sería falta: no se acepta, salvo que ya estuviera de más desde antes (al menos no empeorar).
    const valor = francosPorFranja(e);
    const cupo = floatval(e.francos_mes);
    const entran = Math.floor(cupo / valor + 1e-9);
    let comunes = 0, comunesAntes = 0;
    for (const [k] of hay) if (!ferDe[k]) comunesAntes++;
    for (const [k] of hay) if (quiero.has(k) && !ferDe[k]) comunes++;
    const creds = await ferCreditos(ctx, e);
    for (const [k] of saca) { const c = ferDe[k] ? creds.get(ferDe[k]) : undefined; if (c) c.queda = round(c.queda + valor, 2); }
    const tags: Record<string, number> = {}; const extra: Record<number, number> = {}; let sinCubrir = '';
    nuevos = nuevos.sort(([a], [b2]) => (a < b2 ? -1 : a > b2 ? 1 : 0));      // ksort
    for (const [k, [f]] of nuevos) {
      if (comunes < entran) { comunes++; tags[k] = 0; continue; }
      const fid = ferElegir(creds, f, valor, extra);
      if (!fid) { comunes++; if (sinCubrir === '') sinCubrir = f; }
      tags[k] = fid;
    }
    if (sinCubrir !== '' && Math.max(0, comunes - entran) > Math.max(0, comunesAntes - entran))
      ctx.out({ error: 'cupo_francos', cupo: round(cupo, 2), fecha: sinCubrir });
    try {
      await ctx.tx(async () => {
        for (const [, [f, fr]] of saca) {
          await ctx.db.ejecutar('DELETE FROM sue_asistencias WHERE emp_id = ? AND fecha = ? AND franja = ? AND franco = 1', emp, f, fr);
          await reemplazosLimpiarFranco(ctx, emp, f, fr);
        }
        for (const [k, [f, fr]] of nuevos) { const x = await asistenciaMarcar(ctx.db, emp, f, fr, 0, null, null, null, 1, intval(tags[k] ?? 0)); if (x !== '') throw new Error(x); }
      });
    } catch (ex) { if (ex instanceof Respuesta) throw ex; ctx.out({ error: mensaje(ex) }); }
    ctx.logExtra = { nombre: e.nombre, agregados: nuevos.map(([k]) => k), quitados: saca.map(([k]) => k) };
    ctx.out({ ok: true, agregados: nuevos.length, quitados: saca.length, porFeriado: Object.values(tags).filter((t) => t).length });
  },

  /* ---- Reemplazo de un franco o de un día de vacaciones ---- */
  reemplazo: async (ctx) => {
    const b = ctx.body();
    const aus = intval(b.empId ?? 0);
    const fecha = strval(b.fecha ?? '');
    let franja = intval(b.franja ?? 0);
    const repId = intval(b.reemplazoId ?? 0);
    const horas = round(floatval(strval(b.horas ?? 0).replace(/,/g, '.')), 2);
    const extra = !empty(b.extra) ? 1 : 0;
    const nota = mbSubstr(trim(strval(b.nota ?? '')), 0, 160);
    if (!fechaOk(fecha) || ![0, 1, 2].includes(franja)) ctx.out({ error: 'datos_invalidos' });
    const a = sacar(await empBasico(ctx, aus));
    if (!a) ctx.out({ error: 'empleado_inexistente' });
    if (await ctx.fechaCerrada(fecha)) ctx.out(CERRADO);
    if (horas < 0 || horas > 24) ctx.out({ error: 'horas_invalidas' });
    ctx.logExtra = { nombre: a.nombre };

    // ¿Por qué falta ese día? Vacaciones o franco (si no, no hay a quién reemplazar)
    const vac = await vacacionEn(ctx, aus, fecha);
    let motivo: string;
    if (vac) {
      motivo = 'vacaciones'; franja = 0;
    } else {
      const fr = await francosDelDia(ctx, aus, fecha);
      const nf = empFranjas(a);
      if (!fr.length) ctx.out({ error: 'no_falta_ese_dia' });
      motivo = 'franco';
      if (franja === 0 && fr.length < nf) franja = fr[0];              // solo tiene medio día de franco
      if (franja > 0 && !fr.includes(franja)) ctx.out({ error: 'no_falta_ese_turno' });
      if (franja > 0 && fr.length === nf && nf === 1) franja = 0;       // una sola franja = el día
    }
    if (repId > 0) {
      const r = sacar(await empBasico(ctx, repId));
      if (!r) ctx.out({ error: 'empleado_inexistente' });
      const err = await reemplazanteOk(ctx, a, r, fecha, franja);
      if (err !== '') ctx.out({ error: err });
      ctx.logExtra.reemplazo = r.nombre;
    }
    const local = await localEn(ctx, aus, fecha);
    await ctx.tx(async () => {
      if (motivo === 'franco') {
        // Un franco de día entero y uno de medio día no conviven para el mismo día
        if (franja === 0) await ctx.db.ejecutar("DELETE FROM sue_reemplazos WHERE ausente_id = ? AND fecha = ? AND motivo = 'franco' AND franja <> 0", aus, fecha);
        else await ctx.db.ejecutar("DELETE FROM sue_reemplazos WHERE ausente_id = ? AND fecha = ? AND motivo = 'franco' AND franja = 0", aus, fecha);
        if (repId <= 0) {
          await ctx.db.ejecutar('DELETE FROM sue_reemplazos WHERE ausente_id = ? AND fecha = ? AND franja = ?', aus, fecha, franja);
          return;
        }
      }
      await ctx.db.ejecutar(`INSERT INTO sue_reemplazos (fecha, franja, ausente_id, reemplazo_id, motivo, vac_id, manual, horas, extra, local_id, nota)
          VALUES (?,?,?,?,?,?,1,?,?,?,?)
          ON CONFLICT (ausente_id, fecha, franja) DO UPDATE SET reemplazo_id = EXCLUDED.reemplazo_id, motivo = EXCLUDED.motivo, vac_id = EXCLUDED.vac_id,
            manual = 1, horas = EXCLUDED.horas, extra = EXCLUDED.extra, local_id = EXCLUDED.local_id, nota = EXCLUDED.nota`,
        fecha, franja, aus, repId > 0 ? repId : null, motivo, vac ? intval(vac.id) : null, horas, extra, local, nota);
    });
    ctx.out({ ok: true });
  },

  /* ---- Un día de vacaciones vuelve al reemplazo del período ---- */
  reemplazo_restaurar: async (ctx) => {
    const b = ctx.body();
    const aus = intval(b.empId ?? 0);
    const fecha = strval(b.fecha ?? '');
    if (!fechaOk(fecha)) ctx.out({ error: 'datos_invalidos' });
    if (await ctx.fechaCerrada(fecha)) ctx.out(CERRADO);
    const vac = sacar(await vacacionEn(ctx, aus, fecha));
    if (!vac) ctx.out({ error: 'no_falta_ese_dia' });
    // Sin transacción, como la app: lo borrado queda borrado aunque falle lo que sigue
    await ctx.db.ejecutar('DELETE FROM sue_reemplazos WHERE ausente_id = ? AND fecha = ? AND vac_id = ?', aus, fecha, intval(vac.id));
    const res = await vacRegenerar(ctx, intval(vac.id));
    ctx.out({ ok: true, sinCubrir: res.sinCubrir });
  },

  /* ---- Vacaciones: cargar, cambiar el reemplazo del período, borrar ---- */
  vac_guardar: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0);
    const desde = strval(b.desde ?? '');
    if (!fechaOk(desde)) ctx.out({ error: 'fecha_invalida' });
    const repId = intval(b.reemplazoId ?? 0);
    if (repId > 0) {
      const rep = sacar(await empBasico(ctx, repId));
      if (!rep) ctx.out({ error: 'empleado_inexistente' });
      if (repId === emp) ctx.out({ error: 'mismo_empleado' });
      if (!TIPOS_REEMPLAZO.includes(rep.tipo)) ctx.out({ error: 'tipo_no_reemplaza' });
    }
    // Partidas en 2: la segunda parte viaja en desde2/hasta2 y cuenta para el mismo período; las dos juntas o nada
    let per = b.periodo !== undefined && b.periodo !== null && b.periodo !== '' ? intval(b.periodo) : null;
    const partes: [string, string][] = [[desde, strval(b.hasta ?? '')]];
    if (!empty(b.desde2) || !empty(b.hasta2)) {
      const d2 = strval(b.desde2 ?? '');
      if (!fechaOk(d2)) ctx.out({ error: 'fecha_invalida', parte: 2 });
      partes.push([d2, strval(b.hasta2 ?? '')]);
      if (per === null) per = vacPeriodoRegla(desde);   // las dos partes, al mismo año
    }
    const r = await ctx.tx(async () => {
      const ids: number[] = []; let dias = 0, quit = 0; let sinCubrir: string[] = [];
      for (const [i, [pd, ph]] of partes.entries()) {
        const x = await vacacionCrear(ctx, emp, pd, ph, strval(b.nota ?? ''), per);
        if (empty(x.ok)) ctx.out({ ...x, parte: i + 1 });
        ids.push(x.id); dias += x.dias; quit += x.francosQuitados;
        if (repId > 0) {
          await ctx.db.ejecutar('UPDATE sue_vacaciones SET reemplazo_id = ? WHERE id = ?', repId, x.id);
          sinCubrir = sinCubrir.concat((await vacRegenerar(ctx, x.id)).sinCubrir);
        }
      }
      return { ids, dias, quit, sinCubrir };
    });
    ctx.logExtra = { id: r.ids[0], ids: r.ids };
    ctx.out({ ok: true, id: r.ids[0], ids: r.ids, partes: r.ids.length, dias: r.dias, francosQuitados: r.quit, sinCubrir: r.sinCubrir });
  },
  vac_reemplazo: async (ctx) => {
    const b = ctx.body();
    const id = intval(b.vacId ?? 0);
    const repId = intval(b.reemplazoId ?? 0);
    const v = sacar(await ctx.db.fila<Fila>('SELECT emp_id, desde, hasta FROM sue_vacaciones WHERE id = ?', id));
    if (!v) ctx.out({ error: 'vacacion_inexistente' });
    if (await ctx.rangoCerrado(v.desde, v.hasta)) ctx.out(CERRADO);
    if (repId > 0) {
      const a = await empBasico(ctx, intval(v.emp_id)); const r = sacar(await empBasico(ctx, repId));
      if (!r) ctx.out({ error: 'empleado_inexistente' });
      // Lo básico tiene que andar (tipo); los días puntuales que no pueda quedan sin cubrir
      if (intval(r.id) === intval(a?.id)) ctx.out({ error: 'mismo_empleado' });
      if (!TIPOS_REEMPLAZO.includes(r.tipo)) ctx.out({ error: 'tipo_no_reemplaza' });
    }
    const res = await ctx.tx(async () => {
      await ctx.db.ejecutar('UPDATE sue_vacaciones SET reemplazo_id = ? WHERE id = ?', repId > 0 ? repId : null, id);
      return vacRegenerar(ctx, id);
    });
    ctx.out({ ok: true, dias: res.dias, sinCubrir: res.sinCubrir });
  },
  vac_borrar: async (ctx) => {
    const b = ctx.body();
    const id = intval(b.id ?? 0);
    if (!(await ctx.db.fila('SELECT emp_id, desde FROM sue_vacaciones WHERE id = ?', id))) ctx.out({ ok: true });
    const r = await vacacionBorrar(ctx, id);
    if (!empty(r.borrado)) ctx.logExtra = { empId: intval(r.borrado.emp_id), borrado: r.borrado };
    ctx.out(r);
  },
};

export async function atender(ctx: Ctx): Promise<void> {
  if (ctx.permiso('registros') < NIVEL_VER) ctx.out({ error: 'no_auth' }, 401);
  ctx.accion = ctx.get.accion ?? 'datos';
  // Ver alcanza para leer; todo lo que cambia algo pide "ver y editar"
  if (!SOLO_LEER.includes(ctx.accion) && ctx.permiso('registros') < NIVEL_EDITAR)
    ctx.out({ error: 'sin_permiso', detalle: 'Tenés Registros solo para ver.' }, 403);
  try {
    const fn = Object.prototype.hasOwnProperty.call(ACCIONES, ctx.accion) ? ACCIONES[ctx.accion] : null;
    if (!fn) ctx.out({ error: 'accion_desconocida' }, 400);
    await fn(ctx);
  } catch (e) {
    if (e instanceof Respuesta) throw e;
    ctx.out(errorInterno(e), 500);
  }
}

/** out(): todo lo que cambia algo y sale bien queda en el registro como 'reg_' + acción (el body y lo de logExtra). */
export function aRegistrar(ctx: Ctx, data: any) {
  if (SOLO_LEER.includes(ctx.accion) || !data || typeof data !== 'object' || empty(data.ok)) return null;
  return { accion: 'reg_' + ctx.accion, det: { ...ctx.body(), ...ctx.logExtra } };
}
