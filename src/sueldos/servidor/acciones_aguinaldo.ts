/**
 * Acciones de api.php: AGUINALDO a mano. Por persona y semestre: si le corresponde, el monto en mano y sus cuotas
 * (agui_guardar); los pagos en mano o por banco (agui_pagar, agui_anular) y el recibo de aguinaldo, la parte por banco
 * (agui_recibo_guardar, agui_recibo_borrar). Cada una copia su `case` línea por línea.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Accion } from './api';
import { aguiPagado, idemReservar } from './base';
import { empty, fechaValida, floatval, intval, jsonPhp, mbSubstr, round, strval, trim } from './php';
import { comoArray, g } from './acciones_fichas';

/** number_format($x, 2, ',', '.') */
export function numberFormat(x: number): string {
  const r = round(Math.abs(x), 2);
  const [ent, dec] = r.toFixed(2).split('.');
  return (x < 0 && r !== 0 ? '-' : '') + ent.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + dec;
}
/** json_decode($x, true) ?: [] */
const cuotasDe = (x: unknown) => { try { const j = JSON.parse(strval(x)); return !j || (Array.isArray(j) && !j.length) ? [] : j; } catch { return []; } };

export const ACCIONES_AGUINALDO: Record<string, Accion> = {
  /* ---- AGUINALDO de una persona en un semestre: si le corresponde, el monto en mano (lo escribe el dueño) y sus
     cuotas (1 a 4, que suman el monto). Sin monto no hay cuotas. ---- */
  agui_guardar: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0), anio = intval(b.anio ?? 0), sem = intval(b.sem ?? 0);
    const fe: any = await ctx.db.fila('SELECT nombre, cobra_agui FROM sue_empleados WHERE id = ?', emp);
    if (!fe || anio < 2000 || anio > 2100 || ![1, 2].includes(sem)) ctx.out({ error: 'datos_invalidos' });
    const monto = (b.monto ?? null) === null || b.monto === '' ? null : round(floatval(b.monto), 2);
    if (monto !== null && (monto < 0 || monto > 1e9)) ctx.out({ error: 'monto_invalido' });
    let cuotas: { fecha: string; monto: number }[] = [];
    if (monto !== null && monto > 0) {
      for (const c of comoArray(b.cuotas ?? [])) {
        const cm = round(floatval(g(c, 'monto') ?? 0), 2);
        if (!fechaValida(g(c, 'fecha') ?? '')) ctx.out({ error: 'cuota_fecha' });
        if (cm <= 0) ctx.out({ error: 'cuota_monto' });
        cuotas.push({ fecha: g(c, 'fecha'), monto: cm });
      }
      if (cuotas.length < 1 || cuotas.length > 4) ctx.out({ error: 'cuotas_cantidad' });
      if (Math.abs(cuotas.reduce((s, c) => s + c.monto, 0) - monto) > 0.005) ctx.out({ error: 'cuotas_suma' });
      cuotas = [...cuotas].sort((x, y) => (x.fecha < y.fecha ? -1 : x.fecha > y.fecha ? 1 : 0));
    }
    const pagado = await aguiPagado(ctx.db, emp, anio, sem, 'mano');
    if (empty(b.corresponde) && pagado + await aguiPagado(ctx.db, emp, anio, sem, 'banco') > 0) ctx.out({ error: 'tiene_pagos' });
    if ((monto ?? 0) < pagado - 0.005) ctx.out({ error: 'menos_que_pagado', detalle: 'Ya se le pagaron $' + numberFormat(pagado) + ' en mano: el monto no puede ser menor.' });
    const antes: any = await ctx.db.fila('SELECT corresponde, monto, cuotas FROM sue_aguinaldos WHERE emp_id = ? AND anio = ? AND semestre = ?', emp, anio, sem);
    await ctx.db.ejecutar(`INSERT INTO sue_aguinaldos (emp_id, anio, semestre, corresponde, monto, cuotas) VALUES (?,?,?,?,?,?)
      ON CONFLICT (emp_id, anio, semestre) DO UPDATE SET corresponde = EXCLUDED.corresponde, monto = EXCLUDED.monto, cuotas = EXCLUDED.cuotas`,
    emp, anio, sem, !empty(b.corresponde) ? 1 : 0, monto, jsonPhp(cuotas));
    // Para el registro: lo que había antes (sin fila = lo de la ficha, sin monto)
    ctx.logExtra = { nombre: fe.nombre, monto, cuotas, antes: antes
      ? { corresponde: intval(antes.corresponde), monto: antes.monto === null ? null : floatval(antes.monto), cuotas: cuotasDe(antes.cuotas) }
      : { corresponde: intval(fe.cobra_agui), monto: null, cuotas: [] } };
    ctx.out({ ok: true });
  },

  /* ---- PAGO de aguinaldo: el día, el monto, quién lo cargó y si fue en mano o por banco. Nunca más de lo que falta:
     en mano, del monto asignado; por banco, del neto del recibo de aguinaldo (sin recibo no se paga). ---- */
  agui_pagar: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0), anio = intval(b.anio ?? 0), sem = intval(b.sem ?? 0);
    const monto = round(floatval(b.monto ?? 0), 2);
    const fecha = strval(b.fecha ?? '');
    const medio = b.medio ?? '';
    if (!['mano', 'banco'].includes(medio)) ctx.out({ error: 'medio_invalido' });
    if (!fechaValida(fecha)) ctx.out({ error: 'fecha_invalida' });
    if (monto <= 0) ctx.out({ error: 'monto_invalido' });
    const r = await ctx.tx(async () => {
      if (!(await idemReservar(ctx.db, b.idem ?? null, 'agui_pagar'))) return null;
      // Bloquea a la persona: dos pagos a la vez no pueden pasarse del total
      const a: any = await ctx.db.fila(`SELECT e.nombre, COALESCE(a.corresponde, e.cobra_agui) AS corresponde, a.monto, r.neto
        FROM sue_empleados e LEFT JOIN sue_aguinaldos a ON a.emp_id = e.id AND a.anio = ? AND a.semestre = ?
        LEFT JOIN sue_agui_recibos r ON r.emp_id = e.id AND r.anio = ? AND r.semestre = ? WHERE e.id = ? FOR UPDATE OF e`, anio, sem, anio, sem, emp);
      const total = a ? floatval(medio === 'mano' ? a.monto : a.neto) : 0;
      if (!a || !intval(a.corresponde) || !(total > 0)) ctx.out({ error: medio === 'mano' ? 'sin_asignar' : 'sin_recibo' });
      const saldo = round(total - await aguiPagado(ctx.db, emp, anio, sem, medio), 2);
      if (monto > saldo + 0.005) ctx.out({ error: 'pasa_saldo', detalle: 'Le falta pagar $' + numberFormat(Math.max(0, saldo)) + (medio === 'mano' ? ' en mano' : ' por banco') + ': no se puede pagar más.' });
      await ctx.db.ejecutar('INSERT INTO sue_agui_pagos (emp_id, anio, semestre, medio, fecha, monto, quien) VALUES (?,?,?,?,?,?,?)',
        emp, anio, sem, medio, fecha, monto, ctx.quienSoy());
      return { nombre: a.nombre, saldo };
    });
    if (r === null) return ctx.out({ ok: true, duplicado: true });
    ctx.logExtra = { nombre: r.nombre, saldo: round(r.saldo - monto, 2) };
    ctx.out({ ok: true });
  },

  /* ---- Anular un pago de aguinaldo (se borra; queda en el Registro de cambios) ---- */
  agui_anular: async (ctx) => {
    const b = ctx.body();
    // El monto como texto, como lo da PDO (así queda igual en el registro)
    const row: any = await ctx.db.fila(`SELECT p.emp_id AS "empId", p.anio, p.semestre AS sem, p.medio, p.fecha, p.monto::text AS monto, p.quien, e.nombre
      FROM sue_agui_pagos p JOIN sue_empleados e ON e.id = p.emp_id WHERE p.id = ?`, intval(b.id ?? 0));
    if (!row) ctx.out({ error: 'no_existe' });
    await ctx.db.ejecutar('DELETE FROM sue_agui_pagos WHERE id = ?', intval(b.id));
    ctx.logExtra = { empId: intval(row.empId), borrado: row };
    ctx.out({ ok: true });
  },

  /* ---- RECIBO DE AGUINALDO (la parte por banco): aparte del recibo del mes, por persona y semestre. Lo lee
     import_recibo; acá se guarda o se borra. Con pagos por banco, el neto no baja de lo pagado ni se puede borrar. ---- */
  agui_recibo_guardar: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0), anio = intval(b.anio ?? 0), sem = intval(b.sem ?? 0);
    const nombre = await ctx.db.columna('SELECT nombre FROM sue_empleados WHERE id = ?', emp);
    if (nombre === null || anio < 2000 || anio > 2100 || ![1, 2].includes(sem)) ctx.out({ error: 'datos_invalidos' });
    const neto = round(floatval(b.neto ?? 0), 2);
    if (neto <= 0 || neto > 1e9) ctx.out({ error: 'neto_invalido' });
    const pagado = await aguiPagado(ctx.db, emp, anio, sem, 'banco');
    if (neto < pagado - 0.005) ctx.out({ error: 'menos_que_pagado', detalle: 'Ya se le pagaron $' + numberFormat(pagado) + ' por banco: el neto no puede ser menor.' });
    const antes = await ctx.db.columna('SELECT neto FROM sue_agui_recibos WHERE emp_id = ? AND anio = ? AND semestre = ?', emp, anio, sem);
    await ctx.db.ejecutar(`INSERT INTO sue_agui_recibos (emp_id, anio, semestre, neto, bruto, costo_total, nombre_pdf) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT (emp_id, anio, semestre) DO UPDATE SET neto = EXCLUDED.neto, bruto = EXCLUDED.bruto, costo_total = EXCLUDED.costo_total, nombre_pdf = EXCLUDED.nombre_pdf`,
    emp, anio, sem, neto, round(Math.max(0, floatval(b.bruto ?? 0)), 2), round(Math.max(0, floatval(b.costo_total ?? 0)), 2),
    mbSubstr(trim(strval(b.nombre_pdf ?? '')), 0, 160));
    ctx.logExtra = { nombre, antes: antes === null ? null : floatval(antes) };
    ctx.out({ ok: true });
  },
  agui_recibo_borrar: async (ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0), anio = intval(b.anio ?? 0), sem = intval(b.sem ?? 0);
    if (await aguiPagado(ctx.db, emp, anio, sem, 'banco') > 0) ctx.out({ error: 'tiene_pagos_banco' });
    const row: any = await ctx.db.fila(`SELECT r.neto, e.nombre FROM sue_agui_recibos r JOIN sue_empleados e ON e.id = r.emp_id
      WHERE r.emp_id = ? AND r.anio = ? AND r.semestre = ?`, emp, anio, sem);
    if (!row) ctx.out({ error: 'no_existe' });
    await ctx.db.ejecutar('DELETE FROM sue_agui_recibos WHERE emp_id = ? AND anio = ? AND semestre = ?', emp, anio, sem);
    ctx.logExtra = { nombre: row.nombre, neto: floatval(row.neto) };
    ctx.out({ ok: true });
  },
};
