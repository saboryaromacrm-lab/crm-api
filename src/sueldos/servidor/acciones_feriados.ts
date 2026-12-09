// Acciones de api.php: FERIADOS — los días y quién trabajó cada uno. El que trabaja un FERIADO cobra sus horas otra
// vez (doble, en negro), se le da un franco a favor o las dos cosas. Un NO LABORABLE es un día normal: solo queda anotado.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Ctx, Respuesta, asistenciaMarcar } from './base';
import { intval, floatval, strval, round, empty, trim, mbSubstr, fechaValida, diaSemana, diaSemanaN } from './php';
import {
  TIPOS_CON_FRANCOS, TIPOS_FERIADO, empFranjas, empBasico, empVigente, francosPorFranja, francosDeHoras, horasTurnoEmp, vacacionEn, cubreA,
  ferCreditos, ferFrancosPuestos, ferQuitarFrancos, ferCubrirExcesos, ferFrancosTxt,
} from './registros_lib';

type Fila = Record<string, any>;
const ddmm = (f: string) => f.slice(8, 10) + '/' + f.slice(5, 7);
const TIPOS = ['feriado', 'no_laborable'];

export const ACCIONES_FERIADOS: Record<string, (ctx: Ctx) => Promise<void>> = {
  feriado_guardar: async (ctx: Ctx) => {
    const b = ctx.body();
    let id = intval(b.id ?? 0);
    const fecha = strval(b.fecha ?? '');
    const nombre = mbSubstr(trim(strval(b.nombre ?? '').replace(/\s+/gu, ' ')), 0, 120);
    const tipo = strval(b.tipo ?? '');
    if (!fechaValida(fecha)) ctx.out({ error: 'fecha_invalida' });
    if (nombre === '') ctx.out({ error: 'nombre_vacio' });
    if (!TIPOS.includes(tipo)) ctx.out({ error: 'tipo_invalido' });
    if (await ctx.db.columna('SELECT id FROM sue_feriados WHERE fecha = ? AND id <> ?', fecha, id)) ctx.out({ error: 'fecha_repetida' });
    if (id > 0) {
      const old = await ctx.db.fila<Fila>('SELECT fecha, nombre, tipo FROM sue_feriados WHERE id = ?', id);
      if (!old) ctx.out({ error: 'feriado_inexistente' });
      const nMarcas = intval(await ctx.db.columna('SELECT COUNT(*) FROM sue_feriado_emp WHERE feriado_id = ?', id));
      // Cambiar la fecha o el tipo mueve plata y faltas: no en un mes cerrado (el nombre sí)
      if ((old.fecha !== fecha || old.tipo !== tipo) && ((await ctx.fechaCerrada(old.fecha)) || (await ctx.fechaCerrada(fecha))))
        ctx.out({ error: 'mes_cerrado' });
      const puestos = old.tipo === 'feriado' ? await ferFrancosPuestos(ctx, id) : [];
      // Pasar a no laborable borra quién lo trabajó (y los francos puestos por él): se pide confirmarlo
      if (tipo === 'no_laborable' && old.tipo === 'feriado' && nMarcas > 0 && empty(b.borrarMarcas))
        ctx.out({ error: 'tiene_marcas', n: nMarcas, francos: puestos.length });
      if (tipo === 'no_laborable' && puestos.length) {
        for (const r of puestos) if (await ctx.fechaCerrada(r.fecha))
          ctx.out({ error: 'mes_cerrado', detalle: 'Hay un franco puesto por este feriado (' + ddmm(r.fecha) + ') en un mes cerrado. Reabrilo primero.' });
      }
      // Moverlo de fecha: los francos puestos por él tienen que seguir quedando DESPUÉS
      if (tipo === 'feriado' && old.fecha !== fecha) {
        const antes = puestos.filter((r) => r.fecha <= fecha);
        if (antes.length) ctx.out({ error: 'francos_antes', detalle: 'Hay francos puestos por este feriado el ' + ferFrancosTxt(antes, 1)
          + ': tienen que ser después del feriado. Sacalos primero (o elegí otra fecha).' });
      }
      await ctx.tx(async () => {
        await ctx.db.ejecutar('UPDATE sue_feriados SET fecha = ?, nombre = ?, tipo = ? WHERE id = ?', fecha, nombre, tipo, id);
        if (tipo === 'no_laborable') {
          await ferQuitarFrancos(ctx, puestos);
          await ctx.db.ejecutar('DELETE FROM sue_feriado_emp WHERE feriado_id = ?', id);
        }
      });
      ctx.logExtra = { antes: old, ...(tipo === 'no_laborable' && nMarcas ? { marcasBorradas: nMarcas, francosBorrados: puestos.length } : {}) };
    } else {
      if (await ctx.fechaCerrada(fecha)) ctx.out({ error: 'mes_cerrado' });
      id = await ctx.db.insertar('INSERT INTO sue_feriados (fecha, nombre, tipo) VALUES (?,?,?)', fecha, nombre, tipo);
    }
    ctx.out({ ok: true, id });
  },

  feriado_borrar: async (ctx: Ctx) => {
    const id = intval(ctx.body().id ?? 0);
    const old = await ctx.db.fila<Fila>('SELECT fecha, nombre, tipo FROM sue_feriados WHERE id = ?', id);
    if (!old) ctx.out({ ok: true });
    if (await ctx.fechaCerrada(old.fecha)) ctx.out({ error: 'mes_cerrado' });
    // Los francos puestos por este feriado se sacan con él
    const puestos = await ferFrancosPuestos(ctx, id);
    for (const r of puestos) if (await ctx.fechaCerrada(r.fecha))
      ctx.out({ error: 'mes_cerrado', detalle: 'Hay un franco puesto por este feriado (' + ddmm(r.fecha) + ') en un mes cerrado. Reabrilo primero.' });
    ctx.logExtra = { borrado: old, marcas: intval(await ctx.db.columna('SELECT COUNT(*) FROM sue_feriado_emp WHERE feriado_id = ?', id)), francosBorrados: puestos.length };
    await ctx.tx(async () => {
      await ferQuitarFrancos(ctx, puestos);
      await ctx.db.ejecutar('DELETE FROM sue_feriados WHERE id = ?', id);   // sus marcas se van con él
    });
    ctx.out({ ok: true });
  },

  feriados_importar: async (ctx: Ctx) => {
    const dias = ctx.body().dias ?? [];
    const lista: any[] = dias !== null && typeof dias === 'object' ? Object.values(dias) : [];
    if (dias === null || typeof dias !== 'object' || !lista.length || lista.length > 40) ctx.out({ error: 'datos_invalidos' });
    let n = 0; const saltados: string[] = [];
    for (const d of lista) {
      // $d['x'] ?? '' de algo que no es un array (un texto, un número): ''
      const campo = (k: string) => (d !== null && typeof d === 'object' ? d[k] : undefined) ?? '';
      const f = strval(campo('fecha'));
      const nom = mbSubstr(trim(strval(campo('nombre'))), 0, 120);
      const t = strval(campo('tipo'));
      if (!fechaValida(f) || nom === '' || !TIPOS.includes(t)) ctx.out({ error: 'datos_invalidos' });
      if (await ctx.fechaCerrada(f)) { saltados.push(f); continue; }
      n += await ctx.db.ejecutar('INSERT INTO sue_feriados (fecha, nombre, tipo) VALUES (?,?,?) ON CONFLICT (fecha) DO NOTHING', f, nom, t);
    }
    ctx.logExtra = { agregados: n };
    ctx.out({ ok: true, agregados: n, cerrados: saltados });
  },

  /* Quién trabajó un feriado y cómo se le compensa: cobra doble (pago), franco a favor, de 2 francos (día entero) o 1
     (un turno), o las dos cosas (ambos): el franco y además se le pagan doble 'horasPago' horas (hasta las que
     trabajó). Si con el cambio sobran francos ya PUESTOS por este feriado, se avisa: con borrarFrancos se sacan. */
  feriado_marcar: async (ctx: Ctx) => {
    const b = ctx.body();
    const fid = intval(b.feriadoId ?? 0);
    const emp = intval(b.empId ?? 0);
    const fer = await ctx.db.fila<Fila>('SELECT id, fecha, nombre, tipo FROM sue_feriados WHERE id = ?', fid);
    if (!fer) ctx.out({ error: 'feriado_inexistente' });
    if (fer.tipo !== 'feriado') ctx.out({ error: 'no_laborable' });
    if (await ctx.fechaCerrada(fer.fecha)) ctx.out({ error: 'mes_cerrado' });
    const e = await ctx.db.fila<Fila>('SELECT id, nombre, tipo, activo, fecha_cierre, ingreso, hora_desde, hora_hasta, hora_desde2, hora_hasta2, francos_mes FROM sue_empleados WHERE id = ?', emp);
    if (!e) ctx.out({ error: 'empleado_inexistente' });
    ctx.logExtra = { nombre: e.nombre, fecha: fer.fecha, feriado: fer.nombre };
    const prev = await ctx.db.fila<Fila>('SELECT modo, horas, francos, horas_pago FROM sue_feriado_emp WHERE feriado_id = ? AND emp_id = ?', fid, emp);
    const nf = empFranjas(e);
    const valor = francosPorFranja(e);                 // francos que gasta un turno
    const trabajo = !empty(b.trabajo);
    const modo = trabajo ? strval(b.modo ?? 'pago') : 'pago';
    if (!['pago', 'franco', 'ambos'].includes(modo)) ctx.out({ error: 'datos_invalidos' });
    const conFranco = modo !== 'pago';                 // franco, o franco y pago
    const horas = trabajo ? round(floatval(strval(b.horas ?? 0).replace(/,/g, '.')), 2) : 0;
    let francos = 0;
    let horasPago = 0;
    if (trabajo) {
      if (!TIPOS_FERIADO.includes(e.tipo)) ctx.out({ error: 'tipo_sin_feriado' });
      if (!empVigente(e, fer.fecha) || (!empty(e.ingreso) && e.ingreso > fer.fecha)) ctx.out({ error: 'empleado_inactivo' });
      if (await vacacionEn(ctx, emp, fer.fecha)) ctx.out({ error: 'de_vacaciones' });
      if (conFranco && !TIPOS_CON_FRANCOS.includes(e.tipo)) ctx.out({ error: 'tipo_sin_francos' });
      if (!(horas > 0) || horas > 24) ctx.out({ error: 'horas_invalidas' });
      if (conFranco) {
        const vino = b.francos !== undefined && b.francos !== null && b.francos !== '';
        // En TURNOS: 2 = día entero, 1 = un turno. Una pantalla vieja los manda en días
        if (vino && (b.unidad ?? '') !== 'turno')
          ctx.out({ error: 'pantalla_vieja', detalle: 'Cambió cómo se cuentan los francos (ahora 1 franco = 1 turno de 4,5 hs). Recargá la página.' });
        // Lo que eligió el dueño; si no vino, el que ya tenía; si no, la sugerencia por horas
        francos = vino ? floatval(b.francos)
          : (prev && prev.modo !== 'pago' && floatval(prev.francos) > 0 ? floatval(prev.francos) : francosDeHoras(horas, horasTurnoEmp(e, 0)));
        if (![1, 2].includes(francos)) ctx.out({ error: 'francos_invalidos' });
        if (francos < 2 && nf === 1) ctx.out({ error: 'medio_sin_turnos', detalle: 'Trabaja de corrido (un solo turno): el franco es de día entero (2 francos).' });
      }
      // Franco y pago: las horas que se pagan doble (si no vienen, todas las que trabajó)
      if (modo === 'ambos') {
        horasPago = b.horasPago !== undefined && b.horasPago !== null && b.horasPago !== '' ? round(floatval(strval(b.horasPago).replace(/,/g, '.')), 2) : horas;
        if (!(horasPago > 0) || horasPago > horas) ctx.out({ error: 'horas_pago_invalidas' });
      }
    }
    // ¿Sobran francos ya puestos por este feriado?
    const puestos = await ferFrancosPuestos(ctx, fid, emp);
    const sobran = Math.ceil((puestos.length * valor - francos) / valor - 1e-9);
    const quitar = sobran > 0 ? puestos.slice(0, sobran) : [];       // los últimos
    if (quitar.length) {
      for (const r of quitar) if (await ctx.fechaCerrada(r.fecha))
        ctx.out({ error: 'mes_cerrado', detalle: 'El franco del ' + ddmm(r.fecha) + ' (puesto por este feriado) está en un mes cerrado. Reabrilo primero.' });
      if (empty(b.borrarFrancos)) ctx.out({ error: 'tiene_francos', n: quitar.length, txt: ferFrancosTxt(quitar, nf) });
      ctx.logExtra.francosBorrados = quitar.map((r) => r.fecha + '|' + r.franja);
    }
    const cubiertos = await ctx.tx(async () => {
      await ferQuitarFrancos(ctx, quitar);
      if (!trabajo) await ctx.db.ejecutar('DELETE FROM sue_feriado_emp WHERE feriado_id = ? AND emp_id = ?', fid, emp);
      else await ctx.db.ejecutar(`INSERT INTO sue_feriado_emp (feriado_id, emp_id, modo, horas, francos, horas_pago) VALUES (?,?,?,?,?,?)
          ON CONFLICT (feriado_id, emp_id) DO UPDATE SET modo = EXCLUDED.modo, horas = EXCLUDED.horas, francos = EXCLUDED.francos, horas_pago = EXCLUDED.horas_pago`,
        fid, emp, modo, horas, francos, horasPago);
      return trabajo && conFranco ? ferCubrirExcesos(ctx, e, fid, fer.fecha) : [];
    });
    if (cubiertos.length) ctx.logExtra.francosCubiertos = cubiertos;
    ctx.out({ ok: true, quitados: quitar.length, cubiertos: [...new Set(cubiertos)],
      fila: trabajo ? { feriadoId: fid, empId: emp, fecha: fer.fecha, modo, horas, francos, horasPago } : null });
  },

  /* PONER (o sacar) el franco de un feriado trabajado en el mapa: el día y el turno (franja 0 = el día entero). Siempre
     después del feriado y sin pasarse de lo que le dio. No gasta el cupo de la ficha. */
  feriado_franco: async (ctx: Ctx) => {
    const b = ctx.body();
    const fid = intval(b.feriadoId ?? 0);
    const emp = intval(b.empId ?? 0);
    const fecha = strval(b.fecha ?? '');
    const franja = intval(b.franja ?? 0);
    const on = !empty(b.on);
    if (!fechaValida(fecha) || ![0, 1, 2].includes(franja)) ctx.out({ error: 'datos_invalidos' });
    const fer = await ctx.db.fila<Fila>('SELECT id, fecha, nombre, tipo FROM sue_feriados WHERE id = ?', fid);
    if (!fer || fer.tipo !== 'feriado') ctx.out({ error: 'feriado_inexistente' });
    const e = await empBasico(ctx, emp);
    if (!e) ctx.out({ error: 'empleado_inexistente' });
    if (!TIPOS_CON_FRANCOS.includes(e.tipo)) ctx.out({ error: 'tipo_sin_francos' });
    const mk = await ctx.db.fila<Fila>('SELECT modo, francos FROM sue_feriado_emp WHERE feriado_id = ? AND emp_id = ?', fid, emp);
    if (!mk || mk.modo === 'pago') ctx.out({ error: 'sin_franco_feriado' });
    if (await ctx.fechaCerrada(fecha)) ctx.out({ error: 'mes_cerrado' });
    const nf = empFranjas(e);
    if (franja > nf) ctx.out({ error: 'franja_invalida' });
    const franjas = franja === 0 ? Array.from({ length: nf }, (_, i) => i + 1) : [franja];
    ctx.logExtra = { nombre: e.nombre, feriado: fer.nombre, fechaFeriado: fer.fecha };
    const hoy: Record<number, Fila> = {};
    for (const r of await ctx.db.filas<Fila>('SELECT franja, franco, fer_id FROM sue_asistencias WHERE emp_id = ? AND fecha = ?', emp, fecha)) hoy[intval(r.franja)] = r;
    const esDeEste = (fr: number) => hoy[fr] !== undefined && intval(hoy[fr].franco) === 1 && intval(hoy[fr].fer_id) === fid;
    if (!on) {
      const filas = franjas.filter(esDeEste).map((fr) => ({ emp_id: emp, fecha, franja: fr }));
      await ctx.tx(() => ferQuitarFrancos(ctx, filas));
      ctx.out({ ok: true, quitados: filas.length });
    }
    if (fecha <= fer.fecha) ctx.out({ error: 'franco_antes_feriado' });
    if (!empVigente(e, fecha)) ctx.out({ error: 'empleado_inactivo' });
    const ing = strval((await ctx.db.columna('SELECT ingreso FROM sue_empleados WHERE id = ?', emp)) || '');
    if (ing !== '' && fecha < ing) ctx.out({ error: 'empleado_inactivo' });
    if (diaSemana(fecha) === 0) ctx.out({ error: 'franco_domingo' });
    const ds = intval(e.dias_semana) >= 1 && intval(e.dias_semana) <= 6 ? intval(e.dias_semana) : 6;
    if (diaSemanaN(fecha) > ds) ctx.out({ error: 'no_trabaja_ese_dia' });
    if (await vacacionEn(ctx, emp, fecha)) ctx.out({ error: 'de_vacaciones' });
    if ((await cubreA(ctx, emp, fecha)) !== null) ctx.out({ error: 'cubre_ese_dia' });
    // Solo los turnos que todavía no son franco de ESTE feriado
    const poner = franjas.filter((fr) => !esDeEste(fr));
    if (!poner.length) ctx.out({ ok: true, puestos: 0 });
    const valor = francosPorFranja(e);
    try {
      await ctx.tx(async () => {
        // Lo que le queda de ese feriado, con su renglón trabado: dos cargas a la vez no lo usan dos veces
        await ctx.db.filas('SELECT francos FROM sue_feriado_emp WHERE feriado_id = ? AND emp_id = ? FOR UPDATE', fid, emp);
        const c = (await ferCreditos(ctx, e)).get(fid) ?? null;
        if (!c || poner.length * valor > c.queda + 1e-9)
          ctx.out({ error: 'sin_saldo_feriado', queda: c ? c.queda : 0,
            detalle: c && c.queda > 0 ? 'De ese feriado le queda ' + (c.queda === 1 ? '1 franco (un turno)' : c.queda + ' francos') + '.' : 'Ya usó el franco de ese feriado.' });
        for (const fr of poner) { const x = await asistenciaMarcar(ctx.db, emp, fecha, fr, 0, null, null, null, 1, fid); if (x !== '') throw new Error(x); }
      });
    } catch (ex) { if (ex instanceof Respuesta) throw ex; ctx.out({ error: ex instanceof Error ? ex.message : String(ex) }); }
    ctx.out({ ok: true, puestos: poner.length });
  },
};
