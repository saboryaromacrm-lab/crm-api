// api_asistencia.php: la planilla (lista, marcar, pagos a libres y turnos de refuerzo). Empleados de _seed.php: ver
// 20-registros.ts. En la planilla (en_asistencia): 1 3 5 7(de baja: no) 9 11 13 15 17 19. Vacaciones abiertas: 3, 9 y
// 15 del 02/03 al 08/03. Octubre, cerrado. Libres: 6 y 14; refuerzos: 5 y 13 (turnos el 05, 12 y 19/11 de 19 a 23:30).
// Usuarios de _seed.php: 1 Encargada (planilla 2, refuerzos 2, sin pagoslibres), 2 Contador (sin planilla),
// 3 Pagos (planilla 1, pagoslibres 2), 4 Mirada (planilla 1).
import type { Paso } from '../correr';
import { permisosLimpios, type Usuario } from '../../../src/sueldos/servidor/base';

const usuario = (id: number, nombre: string, montos: boolean, p: Record<string, number>): Usuario =>
  ({ id, nombre, dueno: false, montos, permisos: permisosLimpios(p, montos) });
const ENCARGADA = usuario(1, 'Encargada', false, { planilla: 2, registros: 2, feriados: 2, refuerzos: 2, empleados: 1 });
const CONTADOR = usuario(2, 'Contador', true, { empleados: 1, liquidacion: 1, semanal: 1, adelantos: 1, pagoslibres: 1, blanco: 1, recibos: 1, resumen: 1, feriados: 1, aguinaldo: 1, registro: 1 });
const PAGOS = usuario(3, 'Pagos', false, { planilla: 1, pagoslibres: 2 });
const MIRADA = usuario(4, 'Mirada', false, { planilla: 1, registros: 1 });

const A = { archivo: 'api_asistencia' as const };
const p = (nombre: string, accion: string, body: unknown, extra: Partial<Paso> = {}): Paso => ({ ...A, nombre, accion, body, ...extra });
const ver = (nombre: string, accion: string, get: Record<string, string> = {}, extra: Partial<Paso> = {}): Paso => ({ ...A, nombre, accion, get, ...extra });
const SERVER = { ignorar: ['detalle'] };   // un 500: el ERP no muestra el texto técnico (el de MySQL no es el de Postgres)

export const pasos: Paso[] = [
  ver('list (mes de hoy)', 'list'),
  ver('list nov', 'list', { anio: '2026', mes: '10' }),
  ver('list semana', 'list', { anio: '2026', mes: '10', desde: '2026-11-30', hasta: '2026-12-06' }),
  ver('list oct', 'list', { anio: '2026', mes: '9' }),
  ver('list marzo (vacaciones)', 'list', { anio: '2026', mes: '2' }),
  ver('list rango con fecha imposible', 'list', { desde: '2026-02-30', hasta: '2026-03-05' }),
  ver('list mes 13', 'list', { anio: '2026', mes: '12' }),
  ver('list hasta 31/11', 'list', { desde: '2026-11-28', hasta: '2026-11-31' }),
  ver('list desde sin hasta (mes)', 'list', { anio: '2026', mes: '11', desde: '2026-12-07' }),
  ver('libres', 'libres'),
  ver('refuerzos', 'refuerzos'),
  ver('acción desconocida', 'nada'),

  /* ---- permisos: el que no es dueño ---- */
  ver('encargada list', 'list', { anio: '2026', mes: '10' }, { yo: ENCARGADA }),
  ver('encargada libres (sin pagoslibres)', 'libres', {}, { yo: ENCARGADA }),
  ver('encargada refuerzos', 'refuerzos', {}, { yo: ENCARGADA }),
  ver('pagos list', 'list', { anio: '2026', mes: '10' }, { yo: PAGOS }),
  ver('pagos libres', 'libres', {}, { yo: PAGOS }),
  ver('pagos refuerzos (no)', 'refuerzos', {}, { yo: PAGOS }),
  p('pagos marcar (solo ver)', 'marcar', { empId: 1, fecha: '2026-12-02', franja: 1, estado: 1 }, { yo: PAGOS }),
  p('pagos turno (no)', 'save_turno_refuerzo', { empId: 5, fecha: '2026-12-03', desde: '19:00', hasta: '23:00' }, { yo: PAGOS }),
  ver('mirada list', 'list', { anio: '2026', mes: '11' }, { yo: MIRADA }),
  p('mirada marcar (no)', 'marcar', { empId: 1, fecha: '2026-12-02', franja: 1, estado: 1 }, { yo: MIRADA }),
  p('mirada pago (no)', 'save_pago_libre', { empId: 6, fecha: '2026-12-02', monto: 1000 }, { yo: MIRADA }),
  ver('mirada acción desconocida', 'nada', {}, { yo: MIRADA }),
  ver('contador sin planilla', 'list', {}, { yo: CONTADOR }),
  p('contador pago (sin planilla)', 'save_pago_libre', { empId: 6, fecha: '2026-12-02', monto: 1000 }, { yo: CONTADOR }),

  /* ---- marcar ---- */
  p('marcar mes cerrado', 'marcar', { empId: 1, fecha: '2026-10-05', franja: 1, estado: 1 }),
  p('marcar empleado 0', 'marcar', { empId: 0, fecha: '2026-12-02', franja: 1, estado: 1 }),
  p('marcar empleado inexistente', 'marcar', { empId: 99, fecha: '2026-12-02', franja: 1, estado: 1 }),
  p('marcar fecha rara', 'marcar', { empId: 1, fecha: '2026-1-5', franja: 1, estado: 1 }),
  p('marcar 30 de febrero', 'marcar', { empId: 1, fecha: '2026-02-30', franja: 1, estado: 1 }),
  p('marcar de vacaciones', 'marcar', { empId: 9, fecha: '2026-03-03', franja: 1, estado: 1 }),
  p('marcar presente', 'marcar', { empId: 1, fecha: '2026-12-02', franja: 1, estado: 1 }),
  p('marcar ausente', 'marcar', { empId: 1, fecha: '2026-12-03', estado: 0, desde: '10:00', hasta: '12:00' }),
  p('marcar horario', 'marcar', { empId: 3, fecha: '2026-12-02', franja: 2, estado: 1, desde: '17:30', hasta: '21:00' }),
  p('marcar hora inválida', 'marcar', { empId: 3, fecha: '2026-12-02', franja: 2, estado: 1, desde: '25:00', hasta: '21:00' }),
  p('marcar rango incompleto', 'marcar', { empId: 3, fecha: '2026-12-02', franja: 2, estado: 1, desde: '17:00' }),
  p('marcar rango vacío', 'marcar', { empId: 3, fecha: '2026-12-02', franja: 2, estado: 1, desde: '17:00', hasta: '17:00' }),
  p('marcar ajuste inválido', 'marcar', { empId: 3, fecha: '2026-12-02', franja: 1, estado: 1, ajuste: 'abc' }),
  p('marcar ajuste fuera de rango', 'marcar', { empId: 3, fecha: '2026-12-02', franja: 1, estado: 1, ajuste: 30 }),
  p('marcar ajuste con coma', 'marcar', { empId: 3, fecha: '2026-12-02', franja: 1, estado: 0, ajuste: '-1,5' }),
  p('marcar franco', 'marcar', { empId: 10, fecha: '2026-12-09', franja: 1, estado: 1, franco: true }),
  p('marcar franco otra vez', 'marcar', { empId: 10, fecha: '2026-12-09', franja: 1, franco: 1 }),
  p('marcar franco 2', 'marcar', { empId: 2, fecha: '2026-12-09', franco: true }),
  p('marcar franco 2 sin cupo', 'marcar', { empId: 2, fecha: '2026-12-10', franco: true }),
  p('marcar franco por feriado', 'marcar', { empId: 9, fecha: '2026-12-09', franja: 2, franco: true }),
  p('marcar franco sin feriado', 'marcar', { empId: 9, fecha: '2026-12-10', franja: 1, franco: true }),
  p('marcar franco domingo', 'marcar', { empId: 10, fecha: '2026-12-06', franja: 1, franco: true }),
  p('marcar franco refuerzo', 'marcar', { empId: 5, fecha: '2026-12-09', franja: 1, franco: true }),
  p('encargada marca', 'marcar', { empId: 11, fecha: '2026-12-07', franja: 1, estado: 0 }, { yo: ENCARGADA }),
  { archivo: 'api_registros', nombre: 'reemplazo (alta)', accion: 'reemplazo', body: { empId: 10, fecha: '2026-12-09', franja: 0, reemplazoId: 4, horas: 8 } },
  ver('list semana con reemplazo', 'list', { desde: '2026-12-07', hasta: '2026-12-13' }),
  p('marcar saca franco', 'marcar', { empId: 10, fecha: '2026-12-09', franja: 1, estado: 1 }),
  // Una fecha imposible que el control de la planilla deja pasar, con vacaciones que la rodean
  { archivo: 'api_registros', nombre: 'vacaciones a fin de febrero', accion: 'vac_guardar', body: { empId: 17, desde: '2026-02-23', hasta: '2026-03-03', periodo: 2026 } },
  p('marcar 30 de febrero de vacaciones', 'marcar', { empId: 17, fecha: '2026-02-30', franja: 1, estado: 1 }),
  p('marcar franco 31 de febrero', 'marcar', { empId: 1, fecha: '2026-02-31', franja: 1, franco: 1 }),

  /* ---- pagos a libres ---- */
  p('pago fecha inválida', 'save_pago_libre', { empId: 6, fecha: '2026-12-32', monto: 1000 }),
  p('pago monto 0', 'save_pago_libre', { empId: 6, fecha: '2026-12-02', monto: 0 }),
  p('pago monto enorme', 'save_pago_libre', { empId: 6, fecha: '2026-12-02', monto: 2e9 }),
  p('pago mes cerrado', 'save_pago_libre', { empId: 6, fecha: '2026-10-02', monto: 1000 }),
  p('pago a no libre', 'save_pago_libre', { empId: 1, fecha: '2026-12-02', monto: 1000 }),
  p('pago sin nombre', 'save_pago_libre', { empId: 0, nombre: '  ', fecha: '2026-12-02', monto: 1000 }),
  p('pago a libre', 'save_pago_libre', { empId: 6, nombre: 'se borra', fecha: '2026-12-02', monto: '1500.5', nota: ' nota ', idem: 'clave-libre-1' }),
  p('pago reintento', 'save_pago_libre', { empId: 6, fecha: '2026-12-02', monto: 1500.5, idem: 'clave-libre-1' }),
  p('pago suelto', 'save_pago_libre', { nombre: ' Plomero ', fecha: '2026-12-03', monto: 20000, idem: 'x' }),
  p('pago nombre lista', 'save_pago_libre', { nombre: ['a'], fecha: '2026-12-03', monto: 100 }, SERVER),
  p('pago nombre número', 'save_pago_libre', { nombre: 123, fecha: '2026-12-03', monto: 100, nota: 45 }),
  p('pagos paga', 'save_pago_libre', { empId: 14, fecha: '2026-12-04', monto: 5000, idem: 'clave-pagos-1' }, { yo: PAGOS }),

  /* ---- turnos de refuerzo ---- */
  p('turno sin empleado', 'save_turno_refuerzo', { empId: 0, fecha: '2026-12-03', desde: '19:00', hasta: '23:00' }),
  p('turno mes cerrado', 'save_turno_refuerzo', { empId: 5, fecha: '2026-10-03', desde: '19:00', hasta: '23:00' }),
  p('turno hora inválida', 'save_turno_refuerzo', { empId: 5, fecha: '2026-12-03', desde: '7:00', hasta: '23:00' }),
  p('turno vacío', 'save_turno_refuerzo', { empId: 5, fecha: '2026-12-03', desde: '19:00', hasta: '19:00' }),
  p('turno cruza sin avisar', 'save_turno_refuerzo', { empId: 5, fecha: '2026-12-03', desde: '22:00', hasta: '02:00' }),
  p('turno largo', 'save_turno_refuerzo', { empId: 5, fecha: '2026-12-03', desde: '06:00', hasta: '23:00' }),
  p('turno superpuesto', 'save_turno_refuerzo', { empId: 5, fecha: '2026-11-05', desde: '20:00', hasta: '22:00' }),
  p('turno a no refuerzo', 'save_turno_refuerzo', { empId: 1, fecha: '2026-12-03', desde: '19:00', hasta: '23:00' }),
  p('turno cruza', 'save_turno_refuerzo', { empId: 5, fecha: '2026-12-03', desde: '22:00', hasta: '02:00', cruzaMedianoche: true, idem: 'clave-turno-1' }),
  p('turno reintento', 'save_turno_refuerzo', { empId: 5, fecha: '2026-12-03', desde: '22:00', hasta: '02:00', cruzaMedianoche: true, idem: 'clave-turno-1' }),
  p('turno otro', 'save_turno_refuerzo', { empId: 13, fecha: '2026-11-05', desde: '12:00', hasta: '18:00' }),
  p('encargada turno', 'save_turno_refuerzo', { empId: 13, fecha: '2026-12-04', desde: '18:00', hasta: '22:00', idem: 'clave-turno-enc' }, { yo: ENCARGADA }),

  ver('list dic al final', 'list', { anio: '2026', mes: '11' }),
  ver('list feb al final', 'list', { anio: '2026', mes: '1' }),
];
