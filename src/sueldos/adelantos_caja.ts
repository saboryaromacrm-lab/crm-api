/**
 * LOS ADELANTOS DE LA CAJA ENTRAN SOLOS A SUELDOS (10/12/2026, auditoría de Sueldos con el dueño).
 *
 * Antes había que traerlos a mano (Sueldos › Adelantos › «Traer de la caja») y, mientras nadie lo hacía, A pagar armaba
 * el sobre sin descontarlos: riesgo de pagarlos dos veces. Ahora, cada vez que se abre Sueldos o «Dónde está mi plata»:
 *  · Cada adelanto de la caja (central o de un local; concepto de adelanto que no sea de aguinaldo) con el empleado
 *    elegido, de una persona con ficha, que todavía no está en Sueldos ni se descartó, entra a su ficha: al mes o a la
 *    semana de su día, con las mismas reglas que uno cargado a mano (destinoAdelantoCaja: la cuenta de la pantalla,
 *    copiada en el motor). Si no puede entrar (mes cerrado, todo en blanco, semana sin pagar…) queda en `pendientes`,
 *    con el motivo: la pantalla lo avisa arriba de Adelantos y de A pagar.
 *  · Uno que entró (solo o a mano) y después se anuló en la caja se borra, salvo con su mes cerrado (queda pendiente).
 *  · Uno borrado a mano en Sueldos queda en sue_adelantos_descartados (delete_adelanto) y no vuelve a entrar: la caja de
 *    un local no siempre se puede corregir (un turno cerrado no se anula).
 * Todo queda en el Registro de cambios de Sueldos a nombre de QUIEN.
 */
import type { Pool } from 'pg';
import { esConceptoAdelanto } from '../cashflow/conceptos';
import { enTransaccion, type Db } from './db';
import { leerTodo } from './datos';
import { crearMotor } from './motor';
import { registrar } from './servidor/base';
import { conLaCaja } from './servidor/acciones_erp';

export const QUIEN = 'Caja del ERP (automático)';

/** Un adelanto de la caja que no está (o no se pudo borrar) en Sueldos. */
export type AdelantoPendiente = { extId: string; empId: number; nombre: string; dia: string; monto: number; lugar: string; motivo: string };

type DeLaCaja = { ext: string; emp: number; nombre: string; dia: string; monto: number; anulado: boolean; lugar: string; usuario: string };

const Z = `'America/Argentina/Buenos_Aires'`;
const sinTildes = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Los adelantos de la caja de las personas con ficha, anulados incluidos. */
async function deLaCaja(db: Db): Promise<DeLaCaja[]> {
  const conceptos = (await db.filas('SELECT id, nombre, tipo FROM cashflow_conceptos'))
    .filter((c: any) => esConceptoAdelanto(c) && !sinTildes(c.nombre).includes('aguinaldo')).map((c) => Number(c.id));
  if (!conceptos.length) return [];
  const filas = await db.filas(`
    SELECT 'cashflow-' || m.id AS ext, e.id AS emp, e.nombre, to_char(m.fecha AT TIME ZONE ${Z}, 'YYYY-MM-DD') AS dia, m.importe,
           m.anulado_en IS NOT NULL AS anulado, 'Caja central (Cash Flow)' AS lugar, u.nombre AS usuario
      FROM cashflow_movimientos m JOIN sue_empleados e ON e.personal_id = m.personal_id LEFT JOIN usuarios u ON u.id = m.usuario_id
     WHERE m.tipo = 'egreso' AND m.concepto_id = ANY(?::int[])
    UNION ALL
    SELECT 'caja-' || m.id, e.id, e.nombre, to_char(m.fecha AT TIME ZONE ${Z}, 'YYYY-MM-DD'), m.importe,
           m.anulado_en IS NOT NULL, s.nombre, u.nombre
      FROM caja_movimientos m JOIN sue_empleados e ON e.personal_id = m.personal_id JOIN caja_sesiones cs ON cs.id = m.caja_sesion_id
      JOIN sucursales s ON s.id = cs.sucursal_id LEFT JOIN usuarios u ON u.id = m.usuario_id
     WHERE m.tipo = 'egreso' AND m.concepto_id = ANY(?::int[])
    ORDER BY 4, 1`, conceptos, conceptos);
  return filas.map((f) => ({ ext: String(f.ext), emp: Number(f.emp), nombre: String(f.nombre), dia: String(f.dia),
    // Db da los booleanos como 1/0 (como PDO)
    monto: Math.round(Number(f.importe) * 100) / 100, anulado: Number(f.anulado) === 1 || f.anulado === true,
    lugar: String(f.lugar ?? ''), usuario: String(f.usuario ?? '') }));
}

/**
 * Pone Sueldos al día con los adelantos de la caja (ver arriba) y devuelve los que no pudieron entrar. `hoy`
 * 'AAAA-MM-DD' (hora argentina). Todo o nada, y de a uno por vez (dos pantallas abiertas no los cargan dos veces).
 */
export async function traerAdelantosDeLaCaja(pool: Pool, hoy: string): Promise<AdelantoPendiente[]> {
  return enTransaccion(pool, async (db) => {
    await db.ejecutar(`SELECT pg_advisory_xact_lock(hashtext('sueldos: adelantos de la caja'))`);
    const caja = await deLaCaja(db);
    if (!caja.length) return [];
    const importados = new Map((await db.filas('SELECT id, emp_id, fecha, monto::text AS monto, anio, mes, lunes, ext_id FROM sue_adelantos WHERE ext_id IS NOT NULL'))
      .map((a) => [String(a.ext_id), a]));
    const descartados = new Set((await db.filas('SELECT ext_id FROM sue_adelantos_descartados')).map((d) => String(d.ext_id)));
    const nuevos = caja.filter((a) => !a.anulado && !importados.has(a.ext) && !descartados.has(a.ext));
    const anulados = caja.filter((a) => a.anulado && importados.has(a.ext));
    if (!nuevos.length && !anulados.length) return [];

    // Las reglas de la pantalla, con los datos de hoy (las mismas que «Registrar adelanto»)
    const motor = crearMotor(new Date(Number(hoy.slice(0, 4)), Number(hoy.slice(5, 7)) - 1, Number(hoy.slice(8, 10))));
    motor.cargar(JSON.parse(JSON.stringify(await conLaCaja(db, await leerTodo(db)))));
    const pendientes: AdelantoPendiente[] = [];
    const pendiente = (a: DeLaCaja, motivo: string) => pendientes.push({ extId: a.ext, empId: a.emp, nombre: a.nombre, dia: a.dia, monto: a.monto, lugar: a.lugar, motivo });

    for (const a of nuevos) {
      const emp = motor.empleados.find((e: any) => e.id === a.emp);
      if (!emp) continue;
      const x = motor.destinoAdelantoCaja(emp, a.dia);
      if (!x.ok) { pendiente(a, x.motivo || 'no puede entrar'); continue; }
      const nota = `${/^caja/i.test(a.lugar) ? a.lugar : `Caja ${a.lugar}`}${a.usuario ? ` · cargó ${a.usuario}` : ''}`.slice(0, 160);
      const fila = x.d.semanal ? { anio: null, mes: null, lunes: x.d.lunesISO } : { anio: x.f.anio, mes: x.f.mes, lunes: null };
      const n = await db.ejecutar(`INSERT INTO sue_adelantos (emp_id, fecha, monto, nota, anio, mes, lunes, ext_id) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT (ext_id) DO NOTHING`, a.emp, a.dia, a.monto, nota, fila.anio, fila.mes, fila.lunes, a.ext);
      if (n) await registrar(db, QUIEN, 'save_adelantos', { items: [{ empId: a.emp, fecha: a.dia, monto: a.monto, extId: a.ext, ...fila }], deLaCaja: 1 });
    }

    for (const a of anulados) {
      const r: any = importados.get(a.ext);
      const lunes = r.lunes ? String(r.lunes).slice(0, 10) : null;
      const cerrado = lunes
        ? [0, 5].some((d) => { const f = new Date(`${lunes}T00:00:00`); f.setDate(f.getDate() + d); return !!motor.cierreDe(f.getFullYear(), f.getMonth()); })
        : !!motor.cierreDe(Number(r.anio), Number(r.mes));
      if (cerrado) { pendiente(a, 'se anuló en la caja, pero su mes está cerrado en Sueldos: sigue descontándose hasta que se reabra'); continue; }
      await db.ejecutar('DELETE FROM sue_adelantos WHERE id = ?', Number(r.id));
      await registrar(db, QUIEN, 'delete_adelanto', { id: Number(r.id), empId: Number(r.emp_id), deLaCaja: 1, motivo: 'se anuló en la caja',
        borrado: { empId: Number(r.emp_id), fecha: String(r.fecha).slice(0, 10), monto: r.monto, anio: r.anio, mes: r.mes, lunes } });
    }
    return pendientes;
  });
}
