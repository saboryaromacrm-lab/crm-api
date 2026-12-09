/**
 * LO QUE CAMBIA POR ESTAR EN EL ERP (en la app eran otra cosa):
 *  - usuarios / usuario_guardar / usuario_borrar: los usuarios son los del ERP (se crean en Sistema › Usuarios y roles,
 *    con su clave de siempre). Acá el dueño solo les da los permisos de sueldos (sue_usuarios). `erp: true` le dice a la
 *    pantalla que esconda lo que no aplica (PIN, crear, borrar).
 *  - erp_adelantos: los adelantos de la caja se leen directo de la base del ERP (caja central y cajas de los locales),
 *    con la misma forma que los traía la app por internet. El nombre es el de la FICHA enlazada a ese empleado del ERP
 *    (sue_empleados.personal_id): así la pantalla, que reparte por nombre, los manda a la ficha correcta aunque el
 *    nombre no sea idéntico. erp_clave ya no hace falta (no hay clave: es la misma base).
 *  - save_empleado / delete_empleado: además, cada ficha tiene su empleado en el PERSONAL del ERP (el que se elige al
 *    dar un adelanto en la caja): al guardarla se enlaza al del mismo nombre que no tenga ficha o se crea, y sigue su
 *    nombre y su baja; borrada, se lo desactiva. Al personal que es un usuario del ERP no se le toca nada.
 *  - list trae además pagosCaja: los pagos de sueldo de la caja (egreso «Sueldos» con el empleado y el mes, en la caja
 *    central o la de un local, sin anular). A pagar los cuenta como pagado y tilda solo el sobre pagado completo.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { permisosLimpios, registrar, Respuesta, type Ctx } from './base';
import type { Db } from '../db';
import { fechaValida, intval, isNumeric, mbSubstr, round, strval } from './php';
import type { Accion } from './api';

export const PERMISO_ERP: Record<string, null | 'dueno' | [string, number][]> = {
  usuarios: 'dueno',
  usuario_guardar: 'dueno',
  usuario_borrar: 'dueno',
  erp_adelantos: [['adelantos', 2]],
};

/** Los usuarios del ERP que no son superadmin (estos ya son dueños), activos, con sus permisos de sueldos. */
async function usuariosErp(ctx: Ctx) {
  return ctx.db.filas(`SELECT u.id, u.nombre, s.montos, s.permisos, s.activo, s.creado
    FROM usuarios u JOIN roles r ON r.id = u.rol_id LEFT JOIN sue_usuarios s ON s.usuario_id = u.id
    WHERE u.activo AND NOT (r.permisos @> '["*"]'::jsonb) ORDER BY lower(u.nombre), u.id`);
}

export const ACCIONES_ERP: Record<string, Accion> = {
  usuarios: async (ctx) => {
    const lista = (await usuariosErp(ctx)).map((u) => {
      let p: any = {};
      try { p = JSON.parse(String(u.permisos ?? '{}')); } catch { p = {}; }
      const montos = Number(u.montos) === 1;
      return { id: Number(u.id), nombre: String(u.nombre), montos, permisos: permisosLimpios(p && typeof p === 'object' ? p : {}, montos),
        activo: u.activo === null ? 0 : Number(u.activo), sinAcceso: u.activo === null, creado: u.creado };
    });
    ctx.out({ erp: true, usuarios: lista });
  },
  usuario_guardar: async (ctx) => {
    const b = ctx.body();
    const id = intval(b.id ?? 0);
    const u = (await usuariosErp(ctx)).find((x) => Number(x.id) === id);
    if (!u) ctx.out({ error: 'usuario_erp', detalle: 'ese usuario no está en el ERP (los usuarios se crean en Sistema › Usuarios y roles)' });
    const montos = !!b.montos && b.montos !== '0';
    const perm = permisosLimpios(b.permisos && typeof b.permisos === 'object' && !Array.isArray(b.permisos) ? b.permisos : {}, montos);
    if (!Object.values(perm).some((n) => n > 0)) ctx.out({ error: 'sin_secciones' });
    // Darle acceso a alguien que no tenía («Dar acceso») lo deja activo
    const activo = u!.activo === null || b.activo == null || (!!b.activo && b.activo !== '0') ? 1 : 0;
    await ctx.db.ejecutar(`INSERT INTO sue_usuarios (usuario_id, montos, permisos, activo) VALUES (?,?,?,?)
      ON CONFLICT (usuario_id) DO UPDATE SET montos = EXCLUDED.montos, permisos = EXCLUDED.permisos, activo = EXCLUDED.activo`,
    id, montos ? 1 : 0, JSON.stringify(perm), activo);
    await registrar(ctx.db, ctx.quienSoy(), 'usuario_guardar', { id, nombre: strval(u!.nombre), montos, permisos: perm, activo });
    ctx.out({ ok: true, id });
  },
  usuario_borrar: async (ctx) => ctx.out({ error: 'en_el_erp', detalle: 'los usuarios se borran en Sistema › Usuarios y roles; acá se desactivan' }),

  erp_adelantos: async (ctx) => {
    const b = ctx.body();
    const desde = strval(b.desde ?? ''), hasta = strval(b.hasta ?? '');
    if (!fechaValida(desde) || !fechaValida(hasta) || desde > hasta) ctx.out({ error: 'fecha_invalida' });
    if (!ctx.p.adelantosCaja) ctx.out({ error: 'erp_error', detalle: 'No se pudieron leer los adelantos de la caja.' });
    const j = await ctx.p.adelantosCaja!(desde, hasta);
    const fichas = new Map<number, string>();
    for (const f of await ctx.db.filas('SELECT personal_id, nombre FROM sue_empleados WHERE personal_id IS NOT NULL')) fichas.set(Number(f.personal_id), String(f.nombre));
    const importados = new Map<string, number>();
    for (const a of await ctx.db.filas('SELECT id, ext_id FROM sue_adelantos WHERE ext_id IS NOT NULL')) importados.set(String(a.ext_id), Number(a.id));
    const lista: any[] = [];
    for (const a of j.adelantos as any[]) {
      const id = mbSubstr(strval(a.id ?? ''), 0, 40);
      if (id === '' || !fechaValida(strval(a.dia ?? '')) || !isNumeric(a.importe ?? null)) continue;
      const emp = a.empleado && typeof a.empleado === 'object' ? a.empleado : null;
      lista.push({ extId: id, dia: a.dia, importe: round(Number(a.importe), 2),
        nombre: ((emp && fichas.get(Number(emp.id))) || strval(emp?.nombre ?? a.detalle ?? '')).trim(), anulado: !!a.anulado,
        anuladoMotivo: strval(a.anuladoMotivo ?? ''), cargadoPor: strval(a.cargadoPor ?? ''), lugar: strval(a.lugar ?? ''),
        importadoId: importados.get(id) ?? null });
    }
    ctx.out({ ok: true, adelantos: lista });
  },
};

/** Los pagos de sueldo de la caja, por ficha (ver arriba). `mes` va de 0 a 11, como en la pantalla. */
export async function pagosCaja(db: Db) {
  const Z = `'America/Argentina/Buenos_Aires'`;
  const filas = await db.filas(`
    SELECT e.id AS emp, m.sueldo_mes, to_char(m.fecha AT TIME ZONE ${Z}, 'YYYY-MM-DD') AS dia, m.importe, 'Caja central (Cash Flow)' AS lugar, u.nombre AS usuario
      FROM cashflow_movimientos m JOIN sue_empleados e ON e.personal_id = m.personal_id LEFT JOIN usuarios u ON u.id = m.usuario_id
     WHERE m.sueldo_mes IS NOT NULL AND m.tipo = 'egreso' AND m.anulado_en IS NULL
    UNION ALL
    SELECT e.id, m.sueldo_mes, to_char(m.fecha AT TIME ZONE ${Z}, 'YYYY-MM-DD'), m.importe, s.nombre, u.nombre
      FROM caja_movimientos m JOIN sue_empleados e ON e.personal_id = m.personal_id JOIN caja_sesiones cs ON cs.id = m.caja_sesion_id
      JOIN sucursales s ON s.id = cs.sucursal_id LEFT JOIN usuarios u ON u.id = m.usuario_id
     WHERE m.sueldo_mes IS NOT NULL AND m.tipo = 'egreso' AND m.anulado_en IS NULL
    ORDER BY 3`);
  return filas.map((f) => ({ empId: Number(f.emp), anio: Number(String(f.sueldo_mes).slice(0, 4)), mes: Number(String(f.sueldo_mes).slice(5, 7)) - 1,
    dia: String(f.dia), monto: round(Number(f.importe), 2), lugar: String(f.lugar), cargadoPor: strval(f.usuario ?? '') }));
}

/** La ficha → su empleado en el personal del ERP (ver arriba). */
async function fichaAlPersonal(db: Db, id: number) {
  const f = await db.fila('SELECT nombre, activo, personal_id FROM sue_empleados WHERE id = ?', id);
  if (!f) return;
  const nombre = strval(f.nombre).trim().slice(0, 80), activo = Number(f.activo) === 1;
  let pid = f.personal_id === null ? null : Number(f.personal_id);
  if (pid === null) {
    const libre = await db.fila(`SELECT p.id FROM personal p LEFT JOIN usuarios u ON u.id = p.usuario_id
      WHERE lower(COALESCE(u.nombre, p.nombre)) = lower(?) AND NOT EXISTS (SELECT 1 FROM sue_empleados e WHERE e.personal_id = p.id)
      ORDER BY p.activo DESC, p.id LIMIT 1`, nombre);
    pid = libre ? Number(libre.id) : await db.insertar('INSERT INTO personal (nombre, activo) VALUES (?, ?)', nombre, activo);
    await db.ejecutar('UPDATE sue_empleados SET personal_id = ? WHERE id = ?', pid, id);
  }
  // El que ya estaba (o el homónimo que se enlazó, que pudo estar inactivo) queda activo o no como la ficha.
  await db.ejecutar('UPDATE personal SET nombre = ?, activo = ? WHERE id = ? AND usuario_id IS NULL', nombre, activo, pid);
}

/** save_empleado y delete_empleado de la app, con el personal del ERP después de que salieron bien. */
export function conPersonalErp(base: Record<string, Accion>): Record<string, Accion> {
  return {
    save_empleado: async (ctx) => {
      try { await base.save_empleado(ctx); } catch (e) {
        // La ficha ya se guardó: si enlazarla falla, igual se responde que salió bien (si no, al reintentar quedaría
        // duplicada). Se vuelve a intentar en el próximo guardado, porque sigue sin personal_id.
        if (e instanceof Respuesta && e.data?.ok) {
          await fichaAlPersonal(ctx.db, Number(e.data.id)).catch((err) => console.error('Sueldos: no se pudo enlazar la ficha con el personal', err));
        }
        throw e;
      }
    },
    delete_empleado: async (ctx) => {
      const pid = await ctx.db.columna('SELECT personal_id FROM sue_empleados WHERE id = ?', intval(ctx.body().id ?? 0));
      try { await base.delete_empleado(ctx); } catch (e) {
        if (e instanceof Respuesta && e.data?.ok && pid !== null) await ctx.db.ejecutar('UPDATE personal SET activo = false WHERE id = ? AND usuario_id IS NULL', pid);
        throw e;
      }
    },
  };
}
