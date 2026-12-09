// api_registros.php: locales, francos, reemplazos y vacaciones. Datos de _seed.php (un negocio, empleados 1..20):
//   corridos (1 turno): 1 2 4 5 7 8 10 11 13 14 16 17 19 20 · cortados (2 turnos): 3 6 9 12 15 18.
//   mensual 1 2 8 9 10 16 17 18 · semanal 3 11 19 · porhora 4 12 20 · refuerzo 5 13 · libre 6 14 · servicio 7 (de
//   baja el 15/10) y 15. Cupo (francos): 1 0 · 2 4 · 4 4 · 8 4 · 9 0 · 10 8 · 11 8 · 12 8 · 17 4. Trabajan 5 días:
//   2 8 9 12 16 17 18 19 20. Feriados a franco: 1 → 09/07 (ya usado el 04/12), 9 → 23/11 (2 turnos, 1 usado el
//   04/12), 17 → 25/12. Vacaciones: 1 (emp 2), 3, 5, 6, 8 en octubre (cerrado) con reemplazo 1; 2 (emp 3), 4 (emp 9),
//   7 (emp 15) del 02/03 al 08/03. A todos les corresponden 14 días en 2026. 01/11, 06/12 y 13/12: domingos.
// Usuarios de _seed.php: 1 Encargada (registros 2), 2 Contador (sin registros), 4 Mirada (registros 1).
import type { Paso } from '../correr';
import { permisosLimpios, type Usuario } from '../../../src/sueldos/servidor/base';

const usuario = (id: number, nombre: string, montos: boolean, p: Record<string, number>): Usuario =>
  ({ id, nombre, dueno: false, montos, permisos: permisosLimpios(p, montos) });
const ENCARGADA = usuario(1, 'Encargada', false, { planilla: 2, registros: 2, feriados: 2, refuerzos: 2, empleados: 1 });
const CONTADOR = usuario(2, 'Contador', true, { empleados: 1, liquidacion: 1, semanal: 1, adelantos: 1, pagoslibres: 1, blanco: 1, recibos: 1, resumen: 1, feriados: 1, aguinaldo: 1, registro: 1 });
const MIRADA = usuario(4, 'Mirada', false, { planilla: 1, registros: 1 });

const R = { archivo: 'api_registros' as const };
const p = (nombre: string, accion: string, body: unknown, extra: Partial<Paso> = {}): Paso => ({ ...R, nombre, accion, body, ...extra });
const ver = (nombre: string, accion: string, get: Record<string, string> = {}, extra: Partial<Paso> = {}): Paso => ({ ...R, nombre, accion, get, ...extra });

export const pasos: Paso[] = [
  /* ---- lecturas ---- */
  ver('datos nov', 'datos', { desde: '2026-11-01', hasta: '2026-11-30' }),
  // MySQL no garantiza el orden de los reemplazos del MISMO día (ORDER BY fecha con empates: el filesort no es estable)
  // y en octubre hay 5 por día: ese orden no se puede copiar. El contenido queda controlado al comparar las tablas.
  ver('datos oct (cerrado)', 'datos', { desde: '2026-10-01', hasta: '2026-10-31' }, { ignorar: ['reemplazos'] }),
  ver('datos semana', 'datos', { desde: '2026-11-30', hasta: '2026-12-06' }),
  ver('datos marzo', 'datos', { desde: '2026-03-01', hasta: '2026-03-31' }),
  ver('datos hasta antes', 'datos', { desde: '2026-11-10', hasta: '2026-11-01' }),
  ver('datos fecha rara', 'datos', { desde: '2026-02-30', hasta: '2026-03-10' }),
  ver('datos sin fechas', 'datos'),
  ver('datos rango largo', 'datos', { desde: '2026-09-01', hasta: '2026-11-30' }),
  ver('vacaciones', 'vacaciones'),
  ver('extras nov (mes entero, casilla)', 'extras', { desde: '2026-11-01', hasta: '2026-11-30' }),
  ver('extras parte de nov', 'extras', { desde: '2026-11-02', hasta: '2026-11-25' }),
  ver('extras oct', 'extras', { desde: '2026-10-01', hasta: '2026-10-31' }, { ignorar: ['ausente'] }),   // ídem: empates del mismo día
  ver('extras jul (feriado a franco)', 'extras', { desde: '2026-07-01', hasta: '2026-07-31' }),
  ver('extras inválido', 'extras', { desde: 'x', hasta: '2026-11-30' }),
  ver('extras largo', 'extras', { desde: '2026-01-01', hasta: '2026-11-30' }),
  ver('acción desconocida', 'nada'),

  /* ---- permisos: el que no es dueño ---- */
  ver('encargada datos', 'datos', { desde: '2026-11-01', hasta: '2026-11-30' }, { yo: ENCARGADA }),
  ver('mirada datos (solo ver)', 'datos', { desde: '2026-12-01', hasta: '2026-12-31' }, { yo: MIRADA }),
  ver('mirada vacaciones', 'vacaciones', {}, { yo: MIRADA }),
  ver('mirada extras', 'extras', { desde: '2026-11-01', hasta: '2026-11-30' }, { yo: MIRADA }),
  p('mirada franco (no puede)', 'franco', { empId: 10, fecha: '2026-12-09', franja: 0, on: true }, { yo: MIRADA }),
  p('mirada vac_guardar (no puede)', 'vac_guardar', { empId: 8, desde: '2026-12-14', hasta: '2026-12-18' }, { yo: MIRADA }),
  p('mirada acción desconocida', 'nada', {}, { yo: MIRADA }),
  ver('contador sin registros', 'datos', { desde: '2026-11-01', hasta: '2026-11-30' }, { yo: CONTADOR }),
  p('contador franco', 'franco', { empId: 10, fecha: '2026-12-09', franja: 0, on: true }, { yo: CONTADOR }),
  p('encargada local (solo dueño)', 'local_guardar', { nombre: 'Norte' }, { yo: ENCARGADA }),

  /* ---- locales ---- */
  p('local sin nombre', 'local_guardar', { nombre: '   ' }),
  p('local repetido', 'local_guardar', { nombre: 'centro' }),
  p('local repetido con tilde', 'local_guardar', { nombre: 'SHÓPPING' }),
  p('local nuevo', 'local_guardar', { nombre: '  Norte  ' }),
  p('local renombrar y apagar', 'local_guardar', { id: 3, nombre: 'Norte 2', activo: false }),
  p('local mismo nombre en mayúsculas', 'local_guardar', { id: 1, nombre: 'CENTRO', activo: 1 }),
  p('local inexistente', 'local_guardar', { id: 99, nombre: 'X' }),
  p('local nombre lista', 'local_guardar', { nombre: ['a'] }),
  p('asignar fecha inválida', 'local_asignar', { empId: 1, localId: 2, desde: '2026-13-01' }),
  p('asignar empleado inexistente', 'local_asignar', { empId: 99, localId: 2, desde: '2026-12-01' }),
  p('asignar local inexistente', 'local_asignar', { empId: 1, localId: 99, desde: '2026-12-01' }),
  p('asignar', 'local_asignar', { empId: 1, localId: 2, desde: '2026-12-01' }),
  p('asignar sin local', 'local_asignar', { empId: 1, localId: 0, desde: '2026-12-15' }),
  p('asignar pisa', 'local_asignar', { empId: 1, localId: 3, desde: '2026-12-01' }),
  p('encargada asigna', 'local_asignar', { empId: 4, localId: 1, desde: '2026-12-01' }, { yo: ENCARGADA }),
  p('quitar cambio inválido', 'local_quitar_cambio', { empId: 1, desde: '' }),
  p('quitar cambio', 'local_quitar_cambio', { empId: 1, desde: '2026-12-15' }),

  /* ---- franco de a uno ---- */
  p('franco franja 3', 'franco', { empId: 10, fecha: '2026-12-09', franja: 3, on: true }),
  p('franco empleado inexistente', 'franco', { empId: 99, fecha: '2026-12-09', franja: 0, on: true }),
  p('franco mes cerrado', 'franco', { empId: 10, fecha: '2026-10-20', franja: 0, on: true }),
  p('franco franja 2 sin cortado', 'franco', { empId: 1, fecha: '2026-12-09', franja: 2, on: true }),
  p('franco de baja', 'franco', { empId: 7, fecha: '2026-11-16', franja: 0, on: true }),
  p('franco refuerzo', 'franco', { empId: 5, fecha: '2026-12-09', franja: 0, on: true }),
  p('franco domingo', 'franco', { empId: 10, fecha: '2026-12-06', franja: 0, on: true }),
  p('franco ok', 'franco', { empId: 10, fecha: '2026-12-09', franja: 0, on: true }),
  p('franco ya estaba', 'franco', { empId: 10, fecha: '2026-12-09', franja: 1, on: 1 }),
  p('franco 2 ok', 'franco', { empId: 2, fecha: '2026-12-09', franja: 1, on: true }),
  p('franco 2 sin cupo', 'franco', { empId: 2, fecha: '2026-12-10', franja: 0, on: true }),
  // Feriado del 08/12 trabajado «franco y pago» (api.php): le da 2 francos que no gastan el cupo
  { nombre: 'feriado 08/12 franco y pago (api)', accion: 'feriado_marcar', body: { feriadoId: 5, empId: 2, trabajo: true, modo: 'ambos', horas: 8, francos: 2, unidad: 'turno', horasPago: 4 } },
  p('franco 2 por feriado «ambos»', 'franco', { empId: 2, fecha: '2026-12-10', franja: 0, on: true }),
  p('franco 2 ya sin nada', 'franco', { empId: 2, fecha: '2026-12-11', franja: 0, on: true }),
  p('franco 1 sin cupo ni feriado', 'franco', { empId: 1, fecha: '2026-12-09', franja: 0, on: true }),
  p('franco 9 por feriado', 'franco', { empId: 9, fecha: '2026-12-09', franja: 2, on: true }),
  p('franco 9 ya sin feriado', 'franco', { empId: 9, fecha: '2026-12-10', franja: 1, on: true }),
  p('franco 12 día entero cortado', 'franco', { empId: 12, fecha: '2026-12-09', franja: 0, on: true }),
  p('franco 8', 'franco', { empId: 8, fecha: '2026-12-16', franja: 0, on: true }),
  p('franco 4', 'franco', { empId: 4, fecha: '2026-12-10', franja: 0, on: true }),
  p('encargada franco', 'franco', { empId: 16, fecha: '2026-12-10', franja: 0, on: true }, { yo: ENCARGADA }),
  p('franco fecha imposible', 'franco', { empId: 10, fecha: '2026-02-30', franja: 0, on: true }),

  /* ---- reemplazos ---- */
  p('reemplazo franja 5', 'reemplazo', { empId: 12, fecha: '2026-12-09', franja: 5, reemplazoId: 4 }),
  p('reemplazo empleado inexistente', 'reemplazo', { empId: 99, fecha: '2026-12-09', franja: 0, reemplazoId: 4 }),
  p('reemplazo mes cerrado', 'reemplazo', { empId: 2, fecha: '2026-10-06', franja: 0, reemplazoId: 4 }),
  p('reemplazo horas de más', 'reemplazo', { empId: 12, fecha: '2026-12-09', franja: 1, reemplazoId: 4, horas: 30 }),
  p('reemplazo no falta', 'reemplazo', { empId: 8, fecha: '2026-12-09', franja: 0, reemplazoId: 4 }),
  p('reemplazo mismo', 'reemplazo', { empId: 12, fecha: '2026-12-09', franja: 1, reemplazoId: 12 }),
  p('reemplazo libre', 'reemplazo', { empId: 12, fecha: '2026-12-09', franja: 1, reemplazoId: 6 }),
  p('reemplazo reemplazante inexistente', 'reemplazo', { empId: 12, fecha: '2026-12-09', franja: 1, reemplazoId: 99 }),
  p('reemplazo reemplazante de franco', 'reemplazo', { empId: 12, fecha: '2026-12-09', franja: 1, reemplazoId: 10 }),
  p('reemplazo mañana', 'reemplazo', { empId: 12, fecha: '2026-12-09', franja: 1, reemplazoId: 4, horas: '4,5', extra: true, nota: '  cubre  ' }),
  p('reemplazo tarde', 'reemplazo', { empId: 12, fecha: '2026-12-09', franja: 2, reemplazoId: 4, horas: 4 }),
  p('reemplazo día entero', 'reemplazo', { empId: 12, fecha: '2026-12-09', franja: 0, reemplazoId: 11, horas: 8, extra: 0 }),
  p('reemplazo turno sin franco', 'reemplazo', { empId: 9, fecha: '2026-12-04', franja: 2, reemplazoId: 10 }),
  p('reemplazo medio día', 'reemplazo', { empId: 9, fecha: '2026-12-04', franja: 0, reemplazoId: 10, horas: 4 }),
  p('reemplazo ya cubre', 'reemplazo', { empId: 9, fecha: '2026-12-09', franja: 2, reemplazoId: 11 }),
  p('reemplazo de corrido franja 1', 'reemplazo', { empId: 2, fecha: '2026-12-09', franja: 1, reemplazoId: 4, horas: 8 }),
  p('reemplazo sacar', 'reemplazo', { empId: 2, fecha: '2026-12-09', franja: 0, reemplazoId: 0 }),
  p('encargada reemplazo', 'reemplazo', { empId: 16, fecha: '2026-12-10', franja: 0, reemplazoId: 19, horas: 8 }, { yo: ENCARGADA }),
  p('franco del que cubre', 'franco', { empId: 11, fecha: '2026-12-09', franja: 0, on: true }),

  /* ---- vacaciones ---- */
  p('vac fecha inválida', 'vac_guardar', { empId: 8, desde: '2026-12-32', hasta: '2026-12-18' }),
  p('vac reemplazante inexistente', 'vac_guardar', { empId: 8, desde: '2026-12-14', hasta: '2026-12-18', reemplazoId: 99 }),
  p('vac reemplazante él mismo', 'vac_guardar', { empId: 8, desde: '2026-12-14', hasta: '2026-12-18', reemplazoId: 8 }),
  p('vac reemplazante libre', 'vac_guardar', { empId: 8, desde: '2026-12-14', hasta: '2026-12-18', reemplazoId: 6 }),
  p('vac empleado inexistente', 'vac_guardar', { empId: 99, desde: '2026-12-14', hasta: '2026-12-18' }),
  p('vac refuerzo', 'vac_guardar', { empId: 5, desde: '2026-12-14', hasta: '2026-12-18' }),
  p('vac hasta inválido', 'vac_guardar', { empId: 8, desde: '2026-12-14', hasta: '2026-12-32' }),
  p('vac hasta antes', 'vac_guardar', { empId: 8, desde: '2026-12-14', hasta: '2026-12-10' }),
  p('vac demasiados días', 'vac_guardar', { empId: 8, desde: '2026-12-01', hasta: '2027-02-05' }),
  p('vac período inválido', 'vac_guardar', { empId: 8, desde: '2026-12-14', hasta: '2026-12-18', periodo: 2020 }),
  p('vac mes cerrado', 'vac_guardar', { empId: 8, desde: '2026-10-20', hasta: '2026-11-02' }),
  p('vac se pisa', 'vac_guardar', { empId: 3, desde: '2026-03-08', hasta: '2026-03-10' }),
  p('vac cubre en esos días', 'vac_guardar', { empId: 11, desde: '2026-12-08', hasta: '2026-12-10' }),
  p('vac feriado trabajado', 'vac_guardar', { empId: 9, desde: '2026-11-20', hasta: '2026-11-25' }),
  p('vac sin corresponden', 'vac_guardar', { empId: 8, desde: '2026-12-14', hasta: '2026-12-18', periodo: '2027' }),
  p('vac excede', 'vac_guardar', { empId: 1, desde: '2026-12-14', hasta: '2026-12-31' }),
  p('vac ok con reemplazo', 'vac_guardar', { empId: 8, desde: '2026-12-14', hasta: '2026-12-18', reemplazoId: 10, nota: '  viaje ' }),
  p('vac en dos partes', 'vac_guardar', { empId: 11, desde: '2026-12-21', hasta: '2026-12-23', desde2: '2027-01-04', hasta2: '2027-01-05', reemplazoId: 4 }),
  p('vac parte 2 inválida', 'vac_guardar', { empId: 10, desde: '2026-12-21', hasta: '2026-12-22', desde2: 'x', hasta2: '2026-12-23' }),
  p('vac parte 2 se pisa', 'vac_guardar', { empId: 10, desde: '2026-12-21', hasta: '2026-12-22', desde2: '2026-12-22', hasta2: '2026-12-23' }),
  p('vac sin reemplazo', 'vac_guardar', { empId: 12, desde: '2026-12-28', hasta: '2026-12-31', periodo: '' }),
  p('vac cruza febrero', 'vac_guardar', { empId: 17, desde: '2026-02-23', hasta: '2026-03-03', periodo: 2026, reemplazoId: 16 }),
  p('encargada vac', 'vac_guardar', { empId: 16, desde: '2026-12-21', hasta: '2026-12-24', reemplazoId: 19 }, { yo: ENCARGADA }),
  p('franco de vacaciones', 'franco', { empId: 8, fecha: '2026-12-15', franja: 0, on: true }),
  p('franco cubre ese día', 'franco', { empId: 10, fecha: '2026-12-15', franja: 0, on: true }),
  p('reemplazo de vacaciones a mano', 'reemplazo', { empId: 8, fecha: '2026-12-15', franja: 2, reemplazoId: 4, horas: 6, nota: 'a mano' }),
  p('franco 4 el 17', 'franco', { empId: 4, fecha: '2026-12-17', franja: 0, on: true }),
  p('reemplazo reemplazante de vacaciones', 'reemplazo', { empId: 4, fecha: '2026-12-17', franja: 0, reemplazoId: 8 }),
  p('restaurar inválido', 'reemplazo_restaurar', { empId: 8, fecha: '15/12/2026' }),
  p('restaurar mes cerrado', 'reemplazo_restaurar', { empId: 2, fecha: '2026-10-06' }),
  p('restaurar no falta', 'reemplazo_restaurar', { empId: 8, fecha: '2026-12-09' }),
  p('restaurar', 'reemplazo_restaurar', { empId: 8, fecha: '2026-12-15' }),
  p('vac reemplazo inexistente', 'vac_reemplazo', { vacId: 99, reemplazoId: 4 }),
  p('vac reemplazo mes cerrado', 'vac_reemplazo', { vacId: 1, reemplazoId: 4 }),
  p('vac reemplazo reemplazante inexistente', 'vac_reemplazo', { vacId: 9, reemplazoId: 99 }),
  p('vac reemplazo él mismo', 'vac_reemplazo', { vacId: 9, reemplazoId: 8 }),
  p('vac reemplazo libre', 'vac_reemplazo', { vacId: 9, reemplazoId: 14 }),
  p('vac reemplazo con un franco (queda sin cubrir)', 'vac_reemplazo', { vacId: 9, reemplazoId: 4 }),
  p('vac reemplazo cambia', 'vac_reemplazo', { vacId: 9, reemplazoId: 12 }),
  p('vac reemplazo sin', 'vac_reemplazo', { vacId: 10, reemplazoId: 0 }),

  /* ---- francos del mes ---- */
  p('mes inválido', 'francos_mes', { empId: 4, mes: '2026-13', francos: [] }),
  p('mes empleado inexistente', 'francos_mes', { empId: 99, mes: '2026-11', francos: [] }),
  p('mes refuerzo', 'francos_mes', { empId: 5, mes: '2026-11', francos: [] }),
  p('mes cerrado', 'francos_mes', { empId: 4, mes: '2026-10', francos: [] }),
  p('mes clave rara', 'francos_mes', { empId: 4, mes: '2026-11', francos: ['2026-11-09|3'] }),
  p('mes otra fecha', 'francos_mes', { empId: 4, mes: '2026-11', francos: ['2026-12-09|1'] }),
  p('mes no es texto', 'francos_mes', { empId: 4, mes: '2026-11', francos: [20261109] }),
  p('mes franja 2 sin cortado', 'francos_mes', { empId: 4, mes: '2026-11', francos: ['2026-11-09|2'] }),
  p('mes sin cambios', 'francos_mes', { empId: 4, mes: '2026-11', francos: ['2026-11-16|1', '2026-11-09|1'] }),
  p('mes domingo', 'francos_mes', { empId: 4, mes: '2026-11', francos: ['2026-11-09|1', '2026-11-29|1'] }),
  p('mes no trabaja', 'francos_mes', { empId: 8, mes: '2026-11', francos: ['2026-11-28|1'] }),
  p('mes antes de entrar', 'francos_mes', { empId: 2, mes: '2026-09', francos: ['2026-09-10|1'] }),
  p('mes de vacaciones', 'francos_mes', { empId: 8, mes: '2026-12', francos: ['2026-12-16|1', '2026-12-14|1'] }),
  p('mes cubre ese día', 'francos_mes', { empId: 12, mes: '2026-12', francos: ['2026-12-15|1', '2026-12-09|1'] }),
  p('mes sin cupo', 'francos_mes', { empId: 4, mes: '2026-11', francos: ['2026-11-09|1', '2026-11-16|1', '2026-11-10|1'] }),
  p('mes ya pasado (no empeora)', 'francos_mes', { empId: 1, mes: '2026-11', francos: ['2026-11-10|1', '2026-11-11|1'] }),
  p('mes con feriado', 'francos_mes', { empId: 9, mes: '2026-12', francos: ['2026-12-04|1', '2026-12-11|2'] }),
  p('mes con feriado «ambos»', 'francos_mes', { empId: 2, mes: '2026-12', francos: ['2026-12-02|1', '2026-12-10|1', '2026-12-23|1'] }),
  p('mes agrega', 'francos_mes', { empId: 10, mes: '2026-12', francos: ['2026-12-23|1', '2026-12-09|1', '2026-12-22|1'] }),
  p('mes texto suelto', 'francos_mes', { empId: 10, mes: '2026-12', francos: '2026-12-29|1' }),
  p('mes vacía', 'francos_mes', { empId: 10, mes: '2026-12', francos: [] }),
  p('mes 12 cortado', 'francos_mes', { empId: 12, mes: '2026-11', francos: ['2026-11-22|1', '2026-11-03|1', '2026-11-03|2'] }),
  p('encargada mes', 'francos_mes', { empId: 16, mes: '2026-12', francos: ['2026-12-10|1', '2026-12-30|1'] }, { yo: ENCARGADA }),

  /* ---- quitar ---- */
  p('franco quitar día', 'franco', { empId: 12, fecha: '2026-12-09', franja: 0, on: false }),
  p('franco quitar turno', 'franco', { empId: 9, fecha: '2026-12-04', franja: 1 }),
  p('vac borrar inexistente', 'vac_borrar', { id: 99 }),
  p('vac borrar mes cerrado', 'vac_borrar', { id: 1 }),
  p('mirada vac borrar (no puede)', 'vac_borrar', { id: 9 }, { yo: MIRADA }),
  p('vac borrar', 'vac_borrar', { id: 9 }),

  /* ---- cómo quedó ---- */
  ver('datos dic al final', 'datos', { desde: '2026-12-01', hasta: '2026-12-31' }),
  ver('datos feb al final', 'datos', { desde: '2026-02-01', hasta: '2026-03-31' }),
  ver('vacaciones al final', 'vacaciones'),
  ver('extras dic al final', 'extras', { desde: '2026-12-01', hasta: '2026-12-31' }),
];
