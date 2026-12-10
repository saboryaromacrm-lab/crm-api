// @ts-nocheck
/* ============================================================================================
   MOTOR DE SUELDOS — GENERADO, NO EDITAR A MANO.
   Copiado tal cual de la pantalla de Sueldos (crm-dashboard/public/sueldos-pantallas/assets/js/app.js) por
   scripts/generar-motor-sueldos.mjs: 123 funciones, las de totalesMes, cuadroMes, cierreDe, localDeEmp, resumenAPagar, apLeer, apPagado, aguiDeudas, destinoAdelantoCaja y lo que usan.
   Para cambiar una cuenta se cambia en ese app.js y se vuelve a generar.
   Plata en PESOS (con decimales, como la pantalla).
   ============================================================================================ */

/** Un motor con los datos de 'list' (los de la pantalla). 'hoy' manda qué meses ya terminaron, como el reloj de la pantalla. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function crearMotor(hoy: Date = new Date()): any {
  const HOY = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate());
  const ANIO = HOY.getFullYear();
  const MES_TRABAJO = new Date(ANIO, HOY.getMonth() - 1, 1).getMonth();
  const ANIO_TRABAJO = new Date(ANIO, HOY.getMonth() - 1, 1).getFullYear();
  const YO = { id: 0, nombre: 'Dueño', dueno: true, montos: true, permisos: {} };
  let empleados = null, mov = null, movSem = null, asist = null, pagos = null, turnos = null, recibos = null, sugMap = null, sueldos = null, plusHist = null, regHist = null, apTildes = null, vacaciones = null, vacCorr = null, vacManual = null, acuerdoHist = null, cierres = null, reemplazosReg = null, locales = null, empLocal = null, feriados = null, feriadoTrab = null, aguinaldos = null, aguiPagos = null, aguiRecibos = null, pagosCaja = null, adelCajaPend = null, cacheMesDatos = null, adelantosReg = null, horasExtraReg = null;

  const SEMANAS_MES = 4;
  const DIAS_LABORALES = 6;
  const MESES = ["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
  function horasEntre(desde, hasta) {
    if (!desde || !hasta) return 0;
    const [hd, md] = desde.split(":").map(Number);
    const [hh, mh] = hasta.split(":").map(Number);
    let mins = (hh * 60 + mh) - (hd * 60 + md);
    if (mins < 0) mins += 24 * 60;
    return mins / 60;
  }
  const r2 = (n) => Math.round((+n || 0) * 100) / 100;
  function isoDate(d) {
    const y = d.getFullYear(), m = String(d.getMonth()+1).padStart(2,"0"), day = String(d.getDate()).padStart(2,"0");
    return `${y}-${m}-${day}`;
  }
  function getLunes(date) {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const day = d.getDay(); const diff = day === 0 ? -6 : 1 - day;
    d.setDate(d.getDate() + diff); return d;
  }
  function addDias(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
  const fmtDia = (d) => `${String(d.getDate()).padStart(2,"0")}/${String(d.getMonth()+1).padStart(2,"0")}`;
  const ks = (empId, lunesISO) => `${empId}|${lunesISO}`;
  const k = (empId, anio, mes) => `${empId}-${anio}-${mes}`;
  function semanasDelMes(anio, mes) {
    const ultimo = new Date(anio, mes + 1, 0);
    let lunes = getLunes(new Date(anio, mes, 1));
    const out = [];
    while (lunes.getTime() <= ultimo.getTime()) {
      let diasEnMes = 0;
      for (let i = 0; i < DIAS_LABORALES; i++) {
        const d = addDias(lunes, i);
        if (d.getFullYear() === anio && d.getMonth() === mes) diasEnMes++;
      }
      if (diasEnMes > 0) out.push({ lunes: new Date(lunes), diasEnMes });
      lunes = addDias(lunes, 7);
    }
    return out;
  }
  function empCuentaFecha(emp, refDate) {
    if (+emp.activo !== 0) return true;          // activo => siempre cuenta
    if (!emp.fechaCierre) return false;          // inactivo sin cierre => no cuenta
    const fc = new Date(emp.fechaCierre + "T00:00:00");
    return refDate.getTime() <= fc.getTime();    // inactivo con cierre => hasta esa fecha
  }
  const empCuentaMes = (emp, anio, mes) => empCuentaFecha(emp, new Date(anio, mes, 1));
  const empCuentaSemana = (emp, lunes) => empCuentaFecha(emp, lunes);
  const tieneInicio = (emp) => emp.vigAnio != null && emp.vigMes != null;
  function antesDelInicioMes(emp, anio, mes) {
    if (!tieneInicio(emp)) return false;
    return (anio * 12 + mes) < (emp.vigAnio * 12 + emp.vigMes);
  }
  function antesDelInicioSemana(emp, lunes) {
    if (!tieneInicio(emp)) return false;
    const ini = new Date(emp.vigAnio, emp.vigMes, 1);
    if (lunes.getTime() >= ini.getTime()) return false;
    const cruza = addDias(lunes, DIAS_LABORALES - 1).getTime() >= ini.getTime();
    return !(cruza && emp.ingreso && emp.ingreso >= isoDate(lunes));
  }
  function sueldoVigente(emp, anio, mes) {
    const lista = sueldos[emp.id];
    if (!lista || !lista.length) return null;
    const idx = anio * 12 + mes, et = emp._etapa;
    let val = null;
    for (const s of lista) {
      const i = s.anio * 12 + s.mes;
      if (et && (i < et.idxDesde || (et.idxHasta != null && i > et.idxHasta))) continue;   // de otra etapa
      if (i <= idx) val = +s.monto; else break;
    }
    return val;
  }
  function valorBaseMes(emp, anio, mes) {
    const rec = mov[k(emp.id, anio, mes)];
    if (rec && rec.valor != null && rec.valor !== "") return +rec.valor;
    if (mesEnCursoOFuturo(anio, mes)) return null;
    const h = sueldoVigente(emp, anio, mes);
    if (h != null) return h;
    return (emp.tipo === "porhora" || emp.tipo === "refuerzo") ? emp.valorHora : emp.monto;
  }
  function valorBaseSemana(emp, lunes) {
    const targetISO = isoDate(lunes);
    const startISO = tieneInicio(emp) ? isoDate(new Date(emp.vigAnio, emp.vigMes, 1)) : "0000-00-00";
    let val = emp.monto, bestISO = null;
    for (const key in movSem) {
      const bar = key.indexOf("|");
      if (+key.slice(0, bar) !== emp.id) continue;
      const rec = movSem[key];
      if (rec.valor == null || rec.valor === "") continue;
      const iso = key.slice(bar + 1);
      if (iso <= targetISO && iso >= startISO && (bestISO === null || iso > bestISO)) { bestISO = iso; val = +rec.valor; }
    }
    return val;
  }
  const pct = (v, vp) => (vp && vp !== 0) ? (v - vp) / vp * 100 : null;
  function variacionMes(emp, anio, mes) {
    let pa = anio, pm = mes - 1; if (pm < 0) { pm = 11; pa--; }
    if (antesDelInicioMes(emp, pa, pm)) return null;
    const act = valorBaseMes(emp, anio, mes), ant = valorBaseMes(emp, pa, pm);
    if (act == null || ant == null) return null;      // sin cargar: no hay con qué comparar
    return pct(act, ant);
  }
  function plusPctMes(emp, anio, mes) {
    const lista = plusHist[emp.id];
    if (!lista || !lista.length) return 0;
    const idx = anio * 12 + mes;
    let v = 0;
    for (const p of lista) { if (p.anio * 12 + p.mes <= idx) v = +p.pct || 0; else break; }
    return v > 0 ? v : 0;
  }
  function regMes(emp, anio, mes) {
    if (emp.tipo === "servicio") return "negro";            // un servicio no tiene recibo
    const h = regHist[emp.id];
    if (!h || !h.length) return emp.registracion || "negro";
    const idx = anio * 12 + mes;
    let r = h[0].registracion;
    for (const x of h) { if (x.anio * 12 + x.mes <= idx) r = x.registracion; else break; }
    return r || "negro";
  }
  function negroPctMes(emp, anio, mes) {
    if (emp.tipo !== "mensual" || regMes(emp, anio, mes) !== "mixto") return null;
    const h = regHist[emp.id];
    let p;
    if (!h || !h.length) p = emp.negroPct;
    else {
      const idx = anio * 12 + mes;
      let x0 = h[0];
      for (const x of h) { if (x.anio * 12 + x.mes <= idx) x0 = x; else break; }
      p = x0.negroPct;
    }
    return +p > 0 ? +p : null;
  }
  const etapasDe = (emp) => acuerdoHist[emp.id] || [];
  function etapaIdx(emp, iso) {
    const h = etapasDe(emp);
    let r = h.length ? 0 : -1;
    for (let i = 0; i < h.length; i++) { if (h[i].desde <= iso) r = i; else break; }
    return r;
  }
  const tipoEn = (emp, iso) => { const i = etapaIdx(emp, iso); return i < 0 ? emp.tipo : etapasDe(emp)[i].tipo; };
  const idxISO = (iso) => +iso.slice(0, 4) * 12 + +iso.slice(5, 7) - 1;
  const diaAntes = (iso) => isoDate(addDias(new Date(iso + "T00:00:00"), -1));
  function empEtapa(emp, i) {
    const h = etapasDe(emp), et = h[i], sig = h[i + 1];
    const hasta = sig ? diaAntes(sig.desde) : "";
    const v = { ...emp, tipo: et.tipo, monto: +et.monto, horasPactadas: +et.horasPactadas, valorHora: +et.valorHora, _real: emp,
                vigAnio: +et.desde.slice(0, 4), vigMes: +et.desde.slice(5, 7) - 1,
                _etapa: { desde: et.desde, hasta, idxDesde: i ? idxISO(et.desde) : 0, idxHasta: hasta ? idxISO(hasta) : null } };
    if (!emp.ingreso || et.desde > emp.ingreso) v.ingreso = et.desde;
    if (hasta && (+emp.activo !== 0 || !emp.fechaCierre || hasta < emp.fechaCierre)) { v.activo = 0; v.fechaCierre = hasta; }
    return v;
  }
  function etapasMes(emp, anio, mes) {
    const h = etapasDe(emp);
    const ini = isoDate(new Date(anio, mes, 1)), fin = isoDate(new Date(anio, mes + 1, 0));
    if (!h.length) return [{ emp, et: null, tipo: emp.tipo, desde: ini, hasta: fin }];
    const out = [];
    for (let i = 0; i < h.length; i++) {
      const v = empEtapa(emp, i), d = h[i].desde, ha = v._etapa.hasta;
      if (d > fin || (ha && ha < ini)) continue;
      out.push({ emp: v, et: h[i], tipo: h[i].tipo, desde: d > ini ? d : ini, hasta: ha && ha < fin ? ha : fin });
    }
    return out.length ? out : [{ emp: empEtapa(emp, 0), et: h[0], tipo: h[0].tipo, desde: ini, hasta: fin }];
  }
  function empSemana(emp, lunes) {
    const h = etapasDe(emp);
    if (!h.length) return emp.tipo === "semanal" ? emp : null;
    for (const iso of [isoDate(addDias(lunes, 5)), isoDate(lunes)]) {
      const i = etapaIdx(emp, iso);
      if (h[i].tipo === "semanal") return empEtapa(emp, i);
    }
    return null;
  }
  function mesExtraRecibo(emp, anio, mes) {
    // La baja primero: aunque sea junio o diciembre, la base se prorratea por los días
    const r0 = emp._real || emp, fin = +r0.activo === 0 && r0.fechaCierre ? r0.fechaCierre : "";
    if (fin && +fin.slice(0, 4) === anio && +fin.slice(5, 7) - 1 === mes) return "baja";
    if ((mes === 5 || mes === 11) && anio * 12 + mes < AGUI_APARTE) return "aguinaldo";
    // Vacaciones que tocan el mes (también las que vienen del mes anterior: ese
    // recibo viene más chico porque esos días se pagaron por adelantado)
    const ini = isoDate(new Date(anio, mes, 1)), finM = isoDate(new Date(anio, mes + 1, 0));
    if (vacaciones.some(v => v.empId === emp.id && v.desde <= finM && v.hasta >= ini)) return "vacaciones";
    return "";
  }
  const AGUI_APARTE = 2026 * 12 + 11;      // diciembre 2026: el aguinaldo ya no viene en el recibo del mes
  function reciboBase(emp, anio, mes) {
    const r = reciboDe(emp.id, anio, mes);
    if (!r) return null;
    const real = +r.neto || 0;
    const m = mov[k(emp.id, anio, mes)];
    // Lo automático rige desde PROP_DESDE (como el proporcional): lo ya pagado antes no cambia
    const motivo = anio * 12 + mes >= PROP_DESDE ? mesExtraRecibo(emp, anio, mes) : "";
    if (m && m.recBase != null && m.recBase !== "") return { neto: +m.recBase, netoMes: +m.recBase, real, motivo, manual: true };
    if (!motivo) return { neto: real, real, motivo: "" };
    for (let i = 1; i <= 6; i++) {                      // el último mes común con recibo
      const d = new Date(anio, mes - i, 1), a = d.getFullYear(), ms = d.getMonth();
      if (mesExtraRecibo(emp, a, ms)) continue;
      const rp = reciboDe(emp.id, a, ms);
      if (!rp) continue;
      // Si ese mes entró a mitad de mes, su recibo vino prorrateado: se lleva a mes entero
      const dp = diasTrabajadosMes(emp, a, ms);
      const netoMes = r2((+rp.neto || 0) * (dp > 0 && dp < 30 ? 30 / dp : 1));
      // Mes de la baja: el mismo factor que el sueldo (proporcional apagado = mes entero).
      // Con % fijo el recibo del contador ya viene proporcional: por los días.
      let f = 1;
      if (motivo === "baja") {
        if (negroPctMes(emp, anio, mes) != null) f = diasTrabajadosMes(emp, anio, mes) / 30;
        else { const pr = proporcionalMes(emp, anio, mes, m); f = pr && !pr.off ? pr.factor : 1; }
      }
      return { neto: r2(netoMes * f), netoMes, real, motivo, auto: true, de: { anio: a, mes: ms } };
    }
    return { neto: real, real, motivo, sinBase: true };  // no hay con qué separar: se avisa
  }
  function acuerdoMes(emp, anio, mes) {
    const p = negroPctMes(emp, anio, mes);
    if (p == null) return valorBaseMes(emp, anio, mes);
    const rb = reciboBase(emp, anio, mes);             // sin vacaciones ni liquidación final
    return rb ? r2(rb.neto * (1 + p / 100)) : null;
  }
  function plusPermitido(emp, anio, mes) {
    const reg = anio == null ? (emp.registracion || "negro") : regMes(emp, anio, mes);
    if (emp.tipo === "mensual" || emp.tipo === "porhora") return reg !== "blanco";
    if (emp.tipo === "semanal") return reg === "negro";
    return false;
  }
  function plusDelMes(emp, anio, mes, pagoBase, m) {
    const pct = plusPermitido(emp, anio, mes) ? plusPctMes(emp, anio, mes) : 0;
    const off = !!(m && +m.plusOff);
    if (!pct) return { pct: 0, off, base: 0, monto: 0, pendiente: false };
    let base = pagoBase;
    if (regMes(emp, anio, mes) === "mixto") {
      const rb = reciboBase(emp, anio, mes);
      if (!rb) return { pct, off, base: null, monto: 0, pendiente: true };
      base = Math.max(0, pagoBase - rb.neto);
    }
    return { pct, off, base, monto: off ? 0 : r2(base * pct / 100), pendiente: false };
  }
  function plusDeSemana(emp, lunes, m, monto) {
    const pct = emp.tipo === "semanal" && plusPermitido(emp, lunes.getFullYear(), lunes.getMonth()) ? plusPctMes(emp, lunes.getFullYear(), lunes.getMonth()) : 0;
    const off = !!(m && +m.plusOff);
    if (!pct) return { pct: 0, off, base: 0, monto: 0, pendiente: false };
    return { pct, off, base: monto, monto: off ? 0 : r2(monto * pct / 100), pendiente: false };
  }
  const reempPagos = (empId) => reemplazosReg.filter(r => r.reemplazoId === empId && r.extra && r.horas > 0);
  function horasReempRango(empId, desdeISO, hastaISO) {
    return r2(reempPagos(empId).filter(r => r.fecha >= desdeISO && r.fecha <= hastaISO).reduce((s, r) => s + r.horas, 0));
  }
  const horasReempMes = (empId, anio, mes) => horasReempRango(empId, isoDate(new Date(anio, mes, 1)), isoDate(new Date(anio, mes + 1, 0)));
  function tramoEtapa(emp, desdeISO, hastaISO) {
    const et = emp._etapa;
    if (!et) return [desdeISO, hastaISO];
    return [et.desde > desdeISO ? et.desde : desdeISO, et.hasta && et.hasta < hastaISO ? et.hasta : hastaISO];
  }
  const tramoMes = (emp, anio, mes) => tramoEtapa(emp, isoDate(new Date(anio, mes, 1)), isoDate(new Date(anio, mes + 1, 0)));
  const feriadoDe = (fi) => feriados.find(f => f.fecha === fi) || null;
  const esFeriado = (fi) => { const f = feriadoDe(fi); return !!f && f.tipo === "feriado"; };
  const horasPagoFer = (t) => t.modo === "pago" ? +t.horas || 0 : t.modo === "ambos" ? +t.horasPago || 0 : 0;
  const ferPagos = (empId, desdeISO, hastaISO) => feriadoTrab.filter(t => t.empId === empId && horasPagoFer(t) > 0
    && t.fecha >= desdeISO && t.fecha <= hastaISO && esFeriado(t.fecha)).map(t => ({ ...t, horas: horasPagoFer(t) }));
  const horasFerRango = (empId, desdeISO, hastaISO) => r2(ferPagos(empId, desdeISO, hastaISO).reduce((s, t) => s + t.horas, 0));
  const HORAS_FRANCO = 4.5;
  const FRANCO_TURNO_DESDE = 2026 * 12 + 9;
  const horasFrancoMes = (emp, anio, mes) => anio == null || anio * 12 + mes >= FRANCO_TURNO_DESDE ? HORAS_FRANCO : horasPorDia(emp) / 2;
  const adelRegMes = (empId, anio, mes) => adelantosReg.filter(a => a.empId === empId && !a.lunes && a.anio === anio && a.mes === mes);
  const adelRegSem = (empId, lunesISO) => adelantosReg.filter(a => a.empId === empId && a.lunes === lunesISO);
  const sumaMontos = (lista) => r2(lista.reduce((s, a) => s + (+a.monto || 0), 0));
  const hsxSemanal = (emp, x) => tipoEn(emp, x.fecha) === "semanal";
  const extraRegMes = (emp, anio, mes) => horasExtraReg.filter(x => x.empId === emp.id && idxISO(x.fecha) === anio * 12 + mes && !hsxSemanal(emp, x));
  function extraRegSem(emp, lunesISO) {
    const fin = isoDate(addDias(new Date(lunesISO + "T00:00:00"), 6));
    return horasExtraReg.filter(x => x.empId === emp.id && x.fecha >= lunesISO && x.fecha <= fin && hsxSemanal(emp, x));
  }
  const sumaHoras = (lista) => r2(lista.reduce((s, x) => s + x.horas, 0));
  function lunesDeAdelanto(fechaISO) {
    const d = new Date(fechaISO + "T00:00:00");
    return isoDate(d.getDay() === 0 ? addDias(d, 1) : getLunes(d));
  }
  const franjasEmp = (emp) => (emp.horaDesde2 && emp.horaHasta2) ? 2 : 1;
  function horasPorDia(emp) {
    let h = 0;
    for (let fr = 1; fr <= franjasEmp(emp); fr++) h += horasTurno(emp, fr);
    return h;
  }
  function horasEfectivas(emp, anio, mes) {
    if (emp.tipo === "servicio") return 0;                   // servicio: no tiene horas
    const hp = +emp.horasPactadas || 0;
    const f = +emp.francosMes || 0;
    if (!f || hp <= 0 || (emp.tipo !== "mensual" && emp.tipo !== "semanal")) return hp;
    const desc = f * horasFrancoMes(emp, anio, mes) / (emp.tipo === "semanal" ? SEMANAS_MES : 1);
    // Un cupo que se come todas las horas es un error de carga: se ignora
    // (la ficha lo avisa) antes que dividir por cero o dar un valor hora absurdo.
    return desc > 0 && desc < hp ? r2(hp - desc) : hp;
  }
  function horasTurno(emp, fr) {
    const h = fr === 1 ? horasEntre(emp.horaDesde, emp.horaHasta) : horasEntre(emp.horaDesde2, emp.horaHasta2);
    if (h > 0) return h;
    if (emp.tipo === "semanal") return emp.horasPactadas / DIAS_LABORALES;
    return emp.horasPactadas / (DIAS_LABORALES * SEMANAS_MES);
  }
  function pagadaSem(lunes, m) {
    if (m && m.pagado != null) return !!m.pagado;
    return lunes.getTime() <= HOY.getTime();
  }
  function diasSemanaEmp(emp, lunes, anio, mes) {
    const viejo = lunes.getFullYear() * 12 + lunes.getMonth() < PROP_DESDE;
    const ing = viejo ? "" : (emp.ingreso || "");
    const fin = !viejo && +emp.activo === 0 && emp.fechaCierre ? emp.fechaCierre : "";
    // Los días de antes del mes de arranque no (la semana que cruza a ese mes: ver antesDelInicioSemana)
    const arranque = tieneInicio(emp) ? isoDate(new Date(emp.vigAnio, emp.vigMes, 1)) : "";
    let n = 0;
    for (let i = 0; i < DIAS_LABORALES; i++) {
      const d = addDias(lunes, i), fi = isoDate(d);
      if (anio != null && (d.getFullYear() !== anio || d.getMonth() !== mes)) continue;
      if ((ing && fi < ing) || (fin && fi > fin) || fi < arranque) continue;
      n++;
    }
    return n;
  }
  const aplicaSemana = (emp, lunes) => empCuentaSemana(emp, lunes) && !antesDelInicioSemana(emp, lunes) && diasSemanaEmp(emp, lunes) > 0;
  function semanasDelMesEmp(emp, anio, mes) {
    return semanasDelMes(anio, mes).map(s => {
      const crudo = movSem[ks(emp.id, isoDate(s.lunes))];
      const m = crudo || { extra: 0, adelantos: 0, descuentos: 0 };
      const pagada = pagadaSem(s.lunes, crudo);       // default: semana ya empezada
      const aplica = aplicaSemana(emp, s.lunes);       // ni después del cierre, ni antes del acuerdo/ingreso
      const monto = valorBaseSemana(emp, s.lunes);      // lo acordado por semana entera
      const he = horasEfectivas(emp, s.lunes.getFullYear(), s.lunes.getMonth());
      const vh = he > 0 ? monto / he : 0;
      /* Semana parcial (entró o se fue a mitad de semana): se paga por los días
         que le tocan (fSem). 'p' = qué parte de ESA semana cae en este mes. */
      const dSem = diasSemanaEmp(emp, s.lunes), dMes = diasSemanaEmp(emp, s.lunes, anio, mes);
      const fSem = dSem / DIAS_LABORALES;
      const p = dSem > 0 ? dMes / dSem : 0;
      const plus = plusDeSemana(emp, s.lunes, crudo, monto * fSem);
      const adelantos = (m.adelantos || 0) + sumaMontos(adelRegSem(emp.id, isoDate(s.lunes)));   // a mano + registrados
      const [rIni, rFin] = tramoEtapa(emp, isoDate(s.lunes), isoDate(addDias(s.lunes, 6)));   // la semana, acotada a la etapa
      const hsReemp = horasReempRango(emp.id, rIni, rFin);   // cubrió a alguien esa semana
      const hsReg = sumaHoras(extraRegSem(emp, isoDate(s.lunes)));   // horas extra registradas
      /* Feriado trabajado: la semana lo paga entero; en la cuenta del mes va
         SOLO al mes del feriado (no se reparte por días como lo demás). */
      const ini = isoDate(s.lunes), fin = isoDate(addDias(s.lunes, 6));
      const iniMes = isoDate(new Date(anio, mes, 1)), finMes = isoDate(new Date(anio, mes + 1, 0));
      const hsFer = horasFerRango(emp.id, rIni, rFin);
      const hsFerMes = horasFerRango(emp.id, rIni > iniMes ? rIni : iniMes, rFin < finMes ? rFin : finMes);
      return { lunes: s.lunes, diasEnMes: s.diasEnMes, p, fSem, dSem, pagada, aplica, cuenta: pagada && aplica,
               monto, vh, extra: m.extra || 0, hsReg, hsReemp, hsFer, hsFerMes, adelantos, descuentos: m.descuentos || 0, plus,
               netoSemana: monto * fSem + ((m.extra || 0) + hsReg + hsReemp + hsFer) * vh + plus.monto - adelantos - (m.descuentos || 0),
               aporteMes: (monto * fSem + ((m.extra || 0) + hsReg + hsReemp) * vh + plus.monto - adelantos - (m.descuentos || 0)) * p + hsFerMes * vh };
    });
  }
  function costoMensualSemanal(emp, anio, mes) {
    let horasMes=0,pagoBase=0,hsExtra=0,hsReg=0,hsReemp=0,pagoExtra=0,adelantos=0,descuentos=0,valorHora=0,hsFer=0,pagoFer=0;
    let plusMonto = 0, plusPct = 0;
    for (const s of semanasDelMesEmp(emp, anio, mes)) {
      if (!s.cuenta) continue;
      valorHora = s.vh;
      // horas efectivas × valor hora efectivo = el monto de la semana, exacto
      horasMes += horasEfectivas(emp, s.lunes.getFullYear(), s.lunes.getMonth()) * s.fSem * s.p;
      pagoBase += s.monto * s.fSem * s.p;               // lo acordado por la semana (aunque no tenga horas cargadas)
      hsExtra += s.extra * s.p;
      hsReg += s.hsReg * s.p;
      hsReemp += s.hsReemp * s.p;
      pagoExtra += (s.extra + s.hsReg + s.hsReemp) * s.vh * s.p;
      hsFer += s.hsFerMes;
      pagoFer += s.hsFerMes * s.vh;
      adelantos += s.adelantos * s.p;
      descuentos += s.descuentos * s.p;
      plusMonto += s.plus.monto * s.p;
      if (s.plus.pct) plusPct = s.plus.pct;
    }
    const neto = pagoBase + pagoExtra + plusMonto + pagoFer - adelantos - descuentos;
    // El plus de un semanal se prende/apaga semana a semana (en la Liq. semanal):
    // acá llega ya sumado, prorrateado igual que todo lo demás.
    const plus = plusPct ? { pct: plusPct, off: false, base: null, monto: plusMonto, pendiente: false, semanal: true } : null;
    return { valorHora,horasMes,pagoBase,hsExtra,hsReg:r2(hsReg),hsReemp:r2(hsReemp),pagoExtra,adelantos,descuentos,neto,plus,
             hsFer:r2(hsFer), pagoFer:r2(pagoFer), ferPend:false };
  }
  function pagosDelMes(empId, anio, mes) {
    const pref = `${anio}-${String(mes + 1).padStart(2, "0")}-`;
    return pagos.filter(p => p.empId === empId && p.fecha.startsWith(pref));
  }
  const esPagoSuelto = (p) => !p.empId;
  function pagosSueltosDelMes(anio, mes) {
    const pref = `${anio}-${String(mes + 1).padStart(2, "0")}-`;
    return pagos.filter(p => esPagoSuelto(p) && p.fecha.startsWith(pref));
  }
  const totalSueltosMes = (anio, mes) =>
    pagosSueltosDelMes(anio, mes).reduce((s, p) => s + p.monto, 0);
  function turnosDelMes(empId, anio, mes) {
    const pref = `${anio}-${String(mes + 1).padStart(2, "0")}-`;
    return turnos.filter(t => t.empId === empId && t.fecha.startsWith(pref))
      .map(t => ({ ...t, horas: horasEntre(t.desde, t.hasta) }));
  }
  const PROP_DESDE = 2026 * 12 + 8;          // septiembre 2026
  function dias30(desdeDia, hastaDia, diasDelMes) {
    const ini = Math.min(desdeDia, 30);
    const fin = hastaDia >= diasDelMes ? 30 : Math.min(hastaDia, 30);
    return Math.max(0, fin - ini + 1);
  }
  function proporcionalMes(emp, anio, mes, m) {
    if (emp.tipo !== "mensual" && emp.tipo !== "porhora") return null;
    if (anio * 12 + mes < PROP_DESDE) return null;
    const dm = new Date(anio, mes + 1, 0).getDate();
    let desde = 1, hasta = dm, motivo = [];
    const ing = emp.ingreso ? new Date(emp.ingreso + "T00:00:00") : null;
    if (ing && !isNaN(ing) && ing.getFullYear() === anio && ing.getMonth() === mes && ing.getDate() > 1) {
      desde = ing.getDate(); motivo.push(emp._etapa && emp._etapa.desde === emp.ingreso ? `acuerdo nuevo desde el ${fmtDia(ing)}` : `ingresó el ${fmtDia(ing)}`);
    }
    const fc = +emp.activo === 0 && emp.fechaCierre ? new Date(emp.fechaCierre + "T00:00:00") : null;
    if (fc && !isNaN(fc) && fc.getFullYear() === anio && fc.getMonth() === mes && fc.getDate() < dm) {
      hasta = fc.getDate(); motivo.push(emp._etapa && emp._etapa.hasta === emp.fechaCierre ? `acuerdo anterior hasta el ${fmtDia(fc)}` : `baja el ${fmtDia(fc)}`);
    }
    if (!motivo.length) return null;                       // mes completo
    const dias = dias30(desde, hasta, dm);
    if (dias >= 30) return null;
    const off = !!(m && +m.propOff);
    return { dias, factor: dias / 30, off, motivo: motivo.join(" · ") };
  }
  const SAC_DESDE = 2026 * 12 + 8;          // septiembre 2026
  const TIPOS_AGUI = ["mensual", "semanal", "porhora"];
  const aguiDe = (empId, anio, sem) => aguinaldos.find(a => a.empId === empId && a.anio === anio && a.sem === sem);
  function diasTrabajadosMes(emp, anio, mes) {
    const dm = new Date(anio, mes + 1, 0).getDate();
    const d0 = new Date(anio, mes, 1), d1 = new Date(anio, mes, dm);
    const ing = emp.ingreso ? new Date(emp.ingreso + "T00:00:00") : null;
    const ini = ing && !isNaN(ing) ? ing : (tieneInicio(emp) ? new Date(emp.vigAnio, emp.vigMes, 1) : null);
    const fin = +emp.activo === 0 && emp.fechaCierre ? new Date(emp.fechaCierre + "T00:00:00") : null;
    if (ini && ini > d1) return 0;
    if (fin && !isNaN(fin) && fin < d0) return 0;
    const desde = ini && ini >= d0 ? ini.getDate() : 1;
    const hasta = fin && !isNaN(fin) && fin <= d1 ? fin.getDate() : dm;
    if (desde === 1 && hasta === dm) return 30;
    return dias30(desde, hasta, dm);
  }
  function sueldoNegroMes(emp, anio, mes) {
    const reg = regMes(emp, anio, mes);
    if (reg === "blanco") return 0;
    const ets = etapasMes(emp, anio, mes);
    let s = 0;
    for (const e of ets) { const x = sueldoBrutoEtapa(e.emp, anio, mes, ets.length > 1); if (x == null) return null; s += x; }
    if (reg === "mixto") {                                 // el recibo es del mes entero: se resta una sola vez
      const rb = reciboBase(emp, anio, mes);
      if (!rb) return null;
      const nm = reciboMesEntero(emp, anio, mes, rb);
      const pf = negroPctMes(emp, anio, mes);
      s = pf != null ? nm * pf / 100 : s - nm;
    }
    return Math.max(0, s);
  }
  function reciboMesEntero(emp, anio, mes, rb) {
    if (rb.netoMes != null) return rb.netoMes;
    const d = diasTrabajadosMes(emp._real || emp, anio, mes);
    return d > 0 && d < 30 ? r2(rb.neto * 30 / d) : rb.neto;
  }
  function sueldoBrutoEtapa(emp, anio, mes, parcial) {
    let s = null;
    if (emp.tipo === "mensual") s = acuerdoMes(emp, anio, mes);
    else if (emp.tipo === "porhora") { const vh = valorBaseMes(emp, anio, mes); s = vh == null ? null : vh * horasEfectivas(emp, anio, mes); }
    else if (emp.tipo === "semanal") { const cs = costoMensualSemanal(emp, anio, mes); s = cs.pagoBase > 0 ? cs.pagoBase : null; }
    if (s == null) return null;
    if (parcial && emp.tipo !== "semanal") { const pr = proporcionalMes(emp, anio, mes, mov[k(emp.id, anio, mes)]); if (pr && !pr.off) s = s * pr.factor; }
    return s;
  }
  function sacLegal(emp, anio, sem, hasta) {
    let mejor = 0, mejorMes = null, dias = 0;
    const faltan = [];
    for (let i = sem === 1 ? 0 : 6; i <= hasta; i++) {
      // Los meses TODO en blanco no cuentan: ese aguinaldo lo paga el contador por recibo
      if (regMes(emp, anio, i) === "blanco") continue;
      const d = diasTrabajadosMes(emp, anio, i);
      if (!d) continue;
      dias += d;
      const sn = sueldoNegroMes(emp, anio, i);
      if (sn == null) { faltan.push(i); continue; }
      if (sn > mejor) { mejor = sn; mejorMes = i; }
    }
    if (!dias || !(mejor > 0)) return null;
    dias = Math.min(180, dias);
    return { semestre: sem, mejor, mejorMes, dias, faltan, calc: r2(mejor / 2 * dias / 180) };
  }
  function sacDelMes(emp, anio, mes, m) {
    if (emp._etapa) return null;                           // lo calcula la persona entera (ver costoMensualEmpleado)
    if (!TIPOS_AGUI.includes(emp.tipo) || !+emp.cobraAgui || anio * 12 + mes < SAC_DESDE) return null;
    const fin = +emp.activo === 0 && emp.fechaCierre ? new Date(emp.fechaCierre + "T00:00:00") : null;
    if (!(fin && !isNaN(fin) && fin.getFullYear() === anio && fin.getMonth() === mes)) return null;
    const sem = mes <= 5 ? 1 : 2, a = aguiDe(emp.id, anio, sem);
    if (a && (!a.corresponde || a.monto > 0)) return null;   // en 🎁 Aguinaldo: asignado a mano o no le corresponde
    const s = sacLegal(emp, anio, sem, mes);
    if (!s) return null;
    const off = !!(m && +m.sacOff);
    return { ...s, off, monto: off ? 0 : s.calc };
  }
  function vhRecibo(emp, anio, mes) {
    const he = horasEfectivas(emp, anio, mes), rb = reciboBase(emp, anio, mes);
    return rb && he > 0 ? reciboMesEntero(emp, anio, mes, rb) / he : 0;
  }
  function feriadoDelMes(emp, anio, mes, vh) {
    if (emp.tipo === "servicio") return { hsFer: 0, pagoFer: 0, ferPend: false };
    const hsFer = horasFerRango(emp.id, ...tramoMes(emp, anio, mes));
    if (!hsFer) return { hsFer: 0, pagoFer: 0, ferPend: false };
    let v = +vh || 0;
    if (!(v > 0) && regMes(emp, anio, mes) !== "negro") v = vhRecibo(emp, anio, mes);
    return { hsFer, pagoFer: r2(hsFer * v), ferPend: !(v > 0) };
  }
  function costoMensualEmpleado(emp, anio, mes) {
    const ets = etapasMes(emp, anio, mes);
    if (!ets[0].et) return costoMensualEtapa(emp, anio, mes);          // sin etapas: la ficha, como siempre
    const partes = ets.map(e => ({ ...e, c: costoMensualEtapa(e.emp, anio, mes) }));
    // El aguinaldo cruza etapas: una sola vez, con la persona entera
    const m = mov[k(emp.id, anio, mes)];
    const persona = { ...emp, tipo: ets[ets.length - 1].tipo };
    const sac = sacDelMes(persona, anio, mes, m);
    const sum = (f, filtro) => r2(partes.filter(filtro || (() => true)).reduce((t, p) => t + (+p.c[f] || 0), 0));
    const mensual = partes.find(p => p.tipo !== "semanal"), ult = partes[partes.length - 1].c;
    const conPlus = partes.filter(p => p.c.plus && p.c.plus.pct);
    const plus = conPlus.length ? { pct: conPlus[conPlus.length - 1].c.plus.pct, off: conPlus.some(p => p.c.plus.off), pendiente: conPlus.some(p => p.c.plus.pendiente),
      base: r2(conPlus.reduce((t, p) => t + (+p.c.plus.base || 0), 0)), monto: r2(conPlus.reduce((t, p) => t + (+p.c.plus.monto || 0), 0)) } : (ult.plus || null);
    return { ...ult,
      valorHora: ult.valorHora, horasMes: sum("horasMes"), pagoBase: sum("pagoBase"), hsReemp: sum("hsReemp"), pagoExtra: sum("pagoExtra"),
      hsFer: sum("hsFer"), pagoFer: sum("pagoFer"), ferPend: partes.some(p => p.c.ferPend),
      // Lo que se tipea en la fila del mes (extras, descuentos) es del tramo mensual: lo de las semanas vive en la Liq. semanal
      hsExtra: sum("hsExtra", p => p.tipo !== "semanal"), hsReg: sum("hsReg", p => p.tipo !== "semanal"), descuentos: sum("descuentos", p => p.tipo !== "semanal"), adelantos: sum("adelantos"),
      neto: r2(sum("neto") + (sac ? sac.monto : 0)),
      cuenta: partes.some(p => p.c.cuenta), sac, plus, variacion: null,
      editable: mensual ? mensual.c.editable : false, sinCargar: !!(mensual && mensual.c.sinCargar),
      valorMes: mensual ? mensual.c.valorMes : null, negroPct: mensual ? mensual.c.negroPct : null, prop: mensual ? mensual.c.prop : null,
      semanalNeto: sum("neto", p => p.tipo === "semanal"),            // se paga cada semana, no en el sobre del mes
      etapas: partes.map(p => ({ tipo: p.tipo, desde: p.desde, hasta: p.hasta, emp: p.emp, c: p.c })) };
  }
  function costoMensualEtapa(emp, anio, mes) {
    if (emp.tipo === "libre") {
      const cuentaL = empCuentaMes(emp, anio, mes);
      const lista = cuentaL ? pagosDelMes(emp.id, anio, mes) : [];
      const tot = lista.reduce((s, p) => s + p.monto, 0);
      return { valorHora:0, horasMes:0, pagoBase:0, hsExtra:0, pagoExtra:0, adelantos:0,
        descuentos:0, neto:tot, editable:false, cuenta:cuentaL, libre:true, nPagos:lista.length, valorMes:null, variacion:null };
    }
    if (emp.tipo === "refuerzo") {
      const cuentaR = empCuentaMes(emp, anio, mes);
      const lista = cuentaR ? turnosDelMes(emp.id, anio, mes) : [];
      const horas = r2(lista.reduce((s, t) => s + t.horas, 0));
      const m = mov[k(emp.id, anio, mes)] || { extra:0,adelantos:0,descuentos:0 };
      const valorMes = valorBaseMes(emp, anio, mes);   // $/hora cargado en ESTE mes (null = sin cargar)
      const vh = valorMes ?? 0;
      const pagoBase = horas * vh;
      const hsR = horasReempMes(emp.id, anio, mes);   // cubrió a alguien: horas extra solas
      const hsRegR = sumaHoras(extraRegMes(emp, anio, mes));
      const pagoExtra = ((m.extra||0) + hsRegR + hsR) * vh;
      const adelR = (m.adelantos||0) + sumaMontos(adelRegMes(emp.id, anio, mes));   // a mano + registrados
      const hsFerR = horasFerRango(emp.id, isoDate(new Date(anio, mes, 1)), isoDate(new Date(anio, mes + 1, 0)));
      const pagoFerR = r2(hsFerR * vh);                // feriado trabajado: sus horas otra vez
      const neto = cuentaR ? pagoBase + pagoExtra + pagoFerR - adelR - (m.descuentos||0) : 0;
      return { valorHora:vh, horasMes:horas, pagoBase, hsExtra:m.extra||0, hsReg:hsRegR, hsReemp:hsR, pagoExtra, hsFer:hsFerR, pagoFer:pagoFerR, ferPend:false,
        adelantos:adelR, descuentos:m.descuentos||0, neto, editable:cuentaR, cuenta:cuentaR,
        sinCargar: valorMes == null,
        valorMes, variacion: variacionMes(emp, anio, mes), refuerzo:true, nTurnos:lista.length };
    }
    const cuentaFin = empCuentaMes(emp, anio, mes);
    const antesIni = emp.tipo !== "semanal" && antesDelInicioMes(emp, anio, mes);
    if (!cuentaFin || antesIni) {
      return { valorHora:0, horasMes:0, pagoBase:0, hsExtra:0, pagoExtra:0, adelantos:0,
        descuentos:0, neto:0, editable: emp.tipo !== "semanal", cuenta:false, valorMes:null, variacion:null };
    }
    if (emp.tipo === "semanal") {
      const cs = costoMensualSemanal(emp, anio, mes);
      const sacS = sacDelMes(emp, anio, mes, mov[k(emp.id, anio, mes)]);
      return { ...cs, neto: cs.neto + (sacS ? sacS.monto : 0), sac: sacS, editable:false, cuenta:true, valorMes:null, variacion:null };
    }
    const m = mov[k(emp.id, anio, mes)] || { extra:0,adelantos:0,descuentos:0 };
    const adelM = (m.adelantos||0) + sumaMontos(adelRegMes(emp.id, anio, mes));   // a mano + registrados
    const hsReg = emp.tipo === "servicio" ? 0 : sumaHoras(extraRegMes(emp, anio, mes));   // horas extra registradas
    const negroPct = negroPctMes(emp, anio, mes);      // Mixto con % fijo: el total sale del recibo
    const valorMes = acuerdoMes(emp, anio, mes);   // monto (mensual) o valor hora (porhora); null = sin cargar
    // Mes en curso o futuro sin nada cargado: no se inventa ningún importe.
    if (valorMes == null) {
      return { valorHora:0, horasMes:horasEfectivas(emp, anio, mes), pagoBase:0, hsExtra:m.extra||0, hsReg, pagoExtra:0,
        adelantos:adelM, descuentos:m.descuentos||0, neto:0, editable:true, cuenta:true,
        sinCargar:true, valorMes:null, variacion:null, negroPct,
        hsReemp: emp.tipo === "servicio" ? 0 : horasReempRango(emp.id, ...tramoMes(emp, anio, mes)),   // se ven aunque falte el sueldo
        ...feriadoDelMes(emp, anio, mes, 0) };
    }
    // Mensual: el sueldo se reparte en las horas EFECTIVAS (sin los francos),
    // así horasMes × valorHora sigue dando exacto el sueldo del mes.
    // Ingreso o baja a mitad de mes: horas y sueldo × días ÷ 30 (el valor hora no cambia).
    // Mixto con % fijo: el recibo YA viene proporcional (lo hace el contador), así
    // que el total no se vuelve a achicar; solo las horas, para el valor hora.
    const propCalc = proporcionalMes(emp, anio, mes, m);
    const prop = negroPct != null ? null : propCalc;
    const fProp = propCalc && !propCalc.off ? propCalc.factor : 1;
    const hEf = horasEfectivas(emp, anio, mes);
    const horasMes = fProp === 1 ? hEf : r2(hEf * fProp);          // para mostrar
    const valorHora = emp.tipo === "porhora" ? valorMes
                    : negroPct != null ? (hEf * fProp > 0 ? valorMes / (hEf * fProp) : 0)
                    : (hEf > 0 ? valorMes / hEf : 0);
    // El sueldo proporcional sale DIRECTO (sueldo × días ÷ 30), no de las horas
    // redondeadas: 73,33 hs × valor hora perdía $20 en un ingreso del 20/9.
    // Servicio: el acuerdo del mes y nada más (sin horas, sin proporcional)
    // Mensual: el sueldo del mes es el sueldo (× días ÷ 30 si entró o se fue a mitad
    // de mes), tenga o no horas cargadas. Antes, con 0 horas daba $0.
    const pagoBase = emp.tipo === "servicio" ? valorMes
                   : negroPct != null ? valorMes
                   : emp.tipo === "mensual" ? (fProp === 1 ? valorMes : valorMes * fProp)
                   : fProp === 1 ? horasMes * valorHora
                   : hEf * fProp * valorHora;
    // Horas extra = las tipeadas + las registradas + las de los reemplazos que hizo (un servicio no cubre a nadie)
    const hsReemp = emp.tipo === "servicio" ? 0 : horasReempRango(emp.id, ...tramoMes(emp, anio, mes));
    const pagoExtra = ((m.extra||0) + hsReg + hsReemp) * valorHora;
    const plus = plusDelMes(emp, anio, mes, pagoBase, m);
    const sac = sacDelMes(emp, anio, mes, m);
    const fer = feriadoDelMes(emp, anio, mes, valorHora);
    const neto = pagoBase + pagoExtra + plus.monto + (sac ? sac.monto : 0) + fer.pagoFer - adelM - (m.descuentos||0);
    return { valorHora, horasMes, pagoBase, hsExtra:m.extra||0, hsReg, hsReemp, pagoExtra, adelantos:adelM, ...fer,
      descuentos:m.descuentos||0, neto, editable:true, cuenta:true, sinCargar:false, plus, prop, sac,
      sinHoras: emp.tipo !== "servicio" && !(hEf > 0),
      valorMes, variacion: negroPct != null ? null : variacionMes(emp, anio, mes), negroPct };
  }
  function blancoDelMes(emp, anio, mes) {
    if (regMes(emp, anio, mes) === "negro") return null;
    const r = reciboDe(emp.id, anio, mes);
    if (!r) return { falta: true, neto: 0, bruto: 0, costo: 0, cargas: 0 };
    const bruto = +r.bruto || 0, costo = +r.costo_total || 0;
    return { falta: false, neto: +r.neto || 0, bruto, costo, cargas: costo - bruto };
  }
  function cuadroMes(emp, anio, mesN) {
    const c   = costoMensualEmpleado(emp, anio, mesN);
    const b   = blancoDelMes(emp, anio, mesN);
    const reg = regMes(emp, anio, mesN);
    const netoAcuerdo = c.cuenta ? c.neto : 0;
    const adel = reg !== "blanco" && c.cuenta && !c.sinCargar ? (+c.adelantos || 0) : 0;
    /* DEBE: cuando los adelantos superan lo que le tocaba en mano ese mes.
       En negro nunca queda "menos de cero": no se le entrega nada y la
       diferencia se muestra aparte. Mismo criterio en En negro y en Mixto. */
    const debeDe = (dueAntes) => r2(Math.max(0, adel - Math.max(0, dueAntes)));
    /* EN PESOS ENTEROS: lo que va en mano se redondea al peso acá, en el único
       lugar donde se calcula, así la liquidación, A pagar, el recibo, la foto y
       el Resumen dicen exactamente lo mismo. Desde PROP_DESDE; un mes ya cerrado
       con la foto vieja (sin redondear) se queda como estaba. */
    const ci = cierres[`${anio}-${mesN}`];
    const redondear = anio * 12 + mesN >= PROP_DESDE && (!ci || (ci.foto && +ci.foto.version >= 2));
    const arma = (o) => {
      if (redondear && o.negro != null) {
        const nr = Math.round(o.negro), dif = nr - o.negro;
        o.negro = nr;
        if (o.cobra != null) o.cobra = r2(o.cobra + dif);
        if (o.costo != null) o.costo = r2(o.costo + dif);
      }
      if (redondear && o.debe) o.debe = Math.round(o.debe);
      return { c, b, reg, adel, debe: 0, base: (o.negro || 0) + (o.blanco || 0), ...o };
    };

    if (reg === "blanco") {
      // Todo por recibo, salvo los feriados trabajados: esos van siempre en negro
      const fer = c.cuenta ? r2(+c.pagoFer || 0) : 0;
      if (!b || b.falta) return arma({ negro: fer, blanco: null, cobra: null, costo: null, total: fer, faltaRecibo: true, derivado: false });
      return arma({ negro: fer, blanco: b.neto, cobra: b.neto + fer, costo: b.costo + fer, total: b.neto + fer, faltaRecibo: false, derivado: false });
    }

    if (reg === "mixto") {
      if (!b || b.falta) {
        // No se inventa la parte en mano: sin recibo no hay forma de saberla.
        return arma({ negro: null, blanco: null, cobra: null, costo: null, total: netoAcuerdo, faltaRecibo: true, derivado: true });
      }
      // El feriado trabajado va siempre en negro, aunque el recibo supere al acuerdo
      // (hasta lo que le queda después de los adelantos)
      const ferM = c.cuenta ? (+c.pagoFer || 0) : 0;
      /* Lo que va en mano se calcula con el recibo BASE (sin vacaciones ni
         liquidación final); lo que cobra por recibo es el recibo real. */
      const rb = reciboBase(emp, anio, mesN) || { neto: b.neto, real: b.neto, motivo: "" };
      const negro = Math.max(0, netoAcuerdo - rb.neto, Math.min(ferM, Math.max(0, netoAcuerdo)));
      return arma({ negro, blanco: b.neto, cobra: negro + b.neto + adel, costo: negro + b.costo + adel, rb,
                    total: netoAcuerdo, faltaRecibo: false, derivado: true, debe: debeDe(netoAcuerdo + adel - rb.neto),
                    excede: rb.neto > netoAcuerdo && netoAcuerdo > 0 });
    }

    const negroN = Math.max(0, netoAcuerdo);
    return arma({ negro: negroN, blanco: 0, cobra: negroN + adel, costo: negroN + adel,
                  total: netoAcuerdo, faltaRecibo: false, derivado: false, debe: debeDe(netoAcuerdo + adel),
                  sinCargar: !!c.sinCargar });
  }
  const mesEnCursoOFuturo = (anio, mes) => (anio * 12 + mes) >= (ANIO * 12 + HOY.getMonth());
  let mes = MES_TRABAJO, anioL = ANIO_TRABAJO;   // Liq. mensual: arranca en el mes (y año) que se liquida
  const AGUI_MIN = 2026 * 2 + 1;           // el primero a mano: 2do semestre 2026 (año × 2 + semestre − 1)
  function aguiFilas(anio, sem) {
    const meses = [0, 1, 2, 3, 4, 5].map(i => i + (sem === 1 ? 0 : 6)), fin = isoDate(new Date(anio, meses[5] + 1, 0));
    const filas = [], bajas = [];
    for (const e of empleados) {
      const a = aguiDe(e.id, anio, sem), trab = meses.filter(i => diasTrabajadosMes(e, anio, i) > 0);
      if (!a && !(TIPOS_AGUI.includes(e.tipo) && +e.cobraAgui && trab.length)) continue;
      if (!a && +e.activo === 0 && e.fechaCierre && e.fechaCierre <= fin
          && +e.fechaCierre.slice(0, 4) * 12 + +e.fechaCierre.slice(5, 7) - 1 >= SAC_DESDE) { bajas.push(e); continue; }
      const pagos = aguiPagos.filter(p => p.empId === e.id && p.anio === anio && p.sem === sem);
      const rec = aguiRecibos.find(r => r.empId === e.id && r.anio === anio && r.sem === sem);
      const fa = a || { corresponde: +e.cobraAgui, monto: null, cuotas: [] };
      filas.push({ emp: e, a: fa, pagos, rec, est: aguiEstado(fa, pagos, rec),
        mano: !trab.length || trab.some(i => regMes(e, anio, i) !== "blanco"),     // en blanco todo el semestre: va todo por recibo
        banco: !!rec || trab.some(i => regMes(e, anio, i) !== "negro"),          // Mixto o en blanco: tiene recibo de aguinaldo
        reg: regMes(e, anio, trab.length ? trab[trab.length - 1] : meses[5]), ley: sacLegal(e, anio, sem, meses[5]) });
    }
    const porNombre = (x, y) => x.nombre.localeCompare(y.nombre, "es");
    filas.sort((x, y) => porNombre(x.emp, y.emp));
    bajas.sort(porNombre);
    return { filas, bajas };
  }
  function aguiEstado(a, pagos, rec) {
    const pagadoDe = (medio) => r2(pagos.filter(p => p.medio === medio).reduce((t, p) => t + p.monto, 0));
    const pagado = pagadoDe("mano"), pagadoB = pagadoDe("banco");
    let acum = 0;
    const cuotas = (a.cuotas || []).map(c => { acum = r2(acum + c.monto); return { ...c, paga: pagado >= acum - 0.005, falta: r2(Math.min(c.monto, Math.max(0, acum - pagado))) }; });
    return { pagado, saldo: r2(Math.max(0, (+a.monto || 0) - pagado)), cuotas, pagadoB, saldoB: rec ? r2(Math.max(0, rec.neto - pagadoB)) : 0 };
  }
  function localDeEmp(empId, fi) {
    let v = 0; for (const x of (empLocal[empId] || [])) { if (x.desde <= fi) v = +x.localId || 0; else break; }
    return v;
  }
  const cobraPorBanco = (emp, reg) => +emp.banco === 1 && ((reg || emp.registracion || "negro") !== "negro");
  function motivoNoAplica(emp, anio, mesN) {
    if (+emp.activo === 0) return emp.fechaCierre ? `liquidado hasta ${emp.fechaCierre}` : "dado de baja";
    if (antesDelInicioMes(emp, anio, mesN) && emp.vigMes != null && emp.vigAnio != null)
      return `acuerdo recién desde ${MESES[emp.vigMes]} ${emp.vigAnio}`;
    return "no aplica";
  }
  function resumenAPagar(anio, m) {
    const filas = [], faltan = [], sinSueldo = [], semanales = [];
    for (const emp of empleados) {
      if (emp.tipo === "libre") continue;
      const cS = costoMensualEmpleado(emp, anio, m);
      if (cS.etapas ? cS.etapas.every(p => p.tipo === "semanal") : emp.tipo === "semanal") {
        // Lo semanal se paga cada semana; acá solo entra su AGUINALDO (el de la baja)
        if (cS.cuenta && cS.sac && cS.sac.monto > 0) {
          const t = Math.round(cS.sac.monto);
          filas.push({ emp, reg: regMes(emp, anio, m), negro: t, recEfvo: 0, recBanco: 0, total: t, debe: 0, adel: 0, sac: t, soloSac: true, c: cS });
        } else if (cS.cuenta) semanales.push(emp);
        continue;
      }
      const q = cuadroMes(emp, anio, m);
      if (!q.c.cuenta) continue;
      if (q.faltaRecibo) { faltan.push(emp); continue; }
      if (q.c.sinCargar && q.reg !== "blanco") { sinSueldo.push(emp); continue; }
      const banco = cobraPorBanco(emp, q.reg);
      /* EN PESOS ENTEROS: el efectivo no tiene centavos. Se redondea cada
         importe al peso más cercano y los totales suman lo redondeado, así lo
         que dice cada sobre suma exacto el total a preparar. */
      // Servicio pagado por transferencia: lo suyo va entero por banco, no al sobre
      const transf = emp.tipo === "servicio" && +emp.banco === 1;
      // En blanco: solo sus feriados trabajados. Mes partido: las semanas ya se pagaron en la Liq. semanal
      const negro = Math.round(transf ? 0 : Math.max(0, (q.negro || 0) - (q.c.semanalNeto || 0)));
      const recEfvo = Math.round(banco ? 0 : (q.blanco || 0));
      const recBanco = Math.round(transf ? (q.negro || 0) : banco ? (q.blanco || 0) : 0);
      const debe = Math.round(q.debe || 0);     // adelantos de más (En negro o Mixto, mismo criterio)
      const total = negro + recEfvo;
      if (total < 1 && recBanco < 1 && !debe) continue;
      filas.push({ emp, reg: q.reg, negro, recEfvo, recBanco, total, debe, adel: q.adel || 0, transf, sac: q.c.sac ? Math.round(q.c.sac.monto) : 0,
                   fer: Math.round(q.c.pagoFer || 0), q, c: q.c, banco });
    }
    filas.sort((a, z) => a.emp.nombre.localeCompare(z.emp.nombre, "es"));
    return { filas, faltan, sinSueldo, semanales,
             totEfvo: r2(filas.reduce((s, f) => s + f.total, 0)),
             totBanco: r2(filas.reduce((s, f) => s + f.recBanco, 0)),
             nEfvo: filas.filter(f => f.total > 0.005).length,
             nBanco: filas.filter(f => f.recBanco > 0.005).length };
  }
  const apLeer = (anio, m) => new Set((apTildes[`${anio}-${m}`] || []).map(Number));
  const apPagos = (f, anio, m) => (pagosCaja || []).filter(p => p.empId === f.emp.id && p.anio === anio && p.mes === m);
  const apPagado = (f, anio, m) => r2(apPagos(f, anio, m).reduce((s, p) => s + p.monto, 0));
  const cierreDe = (anio, mes) => cierres[`${anio}-${mes}`] || null;
  const semanaCerrada = (lunes) => { const s = addDias(lunes, 5); return !!(cierreDe(lunes.getFullYear(), lunes.getMonth()) || cierreDe(s.getFullYear(), s.getMonth())); };
  const TIPOS_ADEL = ["mensual", "porhora", "refuerzo", "semanal", "servicio"];
  const mesDeFecha = (iso) => { const d = new Date(iso + "T00:00:00"); return { anio: d.getFullYear(), mes: d.getMonth() }; };
  function destinoAdelanto(emp0, f) {
    const lunesISO = lunesDeAdelanto(f.fecha), lunes = new Date(lunesISO + "T00:00:00");
    const empS = tipoEn(emp0, f.fecha) === "semanal" ? empSemana(emp0, lunes) : null;
    const emp = empS || emp0;
    if (empS) {
      const aplica = empCuentaSemana(emp, lunes) && !antesDelInicioSemana(emp, lunes);
      /* Una semana SIN PAGAR no cuenta en nada: un adelanto ahí no se
         descontaría ni sumaría al costo (plata que salió y no figura). */
      const pagada = pagadaSem(lunes, movSem[ks(emp.id, lunesISO)]);
      const cerrada = semanaCerrada(lunes);
      const ok = aplica && pagada && !cerrada;
      const motivo = cerrada ? "esa semana cae en un mes cerrado" : !aplica ? "no liquida esa semana"
        : !pagada ? (lunes.getTime() > HOY.getTime() ? "esa semana todavía no empezó" : "esa semana está marcada SIN PAGAR en la Liq. semanal") : "";
      const previos = sumaMontos(adelRegSem(emp.id, lunesISO)) + (+((movSem[ks(emp.id, lunesISO)] || {}).adelantos) || 0);
      return { semanal: true, empSem: emp, lunesISO, lunes, txt: `Semana del ${fmtDia(lunes)}`, ok, motivo, previos };
    }
    const c = costoMensualEmpleado(emp, f.anio, f.mes);
    const cerrado = !!cierreDe(f.anio, f.mes);
    return { semanal: false, txt: `${MESES[f.mes]} ${f.anio}`, ok: !!c.cuenta && !cerrado,
             motivo: cerrado ? "ese mes está cerrado" : c.cuenta ? "" : motivoNoAplica(emp, f.anio, f.mes), previos: c.adelantos || 0, c };
  }
  const puedeAdelanto = (e, anio, mes) => TIPOS_ADEL.includes(e.tipo) && regMes(e, anio, mes) !== "blanco";
  function destinoAdelantoCaja(emp, dia) {
    const f = { fecha: dia, ...mesDeFecha(dia) };
    const lun = new Date(lunesDeAdelanto(dia) + "T00:00:00"), sem = tipoEn(emp, dia) === "semanal";
    if (!puedeAdelanto(emp, sem ? lun.getFullYear() : f.anio, sem ? lun.getMonth() : f.mes)) return { ok: false, f, motivo: "no recibe adelantos (todo en blanco o libre)" };
    const d = destinoAdelanto(emp, f);
    return { ok: d.ok, f, d, motivo: d.ok ? "" : d.motivo };
  }
  const reciboDe = (empId, anio, mes) => recibos.find(r => r.empId === empId && r.anio === anio && r.mes === mes) || null;
  const recibosDelMes = (anio, mes) => recibos.filter(r => r.anio === anio && r.mes === mes);
  let cacheAgui = new Map();
  function aguiSemRes(anio, sem) {
    const clave = `${anio}|${sem}`;
    if (!cacheAgui.has(clave)) cacheAgui.set(clave, anio * 2 + sem - 1 < AGUI_MIN ? [] : aguiFilas(anio, sem).filas.filter(f => f.a.corresponde));
    return cacheAgui.get(clave);
  }
  function aguiDevengado(anio, m, lista) {
    const sem = m <= 5 ? 1 : 2, ids = new Set(lista.map(e => e.id)), out = { cobra: 0, costo: 0, filas: [] };
    for (const f of aguiSemRes(anio, sem)) {
      const dias = ids.has(f.emp.id) ? diasTrabajadosMes(f.emp, anio, m) : 0;
      if (!dias) continue;
      let x;
      if (f.a.monto > 0 || f.rec) {
        const mano = +f.a.monto || 0, total = mano + (f.rec ? f.rec.neto : 0);
        const diasSem = [0, 1, 2, 3, 4, 5].reduce((t, i) => t + diasTrabajadosMes(f.emp, anio, i + (sem - 1) * 6), 0);
        x = { emp: f.emp, dias, diasSem, total, cobra: total * dias / diasSem,
              costo: (mano + (f.rec ? Math.max(f.rec.neto, f.rec.costo) : 0)) * dias / diasSem };
      } else {
        const q = cuadroMes(f.emp, anio, m);
        if (q.faltaRecibo) continue;
        x = { emp: f.emp, est: true, cobra: (q.cobra || 0) / 12, costo: (q.costo || 0) / 12 };
      }
      out.cobra += x.cobra; out.costo += x.costo; out.filas.push(x);
    }
    return out;
  }
  function aguiDeudas(anio, lista) {
    const ids = new Set(lista.map(e => e.id));
    return [1, 2].map(sem => {
      let asignado = 0, pagado = 0, estimado = 0;
      for (const f of aguiSemRes(anio, sem)) if (ids.has(f.emp.id)) {
        if (f.a.monto > 0 || f.rec) asignado += (+f.a.monto || 0) + (f.rec ? f.rec.neto : 0);
        pagado += f.est.pagado + f.est.pagadoB;
      }
      for (let i = 0; i < 6; i++) {
        const m = i + (sem - 1) * 6;
        if (mesTieneDatos(anio, m)) estimado += aguiDevengado(anio, m, lista).filas.reduce((t, x) => t + (x.est ? x.cobra : 0), 0);
      }
      return { sem, asignado, pagado, estimado, falta: asignado - pagado + estimado };
    }).filter(s => s.asignado || s.pagado || s.estimado);
  }
  function totalesMes(anio, m, lista, conSueltos, vivo) {
    // cobran = en mano al cierre + recibo + adelantos ya pagados; cargas = lo que pagás por encima
    // El aguinaldo no está en la liquidación (ni en la foto del cierre): se suma aparte
    const ag = aguiDevengado(anio, m, lista || empleados);
    let negro = 0, blanco = 0, costo = ag.costo, cobran = ag.cobra, adel = 0;
    /* Mes CERRADO: manda la foto del cierre (salvo que se pida "en vivo"). */
    const ci = vivo ? null : cierreDe(anio, m);
    if (ci && ci.foto) {
      const ids = lista ? new Set(lista.map(e => e.id)) : null;
      const todos = !lista || lista.length === empleados.length;     // sin filtro de persona: entran hasta los borrados
      for (const r of ci.foto.filas) {
        if (r.faltaRecibo || (!todos && !ids.has(r.empId))) continue;
        negro += r.negro + r.adel; blanco += r.blanco; cobran += r.cobra; costo += r.costo; adel += r.adel;
      }
      if (conSueltos) for (const sv of ci.foto.sueltos || []) { negro += sv.monto; costo += sv.monto; cobran += sv.monto; }
      return { negro, blanco, adel, cobran, costo, cargas: costo - cobran, agCargas: ag.costo - ag.cobra };
    }
    for (const emp of (lista || empleados)) {
      const q = cuadroMes(emp, anio, m);
      if (q.faltaRecibo) continue;
      negro  += (q.negro || 0) + (q.adel || 0);   // todo lo pagado en mano (al cierre + adelantos)
      blanco += q.blanco || 0;
      cobran += q.cobra  || 0;
      costo  += q.costo  || 0;
      adel   += q.adel   || 0;
    }
    if (conSueltos) {
      const sueltos = totalSueltosMes(anio, m);
      negro += sueltos; costo += sueltos; cobran += sueltos;
    }
    return { negro, blanco, adel, cobran, costo, cargas: costo - cobran, agCargas: ag.costo - ag.cobra };
  }
  function mesTieneDatos(anio, m) {
    const clave = `${anio}|${m}`;
    if (cacheMesDatos.has(clave)) return cacheMesDatos.get(clave);
    const r = mesTieneDatosCalc(anio, m);
    cacheMesDatos.set(clave, r);
    return r;
  }
  function mesTieneDatosCalc(anio, m) {
    if (cierreDe(anio, m)) return true;                       // un mes cerrado siempre cuenta (con su foto)
    if (!mesEnCursoOFuturo(anio, m) && empleados.some(emp => {
      if (emp.tipo === "libre") return false;
      const q = cuadroMes(emp, anio, m);
      return !q.faltaRecibo && Math.abs(q.costo || 0) > 0.005;
    })) return true;
    return empleados.some(emp => mov[k(emp.id, anio, m)])
      || empleados.some(emp => semanasDelMes(anio, m).some(s => movSem[ks(emp.id, isoDate(s.lunes))]))
      || empleados.some(emp => emp.tipo === "libre" && pagosDelMes(emp.id, anio, m).length > 0)
      || empleados.some(emp => emp.tipo === "refuerzo" && turnosDelMes(emp.id, anio, m).length > 0)
      || pagosSueltosDelMes(anio, m).length > 0
      || recibosDelMes(anio, m).length > 0
      || empleados.some(emp => (adelantosReg.some(a => a.empId === emp.id && !a.lunes && a.anio === anio && a.mes === m)
            || semanasDelMes(anio, m).some(s => adelRegSem(emp.id, isoDate(s.lunes)).length)))
      || empleados.some(emp => (extraRegMes(emp, anio, m).length
            || semanasDelMes(anio, m).some(s => extraRegSem(emp, isoDate(s.lunes)).length)));
  }

  return {
    /** Carga lo que devuelve la acción 'list', igual que la pantalla. */
    cargar(d) {
    empleados = (d.empleados || []).map(e => ({ ...e, monto:+e.monto, valorHora:+e.valorHora, horasPactadas:+e.horasPactadas, diasSemana:+e.diasSemana, activo: e.activo == null ? 1 : +e.activo, fechaCierre: e.fechaCierre || "", enAsistencia: +e.enAsistencia || 0, asistDefault: e.asistDefault == null ? 1 : +e.asistDefault, registracion: e.registracion || "negro", banco: +e.banco || 0, cobraAgui: e.cobraAgui == null ? 1 : +e.cobraAgui }));
    mov = d.mov || {}; movSem = d.movSem || {}; asist = d.asist || {};
    pagos = (d.pagos || []).map(p => ({ ...p, monto: +p.monto }));
    turnos = (d.turnos || []).map(t => ({ ...t, empId: +t.empId }));
    recibos = (d.recibos || []).map(r => ({ ...r, empId: +r.empId, anio: +r.anio, mes: +r.mes }));
    sugMap = d.sug || {};
    sueldos = d.sueldos || {};
    plusHist = d.plusHist || {};
    regHist = d.regHist || {};
    apTildes = d.apTildes || {};
    vacaciones = (d.vacaciones || []).map(v => ({ ...v, empId: +v.empId, dias: +v.dias, periodo: +v.periodo || 0 }));
    vacCorr = d.vacCorr && typeof d.vacCorr === "object" && !Array.isArray(d.vacCorr) ? d.vacCorr : {};
    vacManual = (d.vacManual || []).map(v => ({ ...v, id: +v.id, empId: +v.empId, periodo: +v.periodo, dias: +v.dias }));
    acuerdoHist = {};
    for (const id in (d.acuerdoHist || {})) acuerdoHist[id] = (d.acuerdoHist[id] || [])
      .map(x => ({ desde: x.desde, tipo: x.tipo, monto: +x.monto || 0, horasPactadas: +x.horasPactadas || 0, valorHora: +x.valorHora || 0, nota: x.nota || "" }))
      .sort((a, b) => a.desde.localeCompare(b.desde));
    cierres = d.cierres || {};
    reemplazosReg = (d.reemplazos || []).map(r => ({ ...r, ausenteId: +r.ausenteId, reemplazoId: +r.reemplazoId, horas: +r.horas, extra: +r.extra }));
    locales = (d.locales || []).map(l => ({ ...l, id: +l.id }));
    empLocal = d.empLocal || {};
    feriados = (d.feriados || []).map(f => ({ ...f, id: +f.id }));
    feriadoTrab = (d.feriadoTrab || []).map(t => ({ ...t, feriadoId: +t.feriadoId, empId: +t.empId, horas: +t.horas, francos: +t.francos, horasPago: +t.horasPago || 0 }));
    aguinaldos = (d.aguinaldos || []).map(a => ({ empId: +a.empId, anio: +a.anio, sem: +a.sem, corresponde: +a.corresponde,
      monto: a.monto == null ? null : +a.monto, cuotas: (a.cuotas || []).map(c => ({ fecha: c.fecha, monto: +c.monto })) }));
    aguiPagos = (d.aguiPagos || []).map(p => ({ ...p, id: +p.id, empId: +p.empId, anio: +p.anio, sem: +p.sem, monto: +p.monto }));
    aguiRecibos = (d.aguiRecibos || []).map(r => ({ ...r, empId: +r.empId, anio: +r.anio, sem: +r.sem, neto: +r.neto, bruto: +r.bruto, costo: +r.costo }));
    pagosCaja = d.pagosCaja ? d.pagosCaja.map(p => ({ ...p, empId: +p.empId, anio: +p.anio, mes: +p.mes, monto: +p.monto })) : null;
    adelCajaPend = (d.adelantosCaja || []).map(a => ({ ...a, empId: +a.empId, monto: +a.monto }));
    cacheMesDatos = new Map();
    adelantosReg = (d.adelantos || []).map(a => ({ ...a, empId: +a.empId, monto: +a.monto,
      anio: a.anio == null ? null : +a.anio, mes: a.mes == null ? null : +a.mes, lunes: a.lunes || null }));
    horasExtraReg = (d.horasExtra || []).map(a => ({ ...a, empId: +a.empId, horas: +a.horas,
      anio: a.anio == null ? null : +a.anio, mes: a.mes == null ? null : +a.mes, lunes: a.lunes || null }));
    },
    totalesMes, cuadroMes, cierreDe, localDeEmp, resumenAPagar, apLeer, apPagado, aguiDeudas, destinoAdelantoCaja,
    get empleados() { return empleados; },
  };
}
