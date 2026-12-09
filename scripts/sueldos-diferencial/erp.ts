// LO PROPIO DEL ERP (src/sueldos/acceso.ts y servidor/acciones_erp.ts), que la prueba diferencial no cubre porque en
// la app es otra cosa: el acceso de los usuarios del ERP, «Dar acceso» y desactivar, la ficha y su empleado en el
// personal, y los adelantos de la caja con el nombre de la ficha. Usa una base de prueba crm_sueldos_x (reemplaza
// las tablas sue_*; crea y deja personal y usuarios de prueba con «Prueba ERP» en el nombre).
//   SUELDOS_PG=crm_sueldos_x npx ts-node -T scripts/sueldos-diferencial/erp.ts
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { Db } from '../../src/sueldos/db';
import { manejar } from '../../src/sueldos/servidor';
import { usuarioDueno, type Pedido, type Usuario } from '../../src/sueldos/servidor/base';
import { usuarioSueldos } from '../../src/sueldos/acceso';
import { copiarFilas, type Exportacion } from '../../src/sueldos/importar';

const url = new URL(/^DATABASE_URL=(.*)$/m.exec(fs.readFileSync(path.resolve(__dirname, '../../.env'), 'utf8'))![1].trim().replace(/^["']|["']$/g, ''));
url.pathname = '/' + (process.env.SUELDOS_PG || 'crm_sueldos');
if (!/^\/crm_sueldos(_[a-z0-9]+)?$/.test(url.pathname)) throw new Error('Solo contra una base crm_sueldos de prueba.');
const pool = new Pool({ connectionString: url.toString(), max: 2 });
const db = new Db(pool);

let bien = 0;
const mal: string[] = [];
const ok = (cond: boolean, que: string, ver?: unknown) => { if (cond) bien++; else mal.push(`${que}${ver === undefined ? '' : ': ' + JSON.stringify(ver)}`); };

const DUENO = usuarioDueno('Prueba ERP Dueño');
const pedir = async (accion: string, body?: unknown, yo: Usuario = DUENO, extra: Partial<Pedido> = {}) =>
  (await manejar(pool, 'api', { metodo: body === undefined ? 'GET' : 'POST', get: { accion }, cuerpo: body === undefined ? '' : JSON.stringify(body), appV: 200, yo, ...extra })).data;

(async () => {
  // Sueldos vacío
  await copiarFilas(db, { tablas: { empleados: [] } } as unknown as Exportacion);

  /* ---------------- usuarios ---------------- */
  const rol = async (clave: string) => Number(await db.columna('SELECT id FROM roles WHERE clave = ?', clave));
  const crearUsuario = async (nombre: string, rolClave: string) => {
    await db.ejecutar('DELETE FROM usuarios WHERE nombre = ?', nombre);
    return db.insertar('INSERT INTO usuarios (nombre, rol_id) VALUES (?, ?)', nombre, await rol(rolClave));
  };
  const comun = await crearUsuario('Prueba ERP Común', 'cajero');
  const admin = await crearUsuario('Prueba ERP Super', 'superadmin');
  const sesion = (id: number, nombre: string, permisos: string[]) => ({ usuarioId: id, nombre, permisos });

  let r = await pedir('usuarios');
  const fila = r.usuarios?.find((u: any) => u.id === comun);
  ok(r.erp === true, 'usuarios: erp:true', r.erp);
  ok(!!fila && fila.sinAcceso === true && fila.activo === 0, 'usuarios: el común sin acceso', fila);
  ok(!r.usuarios?.some((u: any) => u.id === admin), 'usuarios: el superadmin no está en la lista (ya es dueño)');
  ok((await usuarioSueldos(db, sesion(comun, 'Prueba ERP Común', ['ventas.pos']))) === null, 'sin fila: no entra');
  ok((await usuarioSueldos(db, sesion(admin, 'Prueba ERP Super', ['*'])))?.dueno === true, 'superadmin: dueño');

  const ENC = { planilla: 2, registros: 2, feriados: 2, refuerzos: 2, empleados: 1 };
  r = await pedir('usuario_guardar', { id: comun, montos: false, permisos: ENC, activo: 0 });
  ok(r.ok === true, 'Dar acceso', r);
  const u = await usuarioSueldos(db, sesion(comun, 'Prueba ERP Común', ['ventas.pos']));
  ok(!!u && !u.dueno && u.permisos.planilla === 2 && u.permisos.liquidacion === 0 && !u.montos, 'Dar acceso: entra con sus permisos (activo aunque venga 0)', u);
  ok((await pedir('usuario_guardar', { id: comun, montos: false, permisos: {} })).error === 'sin_secciones', 'sin secciones: no');
  ok((await pedir('usuario_guardar', { id: admin, montos: true, permisos: ENC })).error === 'usuario_erp', 'al superadmin no se le dan permisos');
  ok((await pedir('usuario_guardar', { id: 999999, permisos: ENC })).error === 'usuario_erp', 'usuario que no existe');
  ok((await pedir('usuario_borrar', { id: comun })).error === 'en_el_erp', 'borrar: se hace en el ERP');
  ok((await pedir('usuarios', undefined, u!)).error === 'sin_permiso', 'usuarios: solo el dueño');
  ok((await pedir('list', undefined, u!)).yo?.permisos?.planilla === 2, 'list con el usuario del ERP');
  r = await pedir('usuario_guardar', { id: comun, montos: false, permisos: ENC, activo: 0 });
  ok((await usuarioSueldos(db, sesion(comun, 'Prueba ERP Común', ['ventas.pos']))) === null, 'desactivado: no entra');
  ok((await pedir('usuarios')).usuarios.find((x: any) => x.id === comun)?.sinAcceso === false, 'desactivado: no figura como sin acceso');
  const reg = await db.fila("SELECT accion, detalle FROM sue_registro WHERE accion = 'usuario_guardar' ORDER BY id DESC LIMIT 1");
  ok(!!reg && String(reg.detalle).includes('Prueba ERP Común'), 'queda en el registro de cambios', reg);

  /* ---------------- ficha ↔ personal ---------------- */
  await db.ejecutar("DELETE FROM personal WHERE nombre LIKE 'Prueba ERP%' AND usuario_id IS NULL");
  const ficha = (b: Record<string, unknown>) => pedir('save_empleado', { tipo: 'mensual', monto: 100000, horasPactadas: 200, ingreso: '2026-01-05', activo: 1, ...b });
  r = await ficha({ nombre: 'Prueba ERP Zeta' });
  const zeta = Number(r.id);
  let e = await db.fila('SELECT e.personal_id, p.nombre, p.activo FROM sue_empleados e JOIN personal p ON p.id = e.personal_id WHERE e.id = ?', zeta);
  ok(!!e && e.nombre === 'Prueba ERP Zeta' && Number(e.activo) === 1, 'ficha nueva: se crea su empleado', e);
  const pidZeta = Number(e?.personal_id);
  await ficha({ id: zeta, nombre: 'Prueba ERP Zeta Ruiz', activo: 0 });
  e = await db.fila('SELECT nombre, activo FROM personal WHERE id = ?', pidZeta);
  ok(!!e && e.nombre === 'Prueba ERP Zeta Ruiz' && Number(e.activo) === 0, 'renombrada y de baja: el empleado la sigue', e);

  const libre = await db.insertar("INSERT INTO personal (nombre) VALUES ('Prueba ERP Ana')");
  r = await ficha({ nombre: 'prueba erp ana' });
  ok(Number(await db.columna('SELECT personal_id FROM sue_empleados WHERE id = ?', r.id)) === libre, 'mismo nombre sin ficha: se enlaza a ese');
  const ana = Number(r.id);
  r = await ficha({ nombre: 'Prueba ERP Ana' });
  const otra = Number(await db.columna('SELECT personal_id FROM sue_empleados WHERE id = ?', r.id));
  ok(otra !== libre && otra > 0, 'el del mismo nombre ya tiene ficha: se crea otro');

  // con usuario del ERP: no se toca
  await db.ejecutar('UPDATE personal SET usuario_id = ? WHERE id = ?', comun, libre);
  await ficha({ id: ana, nombre: 'Prueba ERP Ana Cambiada', activo: 0 });
  e = await db.fila('SELECT nombre, activo FROM personal WHERE id = ?', libre);
  ok(!!e && e.nombre === 'Prueba ERP Ana' && Number(e.activo) === 1, 'empleado que es usuario del ERP: no se toca', e);
  await db.ejecutar('UPDATE personal SET usuario_id = NULL WHERE id = ?', libre);

  ok((await pedir('delete_empleado', { id: zeta })).ok === true, 'borrar ficha');
  ok(Number(await db.columna('SELECT activo FROM personal WHERE id = ?', pidZeta)) === 0, 'ficha borrada: su empleado queda inactivo');
  r = await pedir('save_empleado', { nombre: '' });
  ok(!!r.error && Number(await db.columna("SELECT count(*) FROM personal WHERE nombre = ''")) === 0, 'ficha que no se guarda: no crea nada', r);

  /* ---------------- adelantos de la caja ---------------- */
  const caja = async () => ({ adelantos: [
    { id: 'cf-1', dia: '2026-12-02', importe: '15000', empleado: { id: otra, nombre: 'Nombre de la caja' }, cargadoPor: 'Cajera', lugar: 'Caja' },
    { id: 'cf-2', dia: '2026-12-03', importe: 2000, empleado: { id: 999999, nombre: ' Sin Ficha ' } },
    { id: 'cf-3', dia: '2026-12-03', importe: '', empleado: null },
    { id: 'cf-4', dia: '2026-02-30', importe: 1 },
    { id: 'cf-5', dia: '2026-12-04', importe: 3, detalle: 'Por detalle', anulado: true, anuladoMotivo: 'mal' },
  ] });
  r = await pedir('erp_adelantos', { desde: '2026-12-01', hasta: '2026-12-31' }, DUENO, { adelantosCaja: caja });
  const n = (id: string) => r.adelantos?.find((a: any) => a.extId === id);
  ok(r.ok === true && r.adelantos.length === 3, 'erp_adelantos: los válidos', r);
  ok(n('cf-1')?.nombre === 'Prueba ERP Ana' && n('cf-1')?.importe === 15000 && n('cf-1')?.importadoId === null, 'con ficha: el nombre de la ficha', n('cf-1'));
  ok(n('cf-2')?.nombre === 'Sin Ficha', 'sin ficha: el nombre de la caja', n('cf-2'));
  ok(n('cf-5')?.nombre === 'Por detalle' && n('cf-5')?.anulado === true, 'sin empleado: el detalle; anulado', n('cf-5'));
  ok((await pedir('erp_adelantos', { desde: '2026-12-31', hasta: '2026-12-01' }, DUENO, { adelantosCaja: caja })).error === 'fecha_invalida', 'fechas al revés');
  const sinAdel = { ...DUENO, dueno: false, id: comun, permisos: { ...DUENO.permisos, adelantos: 1 } };
  ok((await pedir('erp_adelantos', { desde: '2026-12-01', hasta: '2026-12-31' }, sinAdel, { adelantosCaja: caja })).error === 'sin_permiso', 'adelantos solo ver: no trae de la caja');

  // limpieza de lo de prueba
  await copiarFilas(db, { tablas: { empleados: [] } } as unknown as Exportacion);
  await db.ejecutar("DELETE FROM personal WHERE nombre LIKE 'Prueba ERP%'");
  await db.ejecutar("DELETE FROM usuarios WHERE nombre LIKE 'Prueba ERP%'");

  console.log(`Sueldos, lo propio del ERP: ${bien} bien / ${mal.length} mal`);
  for (const m of mal) console.log('  ✗ ' + m);
  await pool.end();
  process.exit(mal.length ? 1 : 0);
})().catch(async (e) => { console.error(String(e?.stack || e).replace(/postgres(ql)?:\/\/[^@\s]+@/g, 'postgres://***@')); process.exit(1); });
