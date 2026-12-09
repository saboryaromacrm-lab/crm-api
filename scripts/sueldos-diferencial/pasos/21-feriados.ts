// api.php, feriados: guardar, borrar, importar, quién trabajó (feriado_marcar) y los francos por feriado en el mapa.
// Feriados de _seed.php: 1 25/05 · 2 09/07 (emp 1 a franco, 2 francos, puesto el 04/12) · 3 12/10 (octubre: cerrado) ·
// 4 23/11 (emp 9, cortado, a franco: 2 francos, 1 turno puesto el 04/12) · 5 08/12 · 6 25/12 · 7 02/04 no laborable.
// Usuarios de _seed.php: 1 Encargada (feriados 2), 2 Contador (feriados 1), 3 Pagos (sin feriados).
import type { Paso } from '../correr';
import { permisosLimpios, type Usuario } from '../../../src/sueldos/servidor/base';

const p = (nombre: string, accion: string, body: unknown, extra: Partial<Paso> = {}): Paso => ({ nombre, accion, body, ...extra });
const T = { unidad: 'turno' };
const usuario = (id: number, nombre: string, montos: boolean, permisos: Record<string, number>): Usuario =>
  ({ id, nombre, dueno: false, montos, permisos: permisosLimpios(permisos, montos) });
const ENCARGADA = usuario(1, 'Encargada', false, { planilla: 2, registros: 2, feriados: 2, refuerzos: 2, empleados: 1 });
const CONTADOR = usuario(2, 'Contador', true, { empleados: 1, liquidacion: 1, semanal: 1, adelantos: 1, pagoslibres: 1, blanco: 1, recibos: 1, resumen: 1, feriados: 1, aguinaldo: 1, registro: 1 });
const PAGOS = usuario(3, 'Pagos', false, { planilla: 1, pagoslibres: 2 });

export const pasos: Paso[] = [
  /* ---- guardar ---- */
  p('guardar fecha inválida', 'feriado_guardar', { fecha: '2026-02-30', nombre: 'X', tipo: 'feriado' }),
  p('guardar sin nombre', 'feriado_guardar', { fecha: '2026-12-10', nombre: ' \t ', tipo: 'feriado' }),
  p('guardar tipo inválido', 'feriado_guardar', { fecha: '2026-12-10', nombre: 'X', tipo: 'puente' }),
  p('guardar fecha repetida', 'feriado_guardar', { fecha: '2026-12-08', nombre: 'Otra', tipo: 'feriado' }),
  p('guardar mes cerrado', 'feriado_guardar', { fecha: '2026-10-20', nombre: 'X', tipo: 'feriado' }),
  p('guardar nuevo', 'feriado_guardar', { fecha: '2026-12-10', nombre: '  Prueba   de \n espacios ', tipo: 'feriado' }),
  p('guardar renombra', 'feriado_guardar', { id: 8, fecha: '2026-12-10', nombre: 'Prueba', tipo: 'feriado' }),
  p('guardar inexistente', 'feriado_guardar', { id: 99, fecha: '2026-12-11', nombre: 'X', tipo: 'feriado' }),
  p('guardar cerrado solo nombre', 'feriado_guardar', { id: 3, fecha: '2026-10-12', nombre: 'Diversidad cultural', tipo: 'feriado' }),
  p('guardar cerrado cambia tipo', 'feriado_guardar', { id: 3, fecha: '2026-10-12', nombre: 'Diversidad', tipo: 'no_laborable' }),
  p('guardar mueve a mes cerrado', 'feriado_guardar', { id: 8, fecha: '2026-10-21', nombre: 'Prueba', tipo: 'feriado' }),
  p('guardar con marcas', 'feriado_guardar', { id: 4, fecha: '2026-11-23', nombre: 'Soberanía', tipo: 'no_laborable' }),
  p('guardar francos antes', 'feriado_guardar', { id: 4, fecha: '2026-12-05', nombre: 'Soberanía', tipo: 'feriado' }),
  p('guardar mueve', 'feriado_guardar', { id: 4, fecha: '2026-11-24', nombre: 'Soberanía', tipo: 'feriado' }),
  p('guardar no laborable sin marcas', 'feriado_guardar', { id: 8, fecha: '2026-12-10', nombre: 'Prueba', tipo: 'no_laborable' }),
  p('guardar vuelve a feriado', 'feriado_guardar', { id: 8, fecha: '2026-12-10', nombre: 'Prueba', tipo: 'feriado' }),
  p('guardar fecha numérica', 'feriado_guardar', { fecha: 20261210, nombre: 'X', tipo: 'feriado' }),
  p('guardar nombre largo', 'feriado_guardar', { fecha: '2027-05-01', nombre: 'Día del trabajador ñ '.repeat(8), tipo: 'feriado' }),
  p('guardar contador (solo ver)', 'feriado_guardar', { fecha: '2027-05-25', nombre: 'X', tipo: 'feriado' }, { yo: CONTADOR }),
  p('guardar encargada', 'feriado_guardar', { fecha: '2027-05-25', nombre: 'Revolución', tipo: 'feriado' }, { yo: ENCARGADA }),
  p('borrar pagos (sin feriados)', 'feriado_borrar', { id: 1 }, { yo: PAGOS }),

  /* ---- importar ---- */
  p('importar vacío', 'feriados_importar', { dias: [] }),
  p('importar texto', 'feriados_importar', { dias: 'x' }),
  p('importar más de 40', 'feriados_importar', { dias: Array.from({ length: 41 }, (_, i) => ({ fecha: `2027-02-${String((i % 28) + 1).padStart(2, '0')}`, nombre: 'x', tipo: 'feriado' })) }),
  p('importar', 'feriados_importar', { dias: [
    { fecha: '2026-12-31', nombre: ' Fin de año ', tipo: 'no_laborable' },
    { fecha: '2026-10-30', nombre: 'Cerrado', tipo: 'feriado' },
    { fecha: '2026-12-08', nombre: 'Repetido', tipo: 'feriado' },
  ] }),
  p('importar se corta a mitad', 'feriados_importar', { dias: [{ fecha: '2027-01-01', nombre: 'Año nuevo', tipo: 'feriado' }, 'basura', { fecha: '2027-01-02', nombre: 'x', tipo: 'feriado' }] }),
  p('importar objeto', 'feriados_importar', { dias: { a: { fecha: '2027-03-24', nombre: 'Memoria', tipo: 'feriado' } } }),
  p('importar número', 'feriados_importar', { dias: [5] }),
  p('importar contador (solo ver)', 'feriados_importar', { dias: [{ fecha: '2027-06-20', nombre: 'Belgrano', tipo: 'feriado' }] }, { yo: CONTADOR }),

  /* ---- quién trabajó ---- */
  p('marcar feriado inexistente', 'feriado_marcar', { feriadoId: 99, empId: 1, trabajo: true }),
  p('marcar no laborable', 'feriado_marcar', { feriadoId: 7, empId: 1, trabajo: true }),
  p('marcar mes cerrado', 'feriado_marcar', { feriadoId: 3, empId: 1, trabajo: true }),
  p('marcar empleado inexistente', 'feriado_marcar', { feriadoId: 5, empId: 99, trabajo: true }),
  p('marcar modo raro', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'x', horas: 8 }),
  p('marcar libre', 'feriado_marcar', { feriadoId: 5, empId: 6, trabajo: true, horas: 8 }),
  p('marcar antes de entrar', 'feriado_marcar', { feriadoId: 2, empId: 13, trabajo: true, horas: 8 }),
  p('marcar de baja', 'feriado_marcar', { feriadoId: 4, empId: 7, trabajo: true, horas: 8 }),
  p('marcar refuerzo a franco', 'feriado_marcar', { feriadoId: 5, empId: 5, trabajo: true, modo: 'franco', horas: 8 }),
  p('marcar sin horas', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, horas: 0 }),
  p('marcar horas de más', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, horas: '25' }),
  p('marcar pantalla vieja', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'franco', horas: 8, francos: 1 }),
  p('marcar francos inválidos', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'franco', horas: 8, francos: 1.5, ...T }),
  p('marcar medio sin turnos', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'franco', horas: 8, francos: '1', ...T }),
  p('marcar pago', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, horas: '8,5' }),
  p('marcar sugerido', 'feriado_marcar', { feriadoId: 5, empId: 12, trabajo: true, modo: 'franco', horas: 4 }),
  p('marcar sugerido día entero', 'feriado_marcar', { feriadoId: 5, empId: 3, trabajo: 1, modo: 'franco', horas: 8, francos: '' }),
  p('marcar cubre excesos', 'feriado_marcar', { feriadoId: 4, empId: 1, trabajo: true, modo: 'franco', horas: 8, francos: 2, ...T }),
  p('marcar baja a 1 (sin sobrantes)', 'feriado_marcar', { feriadoId: 4, empId: 9, trabajo: true, modo: 'franco', horas: 8, francos: 1, ...T }),
  p('marcar sigue con el que tenía', 'feriado_marcar', { feriadoId: 4, empId: 9, trabajo: true, modo: 'franco', horas: 6 }),
  p('marcar pasa a pago con francos', 'feriado_marcar', { feriadoId: 4, empId: 9, trabajo: true, modo: 'pago', horas: 8 }),
  p('marcar pasa a pago borrando', 'feriado_marcar', { feriadoId: 4, empId: 9, trabajo: true, modo: 'pago', horas: 8, borrarFrancos: true }),
  p('marcar desmarca con francos', 'feriado_marcar', { feriadoId: 2, empId: 1, trabajo: false }),
  p('marcar otra vez a franco', 'feriado_marcar', { feriadoId: 4, empId: 9, trabajo: true, modo: 'franco', horas: 8, francos: 2, ...T }),
  p('marcar 8 a franco', 'feriado_marcar', { feriadoId: 4, empId: 8, trabajo: true, modo: 'franco', horas: 8, francos: 2, ...T }),
  p('marcar 12 en el 10/12', 'feriado_marcar', { feriadoId: 8, empId: 12, trabajo: true, modo: 'franco', horas: 8, francos: 2, ...T }),
  p('marcar contador (solo ver)', 'feriado_marcar', { feriadoId: 6, empId: 2, trabajo: true, horas: 8 }, { yo: CONTADOR }),
  p('marcar encargada', 'feriado_marcar', { feriadoId: 6, empId: 2, trabajo: true, horas: 8 }, { yo: ENCARGADA }),

  /* ---- franco y pago (ambos): el franco y además se pagan doble horasPago horas ---- */
  p('ambos refuerzo', 'feriado_marcar', { feriadoId: 5, empId: 5, trabajo: true, modo: 'ambos', horas: 8 }),
  p('ambos pantalla vieja', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'ambos', horas: 8, francos: 2 }),
  p('ambos medio sin turnos', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'ambos', horas: 8, francos: 1, ...T }),
  p('ambos horasPago de más', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'ambos', horas: 8, francos: 2, ...T, horasPago: 8.01 }),
  p('ambos horasPago 0', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'ambos', horas: 8, francos: 2, ...T, horasPago: 0 }),
  p('ambos horasPago texto', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'ambos', horas: 8, francos: 2, ...T, horasPago: 'x' }),
  p('ambos sin horas', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'ambos', horas: 0, francos: 2, ...T }),
  p('ambos todas las horas', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'ambos', horas: 8, francos: 2, ...T, horasPago: null }),
  p('ambos conserva francos, horasPago con coma', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'ambos', horas: '8', horasPago: '4,5' }),
  p('ambos cortado sugerido', 'feriado_marcar', { feriadoId: 5, empId: 12, trabajo: true, modo: 'ambos', horas: 4, horasPago: 2 }),
  p('ambos franco en el mapa', 'feriado_franco', { feriadoId: 5, empId: 10, fecha: '2026-12-09', franja: 0, on: true }),
  p('ambos sin saldo', 'feriado_franco', { feriadoId: 5, empId: 10, fecha: '2026-12-10', franja: 0, on: true }),
  p('ambos a pago con francos', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'pago', horas: 8 }),
  p('ambos a pago borrando', 'feriado_marcar', { feriadoId: 5, empId: 10, trabajo: true, modo: 'pago', horas: 8, borrarFrancos: 1 }),
  p('ambos desde pago (sugerido)', 'feriado_marcar', { feriadoId: 6, empId: 2, trabajo: true, modo: 'ambos', horas: 9, horasPago: 9 }),

  /* ---- poner los francos por feriado ---- */
  p('franco fecha inválida', 'feriado_franco', { feriadoId: 2, empId: 1, fecha: '2026-12-32', franja: 0, on: true }),
  p('franco franja 4', 'feriado_franco', { feriadoId: 2, empId: 1, fecha: '2026-12-09', franja: 4, on: true }),
  p('franco no laborable', 'feriado_franco', { feriadoId: 7, empId: 1, fecha: '2026-12-09', franja: 0, on: true }),
  p('franco empleado inexistente', 'feriado_franco', { feriadoId: 2, empId: 99, fecha: '2026-12-09', franja: 0, on: true }),
  p('franco refuerzo', 'feriado_franco', { feriadoId: 2, empId: 5, fecha: '2026-12-09', franja: 0, on: true }),
  p('franco sin franco de feriado', 'feriado_franco', { feriadoId: 5, empId: 10, fecha: '2026-12-09', franja: 0, on: true }),
  p('franco mes cerrado', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-10-20', franja: 0, on: true }),
  p('franco franja 2 sin cortado', 'feriado_franco', { feriadoId: 4, empId: 1, fecha: '2026-12-09', franja: 2, on: true }),
  p('franco antes del feriado', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-11-20', franja: 0, on: true }),
  p('franco domingo', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-12-06', franja: 0, on: true }),
  p('franco sábado sin trabajar', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-12-05', franja: 0, on: true }),
  p('franco ok', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-12-09', franja: 0, on: true }),
  p('franco ya puesto', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-12-09', franja: 1, on: true }),
  p('franco sin saldo', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-12-10', franja: 1, on: true }),
  p('franco sacar uno', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-12-09', franja: 2, on: false }),
  p('franco le queda 1', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-12-10', franja: 0, on: true }),
  p('franco el que queda', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-12-10', franja: 2, on: true }),
  p('franco 12 cortado', 'feriado_franco', { feriadoId: 8, empId: 12, fecha: '2026-12-11', franja: 1, on: true }),
  p('franco 12 resto', 'feriado_franco', { feriadoId: 8, empId: 12, fecha: '2026-12-14', franja: 0, on: true }),
  p('franco 1 sobre su común', 'feriado_franco', { feriadoId: 4, empId: 1, fecha: '2026-12-04', franja: 0, on: true }),
  p('franco 8 vacaciones (alta)', 'vac_guardar', { empId: 8, desde: '2026-12-14', hasta: '2026-12-15' }, { archivo: 'api_registros' }),
  p('franco 8 de vacaciones', 'feriado_franco', { feriadoId: 4, empId: 8, fecha: '2026-12-15', franja: 0, on: true }),
  p('franco 8 reemplazo (alta)', 'reemplazo', { empId: 12, fecha: '2026-12-11', franja: 1, reemplazoId: 8 }, { archivo: 'api_registros' }),
  p('franco 8 cubre ese día', 'feriado_franco', { feriadoId: 4, empId: 8, fecha: '2026-12-11', franja: 0, on: true }),
  p('franco 8 ok', 'feriado_franco', { feriadoId: 4, empId: 8, fecha: '2026-12-09', franja: 0, on: true }),
  p('marcar con francos de vacaciones', 'feriado_marcar', { feriadoId: 5, empId: 8, trabajo: true, horas: 8 }),
  p('franco contador (solo ver)', 'feriado_franco', { feriadoId: 4, empId: 8, fecha: '2026-12-10', franja: 0, on: true }, { yo: CONTADOR }),
  p('marcar 9 pasa a ambos (conserva lo puesto)', 'feriado_marcar', { feriadoId: 4, empId: 9, trabajo: true, modo: 'ambos', horas: 8, horasPago: 3 }),
  p('franco 9 sacar con ambos', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-12-10', franja: 0, on: false }),
  p('franco 9 poner con ambos', 'feriado_franco', { feriadoId: 4, empId: 9, fecha: '2026-12-11', franja: 1, on: true }),

  /* ---- borrar ---- */
  p('borrar inexistente', 'feriado_borrar', { id: 99 }),
  p('borrar mes cerrado', 'feriado_borrar', { id: 3 }),
  p('borrar con francos puestos', 'feriado_borrar', { id: 8 }),
  p('borrar con marcas', 'feriado_borrar', { id: 4 }),
  p('guardar no laborable borrando', 'feriado_guardar', { id: 5, fecha: '2026-12-08', nombre: 'Inmaculada', tipo: 'no_laborable', borrarMarcas: true }),
  p('list al final', 'list', undefined),
];
