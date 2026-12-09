// Adelantos, horas extra, pagos libres y turnos de refuerzo: altas (con clave de idempotencia), bajas y meses cerrados.
import type { Paso } from '../correr';

const adel = (nombre: string, items: unknown, x: Record<string, unknown> = {}): Paso => ({ nombre, accion: 'save_adelantos', body: { items, ...x } });
const a = (x: Record<string, unknown>) => ({ empId: 1, fecha: '2026-11-15', monto: 1000, anio: 2026, mes: 10, ...x });
const hx = (nombre: string, body: Record<string, unknown>): Paso => ({ nombre, accion: 'save_horas_extra', body: { empId: 1, fecha: '2026-11-20', horas: 2, ...body } });
const pl = (nombre: string, body: Record<string, unknown>): Paso => ({ nombre, accion: 'save_pago_libre', body: { empId: 6, fecha: '2026-11-21', monto: 1000, ...body } });
const tr = (nombre: string, body: Record<string, unknown>): Paso => ({ nombre, accion: 'save_turno_refuerzo', body: { empId: 5, fecha: '2026-11-26', desde: '19:00', hasta: '23:00', ...body } });
const MES_CERRADO_NOV = { anio: 2026, mes: 10, foto: { filas: [], totales: { costo: 1 } } };

export const pasos: Paso[] = [
  // Persona 9 pasa de mensual a semanal desde el 2/11; una ficha nueva "libre" sin acuerdo (id 21)
  { nombre: 'ficha 9 a semanal', accion: 'save_empleado', body: { id: 9, nombre: 'Persona 9', tipo: 'semanal', monto: 200000, horasPactadas: 45, ingreso: '2026-08-01',
    acuerdoHistorial: [{ desde: '2026-08-01', tipo: 'mensual', monto: 860000, horasPactadas: 180 }, { desde: '2026-11-02', tipo: 'semanal', monto: 200000, horasPactadas: 45 }] } },
  { nombre: 'ficha libre nueva', accion: 'save_empleado', body: { nombre: 'Libre nuevo', tipo: 'libre' } },

  /* ---- save_adelantos ---- */
  { nombre: 'adel: sin items', accion: 'save_adelantos', body: {} },
  adel('adel: items vacío', []),
  adel('adel: demasiados', Array.from({ length: 201 }, () => a({}))),
  adel('adel: empleado inexistente', [a({}), a({ empId: 999 })]),
  adel('adel: fecha inválida', [a({ fecha: '2026-11-31' })]),
  adel('adel: monto 0', [a({ monto: 0 })]),
  adel('adel: monto texto', [a({ monto: '12abc' })]),
  adel('adel: monto enorme', [a({ monto: 2e9 })]),
  adel('adel: semana que no es lunes', [a({ empId: 3, lunes: '2026-11-17' })]),
  adel('adel: semana que falta', [a({ empId: 3 })]),
  adel('adel: mes inválido', [a({ mes: 12 })]),
  adel('adel: mes cerrado', [a({ fecha: '2026-10-15', mes: 9 })]),
  adel('adel: semana cerrada', [a({ empId: 3, fecha: '2026-10-06', lunes: '2026-10-05' })]),
  adel('adel: el acuerdo de ese día es semanal', [a({ empId: 9, fecha: '2026-11-10' })]),
  adel('adel: tanda', [a({ nota: '  hola  ' }), a({ empId: 3, fecha: '2026-11-17', monto: '2500.555', lunes: '2026-11-16' }), a({ empId: 4, extId: 'erp4-12' }),
    a({ empId: 4, extId: ' nuevo-1 ' }), a({ empId: 4, extId: 'nuevo-1', monto: 5 }), a({ empId: 9, fecha: '2026-10-20', mes: 10 }), a({ empId: 9, fecha: '2026-11-10', lunes: '2026-11-09' })],
  { idem: 'clave-adel-0001' }),
  adel('adel: reintento', [a({})], { idem: 'clave-adel-0001' }),
  adel('adel: clave corta (no cuenta)', { x: a({ monto: 777 }) }, { idem: 'corta' }),
  { nombre: 'adel borrar: cerrado', accion: 'delete_adelanto', body: { id: 4 } },
  { nombre: 'adel borrar: mensual', accion: 'delete_adelanto', body: { id: 3 } },
  { nombre: 'adel borrar: semanal', accion: 'delete_adelanto', body: { id: 9 } },
  { nombre: 'adel borrar: no existe', accion: 'delete_adelanto', body: { id: 9999 } },

  /* ---- horas extra ---- */
  hx('hx: empleado inexistente', { empId: 999 }),
  hx('hx: fecha inválida', { fecha: '2026-02-29' }),
  hx('hx: fecha futura', { fecha: '2027-01-01' }),
  hx('hx: tipo sin horas extra', { empId: 21 }),
  hx('hx: horas 0', { horas: 0 }),
  hx('hx: horas de más', { horas: 101 }),
  hx('hx: horas texto', { horas: 'dos' }),
  hx('hx: mes cerrado', { fecha: '2026-10-20' }),
  hx('hx: semana cerrada', { empId: 3, fecha: '2026-10-07' }),
  hx('hx: semana que empieza en septiembre', { empId: 3, fecha: '2026-10-01' }),
  hx('hx: mensual', { horas: '2.555', nota: '  cierre  ', idem: 'clave-hx-00001' }),
  hx('hx: reintento', { idem: 'clave-hx-00001' }),
  hx('hx: semanal (lunes de esa semana)', { empId: 3, fecha: '2026-12-03', horas: 1.5 }),
  hx('hx: semanal por acuerdo', { empId: 9, fecha: '2026-11-22', horas: 3 }),
  hx('hx: libre con acuerdo mensual', { empId: 6, fecha: '2026-11-03' }),
  { nombre: 'hx borrar: bien', accion: 'delete_horas_extra', body: { id: 1 } },
  { nombre: 'hx borrar: semanal', accion: 'delete_horas_extra', body: { id: 5 } },
  { nombre: 'hx borrar: no existe', accion: 'delete_horas_extra', body: { id: 9999 } },

  /* ---- pagos libres ---- */
  pl('pago: fecha inválida', { fecha: '2026-11-31' }),
  pl('pago: monto 0', { monto: 0 }),
  pl('pago: monto enorme', { monto: 2e9 }),
  pl('pago: mes cerrado', { fecha: '2026-10-21' }),
  pl('pago: suelto sin nombre', { empId: 0, nombre: '   ' }),
  pl('pago: empleado', { monto: '45000.555', nota: '  quincena ', nombre: 'se ignora', idem: 'clave-pago-0001' }),
  pl('pago: reintento', { idem: 'clave-pago-0001' }),
  pl('pago: suelto', { empId: 0, nombre: ' Gasista ' + 'x'.repeat(200), nota: 'n'.repeat(300), negocio: 1 }),
  pl('pago: suelto sin negocio', { empId: '', nombre: 'Delivery', fecha: '2026-12-01' }),
  { nombre: 'pago borrar: empleado', accion: 'delete_pago_libre', body: { id: 1 } },
  { nombre: 'pago borrar: suelto', accion: 'delete_pago_libre', body: { id: 4 } },
  { nombre: 'pago borrar: no existe', accion: 'delete_pago_libre', body: { id: 9999 } },

  /* ---- turnos de refuerzo ---- */
  tr('turno: sin empleado', { empId: 0 }),
  tr('turno: fecha inválida', { fecha: 'mañana' }),
  tr('turno: mes cerrado', { fecha: '2026-10-08' }),
  tr('turno: hora inválida', { desde: '7:00' }),
  tr('turno: vacío', { hasta: '19:00' }),
  tr('turno: cruza sin confirmar', { desde: '22:00', hasta: '02:00' }),
  tr('turno: largo', { desde: '06:00', hasta: '23:00' }),
  tr('turno: superpuesto', { fecha: '2026-11-05', desde: '20:00', hasta: '22:00' }),
  tr('turno: bien', { idem: 'clave-turno-001' }),
  tr('turno: reintento', { idem: 'clave-turno-001' }),
  tr('turno: cruza confirmado', { fecha: '2026-11-27', desde: '22:00', hasta: '02:00', cruzaMedianoche: true }),
  { ...tr('turno: empleado inexistente', { empId: 999 }), ignorar: ['detalle'] },   // falla la FK (texto del driver)
  { nombre: 'turno borrar: bien', accion: 'delete_turno_refuerzo', body: { id: 1 } },
  { nombre: 'turno borrar: no existe', accion: 'delete_turno_refuerzo', body: { id: 9999 } },

  /* ---- noviembre cerrado: no se borra nada de noviembre ---- */
  { nombre: 'cerrar noviembre', accion: 'cerrar_mes', body: MES_CERRADO_NOV },
  { nombre: 'adel borrar: noviembre cerrado', accion: 'delete_adelanto', body: { id: 16 } },
  { nombre: 'adel borrar: semana de noviembre cerrada', accion: 'delete_adelanto', body: { id: 36 } },
  { nombre: 'hx borrar: noviembre cerrado', accion: 'delete_horas_extra', body: { id: 62 } },
  { nombre: 'pago borrar: noviembre cerrado', accion: 'delete_pago_libre', body: { id: 2 } },
  { nombre: 'turno borrar: noviembre cerrado', accion: 'delete_turno_refuerzo', body: { id: 2 } },
  adel('adel: noviembre cerrado', [a({})]),
  hx('hx: noviembre cerrado', {}),
  pl('pago: noviembre cerrado', {}),
  tr('turno: noviembre cerrado', {}),

  { nombre: 'registro', accion: 'registro', body: { desde: '2026-01-01', hasta: '2037-12-31' }, ignorar: ['fecha'] },   // la hora de cada cambio
  { nombre: 'list al final', accion: 'list', ignorar: ['cerrado'] },
];
