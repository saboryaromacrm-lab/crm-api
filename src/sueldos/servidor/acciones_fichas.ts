/**
 * Acciones de api.php (app de sueldos): fichas, liquidación mensual y semanal (movimientos, adelantos, horas extra,
 * sugerencias, asistencia), A pagar, vacaciones de la ficha, cierres, registro de cambios, pagos sueltos y turnos de
 * refuerzo. Cada una copia su `case` línea por línea (SQL pasado a Postgres).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Accion } from './api';
import { Ctx, idemReservar, idemYa } from './base';
import {
  ahoraAR, boolval, diaSemanaN, empty, fechaValida, floatval, hoyAR, intval, isArray, isNumeric, jsonPhp, lunesDe, mbStrlen, mbSubstr,
  round, strval, tiene, trim,
} from './php';
import {
  TIPOS_CON_FRANCOS, acuerdoCambiaCerrado, acuerdoTipoEn, asistenciaMarcarControlado, empBasico, histCambiaCerrado,
  mesesCerrados, turnoProblema, vacPeriodoValido, vacSaldo, vacTopeProblema, vacacionBorrar, vacacionCrear,
} from './registros_lib';
import { vacPeriodoRegla } from '../datos';

const MES_CERRADO = { error: 'mes_cerrado', detalle: 'Ese mes está cerrado. Para cambiarlo, reabrilo desde la Liq. mensual.' };
const FICHA_CAMBIO = { error: 'ficha_cambio', detalle: 'Otra persona guardó esta ficha mientras la editabas. Cerrá y volvé a abrirla para ver lo último (lo tuyo no se guardó).' };
const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

/** $x['k'] ?? …: lo que haya en esa clave si $x es un array (objeto o lista del JSON); si no, nada. */
export const g = (o: any, k: string): any => (o !== null && typeof o === 'object' ? o[k] : undefined);
/** foreach sobre un array de PHP (lista u objeto del JSON). */
export const vals = (x: any): any[] => (Array.isArray(x) ? x : x !== null && typeof x === 'object' ? Object.values(x) : []);
/** count() */
const cuenta = (x: any) => vals(x).length;
/** (array)$x: un escalar queda como lista de uno; null, vacío. */
export const comoArray = (x: any): any[] => (x === null || x === undefined ? [] : isArray(x) ? vals(x) : [x]);
/** json_encode(json_decode($x, true)): un objeto vacío o con claves 0..n-1 vuelve como lista. */
function comoPhp(x: any): any {
  if (Array.isArray(x)) return x.map(comoPhp);
  if (x === null || typeof x !== 'object') return x;
  const ks = Object.keys(x);
  if (ks.every((k, i) => k === String(i))) return ks.map((k) => comoPhp(x[k]));
  return Object.fromEntries(ks.map((k) => [k, comoPhp(x[k])]));
}
/** ON DUPLICATE KEY UPDATE c=VALUES(c), … en Postgres. */
const actualizar = (cols: string[]) => cols.map((x) => `${x} = EXCLUDED.${x}`).join(', ');

/* Montos y horas de la liquidación: números, nunca negativos (un "descuento" negativo sumaba plata) y con un tope
   razonable. Devuelve '' o el motivo. */
function montosNoValidos(b: any, campos: string[], yaGuardado: any = {}): string {
  const nom: Record<string, string> = { extra: 'las horas extra', adelantos: 'los adelantos', descuentos: 'los descuentos', valor: 'el sueldo', recBase: 'la base del recibo' };
  for (const c of campos) {
    const v = g(b, c);
    if (v === undefined || v === null || v === '') continue;
    if (!isNumeric(v) || !Number.isFinite(floatval(v))) return 'No se entiende ' + (nom[c] ?? c) + '.';
    // Un negativo que YA estaba guardado (de antes de esta regla) no bloquea guardar otro campo
    const ya = g(yaGuardado, c);
    if (floatval(v) < 0 && ya !== undefined && ya !== null && Math.abs(floatval(ya) - floatval(v)) < 0.005) continue;
    if (floatval(v) < 0) return 'No se aceptan números negativos en ' + (nom[c] ?? c) + '. Lo que se descuenta va en Descuentos, en positivo.';
    if (floatval(v) > 1e10) return 'El número de ' + (nom[c] ?? c) + ' es demasiado grande.';
  }
  return '';
}
/** ¿El período de una sugerencia ('aaaa-m' mensual, o el lunes) cae en un mes cerrado? */
async function sugCerrada(ctx: Ctx, scope: string, periodo: string): Promise<boolean> {
  if (scope === 's') return /^\d{4}-\d{2}-\d{2}$/.test(periodo) ? ctx.semanaCerrada(periodo) : false;
  const m = /^(\d{4})-(\d{1,2})$/.exec(periodo);
  return m ? ctx.mesCerrado(intval(m[1]), intval(m[2])) : false;
}

const TIPOS = ['mensual', 'semanal', 'porhora', 'libre', 'refuerzo', 'servicio'];
const REGS = ['negro', 'mixto', 'blanco'];
const porMes = (x: any[], y: any[]) => (x[0] * 12 + x[1]) - (y[0] * 12 + y[1]);

export const ACCIONES_FICHAS: Record<string, Accion> = {
  /* ---- Crear / actualizar empleado ---- */
  save_empleado: async (ctx) => {
    const b = ctx.body();
    const campos: Record<string, any> = {
      nombre: trim(b.nombre ?? ''),
      cargo: trim(b.cargo ?? ''),
      ingreso: boolval(b.ingreso ?? '') ? b.ingreso : null,
      tipo: TIPOS.includes(b.tipo ?? '') ? b.tipo : 'mensual',
      monto: floatval(b.monto ?? 0),
      horas_pactadas: floatval(b.horasPactadas ?? 0),
      valor_hora: floatval(b.valorHora ?? 0),
      hora_desde: b.horaDesde ?? '',
      hora_hasta: b.horaHasta ?? '',
      hora_desde2: b.horaDesde2 ?? '',
      hora_hasta2: b.horaHasta2 ?? '',
      dias_semana: intval(b.diasSemana ?? 0),
      activo: !empty(b.activo) ? 1 : 0,
      fecha_cierre: boolval(b.fechaCierre ?? '') ? b.fechaCierre : null,
      vig_anio: tiene(b, 'vigAnio') && b.vigAnio !== '' ? intval(b.vigAnio) : null,
      vig_mes: tiene(b, 'vigMes') && b.vigMes !== '' ? intval(b.vigMes) : null,
      en_asistencia: !empty(b.enAsistencia) ? 1 : 0,
      asist_default: tiene(b, 'asistDefault') && intval(b.asistDefault) === 0 ? 0 : 1,
      registracion: REGS.includes(b.registracion ?? '') ? b.registracion : 'negro',
      blanco_aprox: null,
      francos_mes: 0,
      // Bancarizado: solo tiene sentido si cobra algo por recibo
      banco: (!empty(b.banco) && ['mixto', 'blanco'].includes(b.registracion ?? '')) ? 1 : 0,
      negro_pct: null,
      // Solo los que tienen sueldo (mensual, semanal, por hora) cobran aguinaldo
      cobra_agui: !empty(b.cobraAgui) && ['mensual', 'semanal', 'porhora'].includes(b.tipo ?? '') ? 1 : 0,
    };
    if (campos.nombre === '') ctx.out({ error: 'nombre_vacio' });
    if (campos.monto < 0 || campos.horas_pactadas < 0 || campos.valor_hora < 0) ctx.out({ error: 'valor_invalido', detalle: 'Sueldo, horas y valor hora no pueden ser negativos.' });
    if (['mensual', 'semanal', 'porhora'].includes(campos.tipo) && !(campos.horas_pactadas > 0))
      ctx.out({ error: 'sin_horas', detalle: 'Poné las horas (más de 0): sin eso no hay valor hora para extras, feriados ni faltas.' });
    if (campos.ingreso !== null && !fechaValida(strval(campos.ingreso))) ctx.out({ error: 'fecha_invalida', detalle: 'Revisá la fecha de ingreso.' });
    if (campos.fecha_cierre !== null && !fechaValida(strval(campos.fecha_cierre))) ctx.out({ error: 'fecha_invalida', detalle: 'Revisá la fecha de baja.' });
    if (campos.ingreso && campos.fecha_cierre && campos.fecha_cierre < campos.ingreso) ctx.out({ error: 'fecha_invalida', detalle: 'La fecha de baja es anterior a la de ingreso.' });
    // Alta nueva: sin fecha de ingreso ni sueldo la liquidación sale mal (proporcional, aguinaldo, vacaciones)
    if (intval(b.id ?? 0) <= 0 && campos.tipo !== 'libre') {
      if (!campos.ingreso) ctx.out({ error: 'falta_ingreso', detalle: 'Poné la fecha de ingreso.' });
      const tieneSueldo = campos.monto > 0 || campos.valor_hora > 0 || (isArray(b.historial ?? null) && cuenta(b.historial) > 0);
      if (!tieneSueldo) ctx.out({ error: 'falta_sueldo', detalle: 'Poné el sueldo o el valor hora.' });
    }
    // SERVICIO: acuerdo mensual fijo y nada más ('banco' = se le paga por transferencia)
    if (campos.tipo === 'servicio') {
      campos.registracion = 'negro';
      campos.horas_pactadas = 0;
      campos.valor_hora = 0;
      campos.hora_desde = campos.hora_hasta = campos.hora_desde2 = campos.hora_hasta2 = '';
      campos.dias_semana = 0;
      campos.en_asistencia = 0;
      campos.banco = !empty(b.banco) ? 1 : 0;
    }
    // Mixto con % fijo: solo Mixto mensual, entre 1 y 200
    const np = b.negroPct ?? null;
    if (np !== null && np !== '' && floatval(np) > 0) {
      if (!isNumeric(np) || floatval(np) > 200) ctx.out({ error: 'negro_pct_invalido' });
      if (campos.registracion === 'mixto' && campos.tipo === 'mensual') campos.negro_pct = round(floatval(np), 2);
    }
    // Blanco aproximado: solo si cobra algo por recibo
    const ba = b.blancoAprox ?? null;
    if (campos.registracion !== 'negro' && ba !== null && ba !== '' && isNumeric(ba) && floatval(ba) > 0) campos.blanco_aprox = round(floatval(ba), 2);
    // Francos por mes: en TURNOS, enteros de 0 a 62
    let fm = b.francosMes ?? 0;
    if (fm === '' || fm === null) fm = 0;
    if (floatval(fm) > 0 && (b.francosUnidad ?? '') !== 'turno')
      ctx.out({ error: 'pantalla_vieja', detalle: 'Cambió cómo se cuentan los francos (ahora 1 franco = 1 turno de 4,5 hs). Recargá la página y volvé a guardar.' });
    if (!isNumeric(fm) || floatval(fm) < 0 || floatval(fm) > 62 || Math.abs(floatval(fm) - round(floatval(fm))) > 1e-9) ctx.out({ error: 'francos_invalidos' });
    campos.francos_mes = campos.tipo === 'servicio' ? 0 : intval(round(floatval(fm)));

    // Historial de sueldos: se valida ANTES de escribir nada
    let hist: [number, number, number][] | null = null;
    if (tiene(b, 'historial') && isArray(b.historial)) {
      hist = [];
      const vistos = new Set<string>();
      for (const h of vals(b.historial)) {
        const a = intval(g(h, 'anio') ?? 0), m = intval(g(h, 'mes') ?? -1), mo = floatval(g(h, 'monto') ?? 0);
        if (a < 2000 || a > 2100 || m < 0 || m > 11) ctx.out({ error: 'historial_fecha' });
        if (mo <= 0) ctx.out({ error: 'historial_monto' });
        if (vistos.has(`${a}-${m}`)) ctx.out({ error: 'historial_duplicado' });
        vistos.add(`${a}-${m}`);
        hist.push([a, m, mo]);
      }
      hist.sort(porMes);
    }

    // Historial del PLUS: pct entre 0 y 100; 0 = desactivado desde ese mes
    let plusNuevo: [number, number, number][] | null = null;
    if (tiene(b, 'plusHistorial') && isArray(b.plusHistorial)) {
      plusNuevo = [];
      const vistos = new Set<string>();
      for (const h of vals(b.plusHistorial)) {
        const a = intval(g(h, 'anio') ?? 0), m = intval(g(h, 'mes') ?? -1), p = g(h, 'pct') ?? null;
        if (a < 2000 || a > 2100 || m < 0 || m > 11) ctx.out({ error: 'plus_fecha' });
        if (!isNumeric(p) || floatval(p) < 0 || floatval(p) > 100) ctx.out({ error: 'plus_invalido' });
        if (vistos.has(`${a}-${m}`)) ctx.out({ error: 'plus_duplicado' });
        vistos.add(`${a}-${m}`);
        plusNuevo.push([a, m, round(floatval(p), 2)]);
      }
      plusNuevo.sort(porMes);
    }

    // ETAPAS DEL ACUERDO: lista completa, ordenada, sin fechas repetidas; la ficha coincide con la última
    let acNuevo: [string, string, number, number, number, string][] | null = null;
    if (tiene(b, 'acuerdoHistorial') && isArray(b.acuerdoHistorial)) {
      acNuevo = [];
      const vistos = new Set<string>();
      if (cuenta(b.acuerdoHistorial) > 24) ctx.out({ error: 'acuerdo_invalido', detalle: 'Demasiadas etapas del acuerdo.' });
      for (const h of vals(b.acuerdoHistorial)) {
        const dsd = strval(g(h, 'desde') ?? ''), tp = strval(g(h, 'tipo') ?? '');
        const mo = floatval(g(h, 'monto') ?? 0), hs = floatval(g(h, 'horasPactadas') ?? 0), vh = floatval(g(h, 'valorHora') ?? 0);
        if (!fechaValida(dsd)) ctx.out({ error: 'acuerdo_fecha', detalle: 'Revisá la fecha desde la que rige una etapa del acuerdo.' });
        if (vistos.size) {                                  // los cambios (no la etapa original)
          if (campos.ingreso && dsd < campos.ingreso) ctx.out({ error: 'acuerdo_fecha', detalle: 'El cambio de acuerdo no puede ser antes de la fecha de ingreso.' });
          if (dsd < '2026-09-01') ctx.out({ error: 'acuerdo_fecha', detalle: 'Los cambios de acuerdo con fecha rigen desde septiembre 2026.' });
          if (diaSemanaN(dsd) === 7) ctx.out({ error: 'acuerdo_fecha', detalle: 'El domingo no se trabaja: poné el cambio desde el lunes.' });
        }
        if (!['mensual', 'semanal', 'porhora'].includes(tp)) ctx.out({ error: 'acuerdo_invalido', detalle: 'Las etapas del acuerdo son mensual, semanal o por hora.' });
        if (mo < 0 || hs < 0 || vh < 0) ctx.out({ error: 'valor_invalido', detalle: 'Sueldo, horas y valor hora no pueden ser negativos.' });
        if (!(hs > 0)) ctx.out({ error: 'sin_horas', detalle: 'Cada etapa del acuerdo necesita sus horas (más de 0).' });
        if (tp === 'porhora' ? !(vh > 0) : !(mo > 0)) ctx.out({ error: 'falta_sueldo', detalle: 'Cada etapa del acuerdo necesita su sueldo, monto semanal o valor hora.' });
        if (vistos.has(dsd)) ctx.out({ error: 'acuerdo_duplicado', detalle: 'Hay dos etapas del acuerdo desde el mismo día. Dejá una sola.' });
        vistos.add(dsd);
        acNuevo.push([dsd, tp, round(mo, 2), round(hs, 2), round(vh, 2), mbSubstr(trim(strval(g(h, 'nota') ?? '')), 0, 160)]);
      }
      acNuevo.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
      // Entre mensual y por hora el cambio rige desde el 1°; entre dos semanales, desde un lunes
      for (let i = 1; i < acNuevo.length; i++) {
        if (acNuevo[i][1] !== 'semanal' && acNuevo[i - 1][1] !== 'semanal' && acNuevo[i][0].slice(8) !== '01')
          ctx.out({ error: 'acuerdo_fecha', detalle: 'Entre mensual y por hora el cambio de acuerdo rige desde el 1° de un mes.' });
        if (acNuevo[i][1] === 'semanal' && acNuevo[i - 1][1] === 'semanal' && diaSemanaN(acNuevo[i][0]) !== 1)
          ctx.out({ error: 'acuerdo_fecha', detalle: 'Entre dos acuerdos semanales el cambio rige desde un lunes.' });
      }
      if (acNuevo.length) {
        const ult = acNuevo[acNuevo.length - 1];
        if (ult[1] !== campos.tipo || Math.abs(ult[3] - campos.horas_pactadas) > 0.005)
          ctx.out({ error: 'acuerdo_invalido', detalle: 'La ficha tiene que quedar como la última etapa del acuerdo (tipo y horas).' });
      }
    }

    let regNuevo: [number, number, string, number | null][] | null = null;
    if (tiene(b, 'regHistorial') && isArray(b.regHistorial)) {
      regNuevo = [];
      const vistos = new Set<string>();
      for (const h of vals(b.regHistorial)) {
        const a = intval(g(h, 'anio') ?? 0), m = intval(g(h, 'mes') ?? -1), rg = strval(g(h, 'registracion') ?? '');
        let hp = g(h, 'negroPct') ?? null;
        if (a < 2000 || a > 2100 || m < 0 || m > 11) ctx.out({ error: 'reg_fecha' });
        if (!REGS.includes(rg)) ctx.out({ error: 'reg_invalida' });
        if (hp !== null && hp !== '' && (!isNumeric(hp) || floatval(hp) < 0 || floatval(hp) > 200)) ctx.out({ error: 'negro_pct_invalido' });
        hp = (rg === 'mixto' && campos.tipo === 'mensual' && hp !== null && hp !== '' && floatval(hp) > 0) ? round(floatval(hp), 2) : null;
        if (vistos.has(`${a}-${m}`)) ctx.out({ error: 'reg_duplicado' });
        vistos.add(`${a}-${m}`);
        regNuevo.push([a, m, rg, hp]);
      }
      regNuevo.sort(porMes);
    }

    let id = intval(b.id ?? 0);
    if (id > 0) {
      // ¿Otra persona guardó esta ficha mientras se editaba? (pestaña vieja)
      const verHoy = await ctx.db.columna('SELECT version FROM sue_empleados WHERE id = ?', id);
      if (verHoy === null) ctx.out({ error: 'empleado_inexistente' });
      if (tiene(b, 'version') && intval(b.version) !== intval(verHoy)) ctx.out(FICHA_CAMBIO);
      // Los historiales con fecha no pueden cambiar lo que regía en un mes CERRADO
      const cerr = await mesesCerrados(ctx);
      if (cerr.length) {
        const lee = async (sql: string, cols: string[]) => (await ctx.db.filas(sql, id)).map((r) => cols.map((c) => r[c]));
        const fichaVieja: any = (await ctx.db.fila('SELECT registracion, negro_pct FROM sue_empleados WHERE id = ?', id)) ?? { registracion: 'negro', negro_pct: null };
        const primero = (filas: any[][]) => (filas.length ? filas[0].slice(2) : null);
        const chequear = async (nuevo: any[][] | null, sql: string, cols: string[], que: string, base: string | null = null) => {
          if (nuevo === null) return;
          let viejo: any[][];
          try { viejo = await lee(sql, cols); } catch { return; }
          // Antes del primer renglón: 'primero' = rige el primero (sin historial, lo de la ficha)
          const [bV, bN] = base === 'primero' ? [primero(viejo) ?? [fichaVieja.registracion ?? 'negro', fichaVieja.negro_pct], primero(nuevo)] : [null, null];
          const idx = histCambiaCerrado(viejo, nuevo, cerr, bV, bN);
          if (idx !== null) {
            const txt = MESES[idx % 12] + ' ' + Math.floor(idx / 12);
            ctx.out({ error: 'afecta_cerrado', detalle: `Ese cambio de ${que} modifica ${txt}, que está cerrado. Poné que rija desde un mes abierto, o reabrí ${txt} desde la Liq. mensual.` });
          }
        };
        await chequear(hist, 'SELECT anio, mes, monto FROM sue_sueldos WHERE emp_id = ? ORDER BY anio, mes', ['anio', 'mes', 'monto'], 'sueldo');
        await chequear(plusNuevo, 'SELECT anio, mes, pct FROM sue_emp_plus WHERE emp_id = ? ORDER BY anio, mes', ['anio', 'mes', 'pct'], 'plus');
        await chequear(regNuevo, 'SELECT anio, mes, registracion, negro_pct FROM sue_emp_registracion WHERE emp_id = ? ORDER BY anio, mes', ['anio', 'mes', 'registracion', 'negro_pct'], 'situación de pago', 'primero');
        if (acNuevo !== null) {
          const fv: any = (await ctx.db.fila('SELECT tipo, monto, horas_pactadas, valor_hora FROM sue_empleados WHERE id = ?', id)) ?? { tipo: 'mensual', monto: 0, horas_pactadas: 0, valor_hora: 0 };
          let acViejo: any[][];
          try {
            acViejo = await lee('SELECT desde, tipo, monto, horas_pactadas, valor_hora FROM sue_emp_acuerdo WHERE emp_id = ? ORDER BY desde', ['desde', 'tipo', 'monto', 'horas_pactadas', 'valor_hora']);
          } catch { acViejo = []; }
          const idx = acuerdoCambiaCerrado(acViejo, acNuevo.map((x) => x.slice(0, 5)), cerr, [fv.tipo, fv.monto, fv.horas_pactadas, fv.valor_hora]);
          if (idx !== null) {
            const txt = MESES[idx % 12] + ' ' + Math.floor(idx / 12);
            ctx.out({ error: 'afecta_cerrado', detalle: `Ese cambio de acuerdo modifica ${txt}, que está cerrado. Poné que rija desde un mes abierto, o reabrí ${txt} desde la Liq. mensual.` });
          }
        }
      }
      const sql = 'UPDATE sue_empleados SET version=version+1, nombre=?,cargo=?,ingreso=?,tipo=?,monto=?,horas_pactadas=?,valor_hora=?,hora_desde=?,hora_hasta=?,hora_desde2=?,hora_hasta2=?,dias_semana=?,activo=?,fecha_cierre=?,vig_anio=?,vig_mes=?,en_asistencia=?,asist_default=?,registracion=?,blanco_aprox=?,francos_mes=?,banco=?,negro_pct=?,cobra_agui=? WHERE id=?';
      // Atómico: si otro guardó en el medio, la versión ya no coincide y no se toca nada
      const conVer = tiene(b, 'version');
      const n = conVer ? await ctx.db.ejecutar(sql + ' AND version=?', ...Object.values(campos), id, intval(b.version))
        : await ctx.db.ejecutar(sql, ...Object.values(campos), id);
      if (conVer && !n) ctx.out(FICHA_CAMBIO);
    } else {
      id = await ctx.db.insertar(`INSERT INTO sue_empleados (nombre,cargo,ingreso,tipo,monto,horas_pactadas,valor_hora,hora_desde,hora_hasta,hora_desde2,hora_hasta2,dias_semana,activo,fecha_cierre,vig_anio,vig_mes,en_asistencia,asist_default,registracion,blanco_aprox,francos_mes,banco,negro_pct,cobra_agui)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, ...Object.values(campos));
    }

    /* Se reemplazan los historiales y se sincroniza la ficha (vigencia = primer renglón, monto/valor hora = último),
       todo en UNA transacción: nada queda a medias. */
    if (hist !== null || plusNuevo !== null || regNuevo !== null || acNuevo !== null) {
      await ctx.tx(async () => {
        if (hist !== null) {
          await ctx.db.ejecutar('DELETE FROM sue_sueldos WHERE emp_id = ?', id);
          for (const h of hist) await ctx.db.ejecutar('INSERT INTO sue_sueldos (emp_id, anio, mes, monto) VALUES (?,?,?,?)', id, h[0], h[1], h[2]);
          if (hist.length) {
            const prim = hist[0], ult = hist[hist.length - 1];
            const campoSync = ['porhora', 'refuerzo'].includes(campos.tipo) ? 'valor_hora' : 'monto';
            await ctx.db.ejecutar(`UPDATE sue_empleados SET vig_anio=?, vig_mes=?, ${campoSync}=? WHERE id=?`, prim[0], prim[1], ult[2], id);
          }
        }
        if (regNuevo !== null) {
          await ctx.db.ejecutar('DELETE FROM sue_emp_registracion WHERE emp_id = ?', id);
          for (const h of regNuevo) await ctx.db.ejecutar('INSERT INTO sue_emp_registracion (emp_id, anio, mes, registracion, negro_pct) VALUES (?,?,?,?,?)', id, h[0], h[1], h[2], h[3]);
        }
        if (plusNuevo !== null) {
          await ctx.db.ejecutar('DELETE FROM sue_emp_plus WHERE emp_id = ?', id);
          for (const h of plusNuevo) await ctx.db.ejecutar('INSERT INTO sue_emp_plus (emp_id, anio, mes, pct) VALUES (?,?,?,?)', id, h[0], h[1], h[2]);
        }
        if (acNuevo !== null) {
          await ctx.db.ejecutar('DELETE FROM sue_emp_acuerdo WHERE emp_id = ?', id);
          for (const h of acNuevo) await ctx.db.ejecutar('INSERT INTO sue_emp_acuerdo (emp_id, desde, tipo, monto, horas_pactadas, valor_hora, nota) VALUES (?,?,?,?,?,?,?)', id, ...h);
        }
      });
    }
    ctx.out({ ok: true, id });
  },

  /* ---- Eliminar empleado ---- */
  delete_empleado: async (ctx) => {
    try {
      const n = await ctx.db.columna('SELECT nombre FROM sue_empleados WHERE id = ?', intval(ctx.body().id ?? 0));
      if (boolval(n)) ctx.logExtra = { nombre: n };
    } catch { /* como en la app */ }
    /* Borrar a alguien con historia se lleva todos sus pagos: se rechaza salvo 'forzar' (la app lo manda solo después
       de una confirmación escrita). Lo normal es darlo de baja. */
    const b = ctx.body();
    const id = intval(b.id ?? 0);
    if (empty(b.forzar)) {
      let n = 0;
      for (const t of ['movimientos', 'movimientos_sem', 'pagos_libres', 'turnos_refuerzo', 'recibos', 'asistencias', 'adelantos', 'horas_extra', 'feriado_emp'])
        n += intval(await ctx.db.columna(`SELECT COUNT(*) FROM sue_${t} WHERE emp_id = ?`, id));
      for (const sql of ['SELECT COUNT(*) FROM sue_reemplazos WHERE ausente_id = ? OR reemplazo_id = ?', 'SELECT COUNT(*) FROM sue_vacaciones WHERE emp_id = ? OR reemplazo_id = ?'])
        n += intval(await ctx.db.columna(sql, id, id));
      if (n > 0) ctx.out({ error: 'tiene_historia', registros: n });
    }
    // Si cubría a alguien, esos reemplazos quedan "sin cubrir" (no apuntan a nadie)
    await ctx.db.ejecutar('UPDATE sue_reemplazos SET reemplazo_id = NULL WHERE reemplazo_id = ?', id);
    await ctx.db.ejecutar('UPDATE sue_vacaciones SET reemplazo_id = NULL WHERE reemplazo_id = ?', id);
    await ctx.db.ejecutar('DELETE FROM sue_empleados WHERE id=?', id);
    ctx.out({ ok: true });
  },

  /* ---- Guardar movimiento mensual (upsert) ---- */
  save_mov: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0), anio = intval(b.anio ?? 0), mes = intval(b.mes ?? 0);
    const valor = tiene(b, 'valor') && b.valor !== '' ? floatval(b.valor) : null;
    const recBase = tiene(b, 'recBase') && b.recBase !== '' ? floatval(b.recBase) : null;
    if (emp <= 0 || mes < 0 || mes > 11 || anio < 2000 || anio > 2100) ctx.out({ error: 'datos_invalidos' });
    if (await ctx.mesCerrado(anio, mes)) ctx.out(MES_CERRADO);
    // SOLO LO QUE CAMBIÓ: con 'campos' se guardan únicamente esos datos (nadie pisa lo de otro)
    if (tiene(b, 'campos') && isArray(b.campos)) {
      const COL: Record<string, string> = { extra: 'extra', adelantos: 'adelantos', descuentos: 'descuentos', valor: 'valor', recBase: 'rec_base',
        plusOff: 'plus_off', propOff: 'prop_off', sacOff: 'sac_off' };
      const c = Object.entries(b.campos).filter(([k]) => Object.prototype.hasOwnProperty.call(COL, k));
      if (!c.length) ctx.out({ error: 'datos_invalidos' });
      const e = montosNoValidos(Object.fromEntries(c), ['extra', 'adelantos', 'descuentos', 'valor', 'recBase']);
      if (e !== '') ctx.out({ error: 'valor_invalido', detalle: e });
      const cols: string[] = [], vs: any[] = [];
      for (const [k, v] of c) {
        cols.push(COL[k]);
        vs.push(['valor', 'recBase'].includes(k) ? ((v === null || v === '') ? null : round(floatval(v), 2))
          : (['plusOff', 'propOff', 'sacOff'].includes(k) ? (!empty(v) ? 1 : 0) : round(floatval(v), 2)));
      }
      await ctx.db.ejecutar(`INSERT INTO sue_movimientos (emp_id, anio, mes, ${cols.join(',')}) VALUES (?,?,?${',?'.repeat(cols.length)})
        ON CONFLICT (emp_id, anio, mes) DO UPDATE SET ${actualizar(cols)}`, emp, anio, mes, ...vs);
      ctx.out({ ok: true });
    }
    const ya = await ctx.db.fila('SELECT extra, adelantos, descuentos FROM sue_movimientos WHERE emp_id = ? AND anio = ? AND mes = ?', emp, anio, mes);
    const e = montosNoValidos(b, ['extra', 'adelantos', 'descuentos', 'valor', 'recBase'], ya ?? {});
    if (e !== '') ctx.out({ error: 'valor_invalido', detalle: e });
    const cols = ['extra', 'adelantos', 'descuentos', 'valor', 'plus_off', 'prop_off', 'sac_off', 'rec_base'];
    await ctx.db.ejecutar(`INSERT INTO sue_movimientos (emp_id,anio,mes,${cols.join(',')}) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT (emp_id, anio, mes) DO UPDATE SET ${actualizar(cols)}`,
    emp, anio, mes, floatval(b.extra ?? 0), floatval(b.adelantos ?? 0), floatval(b.descuentos ?? 0), valor,
    !empty(b.plusOff) ? 1 : 0, !empty(b.propOff) ? 1 : 0, !empty(b.sacOff) ? 1 : 0, recBase);
    ctx.out({ ok: true });
  },

  /* ---- Guardar movimiento semanal (upsert) ---- */
  save_mov_sem: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0);
    const lunes = /^\d{4}-\d{2}-\d{2}$/.test(strval(b.lunes ?? '')) ? strval(b.lunes) : null;
    if (!lunes) return ctx.out({ error: 'fecha_invalida' });
    if (await ctx.semanaCerrada(lunes)) ctx.out(MES_CERRADO);
    if (tiene(b, 'campos') && isArray(b.campos)) {           // SOLO lo que cambió (ver save_mov)
      const COL: Record<string, string> = { extra: 'extra', adelantos: 'adelantos', descuentos: 'descuentos', valor: 'valor', pagado: 'pagado', plusOff: 'plus_off' };
      const c = Object.entries(b.campos).filter(([k]) => Object.prototype.hasOwnProperty.call(COL, k));
      if (!c.length) ctx.out({ error: 'datos_invalidos' });
      const e = montosNoValidos(Object.fromEntries(c), ['extra', 'adelantos', 'descuentos', 'valor']);
      if (e !== '') ctx.out({ error: 'valor_invalido', detalle: e });
      // Una fila NUEVA nace con el "pagado" de siempre: semana ya empezada = pagada
      const nueva = !c.some(([k]) => k === 'pagado')
        ? !(await ctx.db.fila('SELECT 1 FROM sue_movimientos_sem WHERE emp_id = ? AND lunes = ?', emp, lunes)) : false;
      const cols: string[] = [], vs: any[] = [];
      for (const [k, v] of c) {
        cols.push(COL[k]);
        vs.push(k === 'valor' ? ((v === null || v === '') ? null : round(floatval(v), 2))
          : (['pagado', 'plusOff'].includes(k) ? (!empty(v) ? 1 : 0) : round(floatval(v), 2)));
      }
      const insCols = [...cols], insVals = [...vs];
      if (nueva) { insCols.push('pagado'); insVals.push(lunes <= hoyAR() ? 1 : 0); }
      await ctx.db.ejecutar(`INSERT INTO sue_movimientos_sem (emp_id, lunes, ${insCols.join(',')}) VALUES (?,?${',?'.repeat(insCols.length)})
        ON CONFLICT (emp_id, lunes) DO UPDATE SET ${actualizar(cols)}`, emp, lunes, ...insVals);
      ctx.out({ ok: true });
    }
    const ya = await ctx.db.fila('SELECT extra, adelantos, descuentos FROM sue_movimientos_sem WHERE emp_id = ? AND lunes = ?', emp, lunes);
    const e = montosNoValidos(b, ['extra', 'adelantos', 'descuentos', 'valor'], ya ?? {});
    if (e !== '') ctx.out({ error: 'valor_invalido', detalle: e });
    const valorS = tiene(b, 'valor') && b.valor !== '' ? floatval(b.valor) : null;
    const cols = ['extra', 'adelantos', 'descuentos', 'pagado', 'valor', 'plus_off'];
    await ctx.db.ejecutar(`INSERT INTO sue_movimientos_sem (emp_id,lunes,${cols.join(',')}) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT (emp_id, lunes) DO UPDATE SET ${actualizar(cols)}`,
    emp, lunes, floatval(b.extra ?? 0), floatval(b.adelantos ?? 0), floatval(b.descuentos ?? 0), !empty(b.pagado) ? 1 : 0, valorS, !empty(b.plusOff) ? 1 : 0);
    ctx.out({ ok: true });
  },

  /* ---- Registrar ADELANTOS (varios de una vez): se valida todo y se guarda en una transacción ---- */
  save_adelantos: async (ctx) => {
    const b = ctx.body();
    if (await idemYa(ctx.db, b.idem ?? null)) ctx.out({ ok: true, n: 0, duplicado: true });   // reintento: ya estaba
    const items = b.items ?? null;
    if (!isArray(items) || !cuenta(items)) ctx.out({ error: 'sin_adelantos' });
    if (cuenta(items) > 200) ctx.out({ error: 'demasiados' });
    const filas: any[][] = [];
    for (const it of vals(items)) {
      const emp = intval(g(it, 'empId') ?? 0);
      let tipo = await ctx.db.columna('SELECT tipo FROM sue_empleados WHERE id = ?', emp) as string | null;
      if (!boolval(tipo)) ctx.out({ error: 'empleado_inexistente' });
      const fecha = strval(g(it, 'fecha') ?? '');
      if (!fechaValida(fecha)) ctx.out({ error: 'fecha_invalida' });
      tipo = await acuerdoTipoEn(ctx, emp, fecha, tipo as string);   // el acuerdo de ese día decide semana o mes
      const monto = g(it, 'monto') ?? null;
      if (!isNumeric(monto) || floatval(monto) <= 0 || floatval(monto) > 1000000000) ctx.out({ error: 'monto_invalido' });
      const nota = mbSubstr(trim(strval(g(it, 'nota') ?? '')), 0, 160);
      let anio: number | null = null, mes: number | null = null, lunes: string | null = null;
      if (tipo === 'semanal') {
        // Semanales: a la semana (lunes) que manda el front, que tiene que ser un lunes
        const l = strval(g(it, 'lunes') ?? '');
        if (!fechaValida(l) || diaSemanaN(l) !== 1) ctx.out({ error: 'semana_invalida' });
        lunes = l;
      } else {
        anio = intval(g(it, 'anio') ?? 0);
        mes = intval(g(it, 'mes') ?? -1);
        if (anio < 2000 || anio > 2100 || mes < 0 || mes > 11) ctx.out({ error: 'mes_invalido' });
      }
      if (lunes !== null ? await ctx.semanaCerrada(lunes) : await ctx.mesCerrado(anio as number, mes as number)) ctx.out(MES_CERRADO);
      const ext = tiene(it, 'extId') ? mbSubstr(trim(strval(it.extId)), 0, 40) : '';
      filas.push([emp, fecha, round(floatval(monto), 2), nota, anio, mes, lunes, ext === '' ? null : ext]);
    }
    const n = await ctx.tx(async () => {
      // Un reintento (se cortó la conexión) no los vuelve a guardar
      if (!(await idemReservar(ctx.db, b.idem ?? null, 'save_adelantos'))) return null;
      let n = 0;
      for (const f of filas) {
        if (f[7] !== null && await ctx.db.fila('SELECT 1 FROM sue_adelantos WHERE ext_id = ? FOR UPDATE', f[7])) continue;   // del ERP y ya importado
        await ctx.db.ejecutar('INSERT INTO sue_adelantos (emp_id, fecha, monto, nota, anio, mes, lunes, ext_id) VALUES (?,?,?,?,?,?,?,?)', ...f);
        n++;
      }
      return n;
    });
    if (n === null) ctx.out({ ok: true, n: 0, duplicado: true });
    ctx.out({ ok: true, n });
  },

  /* ---- "A pagar": tildar / destildar el sobre de uno o varios en un mes ---- */
  ap_tilde: async (ctx) => {
    const b = ctx.body();
    const anio = intval(b.anio ?? 0), mes = intval(b.mes ?? -1);
    if (anio < 2000 || anio > 2100 || mes < 0 || mes > 11) ctx.out({ error: 'mes_invalido' });
    const ids = comoArray(b.ids ?? []).map(intval).filter((x) => x > 0);
    if (!ids.length) ctx.out({ error: 'sin_empleados' });
    // INSERT IGNORE: tampoco falla si el empleado no existe (MySQL saltea la clave foránea)
    const sql = !empty(b.on)
      ? 'INSERT INTO sue_ap_tildes (emp_id, anio, mes) SELECT ?::int, ?::int, ?::int WHERE EXISTS (SELECT 1 FROM sue_empleados WHERE id = ?::int) ON CONFLICT DO NOTHING'
      : 'DELETE FROM sue_ap_tildes WHERE emp_id = ? AND anio = ? AND mes = ?';
    for (const id of ids) await (!empty(b.on) ? ctx.db.ejecutar(sql, id, anio, mes, id) : ctx.db.ejecutar(sql, id, anio, mes));
    ctx.out({ ok: true });
  },

  /* ---- Vacaciones: cargar un período ---- */
  save_vacacion: async (ctx) => {
    const b = ctx.body();
    const per = tiene(b, 'periodo') && b.periodo !== '' ? intval(b.periodo) : null;
    ctx.out(await vacacionCrear(ctx, intval(b.empId ?? 0), strval(b.desde ?? ''), strval(b.hasta ?? ''), strval(b.nota ?? ''), per));
  },
  /* A qué año cuentan unas vacaciones ya cargadas (solo la cuenta de días: se corrige aunque el mes esté cerrado) */
  vac_periodo: async (ctx) => {
    const b = ctx.body();
    const v: any = await ctx.db.fila('SELECT id, emp_id, desde, hasta, periodo FROM sue_vacaciones WHERE id = ?', intval(b.id ?? 0));
    if (!v) ctx.out({ error: 'no_existe' });
    const per = intval(b.periodo ?? 0);
    if (!vacPeriodoValido(per, v.desde)) ctx.out({ error: 'periodo_invalido' });
    await ctx.tx(async () => {
      const s = await vacSaldo(ctx, intval(v.emp_id), per, intval(v.id), true);
      const dias = intval(await ctx.db.columna('SELECT dias FROM sue_vacaciones WHERE id = ?', intval(v.id)));
      const p = vacTopeProblema(s.corr, s.tomados, dias, per);
      if (p) ctx.out(p);
      await ctx.db.ejecutar('UPDATE sue_vacaciones SET periodo = ? WHERE id = ?', per, intval(v.id));
    });
    ctx.logExtra = { empId: intval(v.emp_id), desde: v.desde, hasta: v.hasta, antes: v.periodo === null ? vacPeriodoRegla(v.desde) : intval(v.periodo) };
    ctx.out({ ok: true });
  },
  /* Vacaciones YA TOMADAS cargadas a mano (sin fechas): respetan el tope de "le corresponden" */
  vac_manual_guardar: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0), per = intval(b.periodo ?? 0);
    const dias = b.dias ?? null;
    const e: any = await empBasico(ctx, emp);
    if (!e) ctx.out({ error: 'empleado_inexistente' });
    if (!TIPOS_CON_FRANCOS.includes(e.tipo)) ctx.out({ error: 'tipo_sin_vacaciones' });
    if (per < 2000 || per > 2100) ctx.out({ error: 'periodo_invalido' });
    if (!isNumeric(dias) || floatval(dias) !== Math.floor(floatval(dias)) || intval(dias) < 1 || intval(dias) > 60)
      ctx.out({ error: 'dias_invalidos', detalle: 'Poné un número entero de días, de 1 a 60.' });
    const nota = mbSubstr(trim(strval(b.nota ?? '')), 0, 160);
    const id = await ctx.tx(async () => {
      const s = await vacSaldo(ctx, emp, per, 0, true);
      const p = vacTopeProblema(s.corr, s.tomados, intval(dias), per);
      if (p) ctx.out(p);
      return ctx.db.insertar('INSERT INTO sue_vac_manual (emp_id, periodo, dias, nota) VALUES (?,?,?,?)', emp, per, intval(dias), nota);
    });
    ctx.logExtra = { nombre: e.nombre, id };
    ctx.out({ ok: true, id });
  },
  vac_manual_borrar: async (ctx) => {
    const id = intval(ctx.body().id ?? 0);
    const row: any = await ctx.db.fila('SELECT id, emp_id, periodo, dias, nota FROM sue_vac_manual WHERE id = ?', id);
    if (!row) ctx.out({ ok: true });
    await ctx.db.ejecutar('DELETE FROM sue_vac_manual WHERE id = ?', id);
    ctx.logExtra = { empId: intval(row.emp_id), borrado: row };
    ctx.out({ ok: true });
  },
  /* Cuántos días de vacaciones le corresponden en un año (a mano). Vacío = sin cargar (se borra). */
  vac_corresponde: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0), per = intval(b.periodo ?? 0);
    const e = await empBasico(ctx, emp);
    if (!e) ctx.out({ error: 'empleado_inexistente' });
    if (per < 2000 || per > 2100) ctx.out({ error: 'periodo_invalido' });
    const antes = await ctx.db.columna('SELECT dias FROM sue_vac_corresponden WHERE emp_id = ? AND periodo = ?', emp, per);
    ctx.logExtra = { antes: antes === null ? null : intval(antes) };
    const dias = b.dias ?? null;
    const tom = (await vacSaldo(ctx, emp, per)).tomados;
    if (tom > 0 && (dias === null || dias === '' || (isNumeric(dias) && intval(dias) < tom)))
      ctx.out({ error: 'menos_que_tomadas', tomados: tom,
        detalle: `En ${per} ya tiene ${tom} días de vacaciones tomados (con fechas o a mano): no le pueden corresponder menos. Si alguno está mal, borralo o pasalo a otro período.` });
    if (dias === null || dias === '') {
      await ctx.db.ejecutar('DELETE FROM sue_vac_corresponden WHERE emp_id = ? AND periodo = ?', emp, per);
      ctx.out({ ok: true });
    }
    if (!isNumeric(dias) || floatval(dias) !== Math.floor(floatval(dias)) || intval(dias) < 0 || intval(dias) > 60)
      ctx.out({ error: 'dias_invalidos', detalle: 'Poné un número entero de días, de 0 a 60.' });
    await ctx.db.ejecutar('INSERT INTO sue_vac_corresponden (emp_id, periodo, dias) VALUES (?,?,?) ON CONFLICT (emp_id, periodo) DO UPDATE SET dias = EXCLUDED.dias', emp, per, intval(dias));
    ctx.out({ ok: true });
  },
  delete_vacacion: async (ctx) => {
    const r: any = await vacacionBorrar(ctx, intval(ctx.body().id ?? 0));   // también borra sus reemplazos
    if (!empty(r.borrado)) ctx.logExtra = { empId: intval(r.borrado.emp_id), borrado: r.borrado };
    ctx.out(r);
  },

  /* ---- CERRAR un mes (solo meses terminados): se guarda la foto que arma la app, tal cual ---- */
  cerrar_mes: async (ctx) => {
    const b = ctx.body();
    const anio = intval(b.anio ?? 0), mes = intval(b.mes ?? -1);
    if (anio < 2000 || anio > 2100 || mes < 0 || mes > 11) ctx.out({ error: 'mes_invalido' });
    const hoy = ahoraAR();
    if (anio * 12 + mes >= hoy.anio * 12 + hoy.mes1 - 1) ctx.out({ error: 'mes_no_termino' });
    if (await ctx.mesCerrado(anio, mes)) ctx.out({ error: 'ya_cerrado' });
    const foto = b.foto ?? null;
    if (!isArray(foto) || !tiene(foto, 'filas') || !isArray(g(foto, 'filas'))) ctx.out({ error: 'sin_foto' });
    const costo = floatval(g(g(foto, 'totales'), 'costo') ?? 0);
    await ctx.db.ejecutar('INSERT INTO sue_cierres (anio, mes, quien, costo, foto) VALUES (?,?,?,?,?)', anio, mes, ctx.quienSoy(), round(costo, 2), jsonPhp(comoPhp(foto)));
    ctx.logExtra = { costo };
    ctx.out({ ok: true });
  },

  /* ---- REABRIR un mes cerrado (con motivo, queda en el registro) ---- */
  reabrir_mes: async (ctx) => {
    const b = ctx.body();
    const anio = intval(b.anio ?? 0), mes = intval(b.mes ?? -1);
    const motivo = trim(strval(b.motivo ?? ''));
    if (mbStrlen(motivo) < 3) ctx.out({ error: 'falta_motivo' });
    if (!(await ctx.db.ejecutar('DELETE FROM sue_cierres WHERE anio = ? AND mes = ?', anio, mes))) ctx.out({ error: 'no_estaba_cerrado' });
    ctx.out({ ok: true });
  },

  /* ---- REGISTRO de cambios (los últimos, con filtro de fechas) ---- */
  registro: async (ctx) => {
    const b = ctx.body();
    const desde = /^\d{4}-\d{2}-\d{2}$/.test(strval(b.desde ?? '')) ? strval(b.desde) + ' 00:00:00' : '2000-01-01 00:00:00';
    const hasta = /^\d{4}-\d{2}-\d{2}$/.test(strval(b.hasta ?? '')) ? strval(b.hasta) + ' 23:59:59' : '2100-01-01 00:00:00';
    // Como MySQL con la columna TIMESTAMP: una fecha que no existe (2026-13-45) o que pasa del 19/01/2038 no se puede
    // comparar y no devuelve nada (así, sin «hasta», la app devuelve el registro vacío: se copia tal cual).
    const usable = (x: string) => fechaValida(x.slice(0, 10)) && x <= '2038-01-19 03:14:07';
    const filas = !usable(desde) || !usable(hasta) ? []
      : await ctx.db.filas('SELECT id, fecha, quien, accion, emp_id, detalle FROM sue_registro WHERE fecha BETWEEN ?::timestamp AND ?::timestamp ORDER BY id DESC LIMIT 1000', desde, hasta);
    const rows = filas.map((r) => {
      let det: any = null;
      try { det = comoPhp(JSON.parse(strval(r.detalle))); } catch { det = null; }
      return { id: intval(r.id), fecha: r.fecha, quien: r.quien, accion: r.accion, empId: r.emp_id === null ? null : intval(r.emp_id), detalle: det };
    });
    ctx.out({ registro: rows });
  },

  /* ---- Registrar UNA hora extra: un semanal va a su semana, el resto al mes ---- */
  save_horas_extra: async (ctx) => {
    const b = ctx.body();
    if (await idemYa(ctx.db, b.idem ?? null)) ctx.out({ ok: true, duplicado: true });   // reintento: ya estaba
    const emp = intval(b.empId ?? 0);
    let tipo = await ctx.db.columna('SELECT tipo FROM sue_empleados WHERE id = ?', emp) as string | null;
    if (!boolval(tipo)) ctx.out({ error: 'empleado_inexistente' });
    const fecha = strval(b.fecha ?? '');
    if (!fechaValida(fecha)) ctx.out({ error: 'fecha_invalida' });
    if (fecha > hoyAR()) ctx.out({ error: 'fecha_futura' });
    tipo = await acuerdoTipoEn(ctx, emp, fecha, tipo as string);
    if (!['mensual', 'porhora', 'refuerzo', 'semanal'].includes(tipo)) ctx.out({ error: 'sin_horas_extra' });
    const horas = b.horas ?? null;
    if (!isNumeric(horas) || floatval(horas) <= 0 || floatval(horas) > 100) ctx.out({ error: 'horas_invalidas' });
    const nota = mbSubstr(trim(strval(b.nota ?? '')), 0, 160);
    let anio: number | null = null, mes: number | null = null, lunes: string | null = null;
    if (tipo === 'semanal') {
      lunes = lunesDe(fecha);
      if (await ctx.semanaCerrada(lunes)) ctx.out({ error: 'mes_cerrado', detalle: 'Esa semana cae en un mes cerrado. Para cambiarlo, reabrilo desde la Liq. mensual.' });
    } else {
      anio = intval(fecha.slice(0, 4)); mes = intval(fecha.slice(5, 7)) - 1;
      if (await ctx.mesCerrado(anio, mes)) ctx.out(MES_CERRADO);
    }
    const ok = await ctx.tx(async () => {
      if (!(await idemReservar(ctx.db, b.idem ?? null, 'save_horas_extra'))) return false;
      await ctx.db.ejecutar('INSERT INTO sue_horas_extra (emp_id, fecha, horas, nota, anio, mes, lunes) VALUES (?,?,?,?,?,?,?)',
        emp, fecha, round(floatval(horas), 2), nota, anio, mes, lunes);
      return true;
    });
    if (!ok) ctx.out({ ok: true, duplicado: true });
    ctx.out({ ok: true });
  },

  /* ---- Borrar UNA hora extra registrada ---- */
  delete_horas_extra: async (ctx) => {
    const b = ctx.body();
    // Los DECIMAL como texto, como los da PDO (así queda igual en el registro)
    const row: any = await ctx.db.fila('SELECT emp_id AS "empId", fecha, horas::text AS horas, nota, anio, mes, lunes FROM sue_horas_extra WHERE id = ?', intval(b.id ?? 0));
    if (row) {
      if (row.lunes ? await ctx.semanaCerrada(row.lunes) : await ctx.mesCerrado(intval(row.anio), intval(row.mes))) ctx.out(MES_CERRADO);
      ctx.logExtra = { empId: intval(row.empId), borrado: row };
    }
    const n = await ctx.db.ejecutar('DELETE FROM sue_horas_extra WHERE id = ?', intval(b.id ?? 0));
    ctx.out({ ok: true, borrados: n });
  },

  /* ---- Borrar UN adelanto registrado. En el ERP (10/12/2026), uno que vino de la caja queda descartado: si no, el
     servidor lo vuelve a traer solo mientras siga en la caja (adelantos_caja.ts). ---- */
  delete_adelanto: async (ctx) => {
    const b = ctx.body();
    const row: any = await ctx.db.fila('SELECT emp_id AS "empId", fecha, monto::text AS monto, anio, mes, lunes, ext_id FROM sue_adelantos WHERE id = ?', intval(b.id ?? 0));
    let ext: string | null = null;
    if (row) {
      if (row.lunes ? await ctx.semanaCerrada(row.lunes) : await ctx.mesCerrado(intval(row.anio), intval(row.mes))) ctx.out(MES_CERRADO);
      ext = row.ext_id === null ? null : String(row.ext_id);
      delete row.ext_id;
      ctx.logExtra = { empId: intval(row.empId), borrado: row, ...(ext ? { extId: ext } : {}) };
    }
    const n = await ctx.tx(async () => {
      const n = await ctx.db.ejecutar('DELETE FROM sue_adelantos WHERE id = ?', intval(b.id ?? 0));
      if (n && ext) await ctx.db.ejecutar('INSERT INTO sue_adelantos_descartados (ext_id, quien) VALUES (?, ?) ON CONFLICT (ext_id) DO NOTHING', ext, ctx.quienSoy());
      return n;
    });
    ctx.out({ ok: true, borrados: n });
  },

  /* ---- Registrar pago a empleado libre (o a alguien suelto, con nombre) ---- */
  save_pago_libre: async (ctx) => {
    const b = ctx.body();
    if (await idemYa(ctx.db, b.idem ?? null)) ctx.out({ ok: true, duplicado: true });   // reintento: ya estaba
    const emp = intval(b.empId ?? 0);
    let nombre = mbSubstr(trim(b.nombre ?? ''), 0, 160);
    const fecha = fechaValida(b.fecha ?? '') ? b.fecha as string : null;
    const monto = floatval(b.monto ?? 0);
    const nota = mbSubstr(trim(b.nota ?? ''), 0, 255);
    if (!fecha) return ctx.out({ error: 'fecha_invalida' });
    if (monto <= 0 || monto > 1e9) ctx.out({ error: 'monto_invalido' });
    if (await ctx.fechaCerrada(fecha)) ctx.out(MES_CERRADO);
    // O es un empleado cargado, o es alguien suelto con nombre. Uno u otro.
    if (emp > 0) nombre = '';
    else if (nombre === '') ctx.out({ error: 'falta_nombre' });
    const nuevoId = await ctx.tx(async () => {
      if (!(await idemReservar(ctx.db, b.idem ?? null, 'save_pago_libre'))) return null;
      return ctx.db.insertar('INSERT INTO sue_pagos_libres (emp_id, nombre, fecha, monto, nota) VALUES (?,?,?,?,?)', emp > 0 ? emp : null, nombre, fecha, monto, nota);
    });
    if (nuevoId === null) ctx.out({ ok: true, duplicado: true });
    ctx.out({ ok: true, id: nuevoId });
  },

  /* ---- Eliminar pago libre ---- */
  delete_pago_libre: async (ctx) => {
    const b = ctx.body();
    const row: any = await ctx.db.fila('SELECT emp_id AS "empId", nombre, fecha, monto::text AS monto, nota FROM sue_pagos_libres WHERE id = ?', intval(b.id ?? 0));
    if (row) {
      if (await ctx.fechaCerrada(row.fecha)) ctx.out(MES_CERRADO);
      ctx.logExtra = { empId: intval(row.empId), borrado: row };
    }
    await ctx.db.ejecutar('DELETE FROM sue_pagos_libres WHERE id=?', intval(b.id ?? 0));
    ctx.out({ ok: true });
  },

  /* ---- Registrar turno de refuerzo ---- */
  save_turno_refuerzo: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0);
    if (await idemYa(ctx.db, b.idem ?? null)) ctx.out({ ok: true, duplicado: true });   // reintento: ya estaba
    const fecha = fechaValida(b.fecha ?? '') ? b.fecha as string : null;
    const desde = strval(b.desde ?? ''), hasta = strval(b.hasta ?? '');
    if (!emp || !fecha) return ctx.out({ error: 'datos_invalidos' });
    if (await ctx.fechaCerrada(fecha)) ctx.out(MES_CERRADO);
    const ya = await ctx.db.filas('SELECT desde, hasta FROM sue_turnos_refuerzo WHERE emp_id = ? AND fecha = ? ORDER BY id', emp, fecha);
    const tp = turnoProblema(desde, hasta, !empty(b.cruzaMedianoche), ya);
    if (tp !== '') ctx.out({ error: tp });
    const nuevoId = await ctx.tx(async () => {
      if (!(await idemReservar(ctx.db, b.idem ?? null, 'save_turno_refuerzo'))) return null;
      return ctx.db.insertar('INSERT INTO sue_turnos_refuerzo (emp_id, fecha, desde, hasta) VALUES (?,?,?,?)', emp, fecha, desde, hasta);
    });
    if (nuevoId === null) ctx.out({ ok: true, duplicado: true });
    ctx.out({ ok: true, id: nuevoId });
  },

  /* ---- Eliminar turno de refuerzo ---- */
  delete_turno_refuerzo: async (ctx) => {
    const b = ctx.body();
    const row: any = await ctx.db.fila('SELECT emp_id AS "empId", fecha, desde, hasta FROM sue_turnos_refuerzo WHERE id = ?', intval(b.id ?? 0));
    if (row) {
      if (await ctx.fechaCerrada(row.fecha)) ctx.out(MES_CERRADO);
      ctx.logExtra = { empId: intval(row.empId), borrado: row };
    }
    await ctx.db.ejecutar('DELETE FROM sue_turnos_refuerzo WHERE id=?', intval(b.id ?? 0));
    ctx.out({ ok: true });
  },

  /* ---- Guardar el estado de una sugerencia (upsert) ---- */
  save_sug: async (ctx) => {
    const b = ctx.body();
    const scope = (b.scope ?? '') === 's' ? 's' : 'm';
    const empId = intval(b.empId ?? 0);
    const periodo = strval(b.periodo ?? '');
    const tipo = ['faltas', 'hsmas', 'hsmenos', 'debe'].includes(b.tipo ?? '') ? b.tipo : '';
    // 'aaaa-mes' (mensual) o fecha ISO del lunes (semanal)
    const perOk = scope === 'm' ? /^\d{4}-\d{1,2}$/.test(periodo) : /^\d{4}-\d{2}-\d{2}$/.test(periodo);
    if (!empId || !tipo || !perOk) ctx.out({ error: 'datos_invalidos' });
    if (await sugCerrada(ctx, scope, periodo)) ctx.out(MES_CERRADO);
    await ctx.db.ejecutar(`INSERT INTO sue_sugerencias (scope, emp_id, periodo, tipo, cant, n, monto, descartado)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT (scope, emp_id, periodo, tipo) DO UPDATE SET cant = EXCLUDED.cant, n = EXCLUDED.n, monto = EXCLUDED.monto, descartado = EXCLUDED.descartado`,
    scope, empId, periodo, tipo, floatval(b.cant ?? 0), intval(b.n ?? 0), floatval(b.monto ?? 0), !empty(b.descartado) ? 1 : 0);
    ctx.out({ ok: true });
  },

  /* ---- Borrar el estado de una sugerencia (deshacer / reactivar) ---- */
  delete_sug: async (ctx) => {
    const b = ctx.body();
    const scope = (b.scope ?? '') === 's' ? 's' : 'm';
    if (await sugCerrada(ctx, scope, strval(b.periodo ?? ''))) ctx.out(MES_CERRADO);
    await ctx.db.ejecutar('DELETE FROM sue_sugerencias WHERE scope=? AND emp_id=? AND periodo=? AND tipo=?', scope, intval(b.empId ?? 0), strval(b.periodo ?? ''), strval(b.tipo ?? ''));
    ctx.out({ ok: true });
  },

  /* ---- Marcar presente/ausente desde la liquidación ---- */
  marcar_asistencia: async (ctx) => {
    const b = ctx.body();
    if (await ctx.fechaCerrada(strval(b.fecha ?? ''))) ctx.out(MES_CERRADO);
    const fer = { v: null as number | null };
    const err = await asistenciaMarcarControlado(ctx, intval(b.empId ?? 0), strval(b.fecha ?? ''), intval(b.franja ?? 1), !empty(b.estado) ? 1 : 0,
      tiene(b, 'desde') ? strval(b.desde) : null, tiene(b, 'hasta') ? strval(b.hasta) : null, b.ajuste ?? null, !empty(b.franco) ? 1 : 0, fer);
    if (err !== '') ctx.out({ error: err });
    ctx.out({ ok: true, ferId: intval(fer.v ?? 0) });
  },
};
