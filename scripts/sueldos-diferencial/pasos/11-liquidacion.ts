// Liquidación: movimientos mensuales y semanales, A pagar (tildes), sugerencias, asistencia desde la liquidación, cierre y
// reapertura de meses y el registro de cambios. Hoy (la fecha real) decide qué mes terminó; octubre 2026 (mes 9) está cerrado.
import type { Paso } from '../correr';

const mov = (nombre: string, body: Record<string, unknown>, x: Partial<Paso> = {}): Paso => ({ nombre, accion: 'save_mov', body, ...x });
const sem = (nombre: string, body: Record<string, unknown>, x: Partial<Paso> = {}): Paso => ({ nombre, accion: 'save_mov_sem', body, ...x });
const foto = { filas: [{ empId: 1, negocio: 1, negro: 100000.5, adel: 1000, blanco: 0, cobra: 101000.5, costo: 120000, extra: {}, lista: { 0: 'a', 1: 'b' } }],
  sueltos: [{ nombre: 'Plomero / gas', negocio: 1, monto: 30000 }], totales: { costo: 150000.456, negro: 1 } };

export const pasos: Paso[] = [
  /* ---- save_mov ---- */
  mov('sin empleado', { empId: 0, anio: 2026, mes: 10 }),
  mov('mes 12', { empId: 1, anio: 2026, mes: 12 }),
  mov('año 1999', { empId: 1, anio: 1999, mes: 1 }),
  mov('mes cerrado', { empId: 1, anio: 2026, mes: 9, extra: 1 }),
  mov('campos: solo extra', { empId: 1, anio: 2026, mes: 10, campos: { extra: '3.456' } }),
  mov('campos: vacío', { empId: 1, anio: 2026, mes: 10, campos: {} }),
  mov('campos: desconocido', { empId: 1, anio: 2026, mes: 10, campos: { foo: 1, emp_id: 3 } }),
  mov('campos: descuento negativo', { empId: 1, anio: 2026, mes: 10, campos: { descuentos: -5 } }),
  mov('campos: sueldo que no se entiende', { empId: 1, anio: 2026, mes: 10, campos: { valor: 'abc' } }),
  mov('campos: demasiado grande', { empId: 1, anio: 2026, mes: 10, campos: { adelantos: 2e10 } }),
  mov('campos: infinito', { empId: 1, anio: 2026, mes: 10, campos: { recBase: '1e400' } }),
  mov('campos: tildes y nulos', { empId: 1, anio: 2026, mes: 10, campos: { valor: null, plusOff: true, recBase: '', sacOff: 0, vacOff: '1', propOff: 'x' } }),
  mov('campos: fila nueva', { empId: 2, anio: 2027, mes: 0, campos: { valor: 812345.678, descuentos: 0 } }),
  // extra es DECIMAL(10,2): MySQL lo rechaza en las dos (el texto del error es del driver)
  mov('campos: extra fuera de la columna', { empId: 1, anio: 2026, mes: 10, campos: { extra: 5e8 } }, { ignorar: ['detalle'] }),
  mov('completo', { empId: 1, anio: 2026, mes: 11, extra: 2, adelantos: '1000', descuentos: 500.555, valor: '', plusOff: 1, recBase: 350000, sacOff: true }),
  mov('completo: negativo', { empId: 1, anio: 2026, mes: 11, descuentos: -1 }),
  mov('completo: fila nueva', { empId: 3, anio: 2027, mes: 1, valor: 100, propOff: 1, vacOff: 0 }),

  /* ---- save_mov_sem ---- */
  sem('lunes inválido', { empId: 3, lunes: 'x' }),
  sem('semana cerrada', { empId: 3, lunes: '2026-10-05', extra: 1 }),
  sem('semana que termina en octubre', { empId: 3, lunes: '2026-09-28', campos: { extra: 1 } }),
  sem('campos: fila existente', { empId: 3, lunes: '2026-11-30', campos: { extra: 2.255 } }),
  sem('campos: fila nueva futura', { empId: 3, lunes: '2027-01-04', campos: { descuentos: 100 } }),
  sem('campos: fila nueva pasada', { empId: 3, lunes: '2026-01-05', campos: { valor: '150000', plusOff: 1 } }),
  sem('campos: con pagado', { empId: 11, lunes: '2027-01-11', campos: { pagado: true, valor: '' } }),
  sem('campos: vacío', { empId: 3, lunes: '2026-11-30', campos: [] }),
  sem('campos: negativo', { empId: 3, lunes: '2026-11-30', campos: { extra: -1 } }),
  sem('completo', { empId: 11, lunes: '2026-12-07', extra: 1, adelantos: 0, descuentos: '0', pagado: true, valor: 250000, plusOff: 0 }),
  sem('completo: negativo', { empId: 11, lunes: '2026-12-07', valor: -5 }),
  sem('completo: empleado inexistente', { empId: 0, lunes: '2026-12-07' }, { ignorar: ['detalle'] }),   // falla la FK (texto del driver)

  /* ---- A pagar ---- */
  { nombre: 'ap: mes inválido', accion: 'ap_tilde', body: { anio: 2026, ids: [1] } },
  { nombre: 'ap: sin empleados', accion: 'ap_tilde', body: { anio: 2026, mes: 10, ids: [] } },
  { nombre: 'ap: ids no válidos', accion: 'ap_tilde', body: { anio: 2026, mes: 10, ids: [0, -1, 'x'] } },
  { nombre: 'ap: tildar', accion: 'ap_tilde', body: { anio: 2026, mes: 11, ids: [1, 2, '3'], on: true } },
  { nombre: 'ap: tildar uno suelto', accion: 'ap_tilde', body: { anio: 2026, mes: 11, ids: 5, on: 1 } },
  { nombre: 'ap: destildar', accion: 'ap_tilde', body: { anio: 2026, mes: 10, ids: { a: 1, b: 4 } } },

  /* ---- sugerencias ---- */
  { nombre: 'sug: sin tipo', accion: 'save_sug', body: { empId: 1, periodo: '2026-10', tipo: 'otra' } },
  { nombre: 'sug: período', accion: 'save_sug', body: { empId: 1, periodo: '2026-10-1', tipo: 'faltas' } },
  { nombre: 'sug: sin empleado', accion: 'save_sug', body: { periodo: '2026-10', tipo: 'faltas' } },
  { nombre: 'sug: mes cerrado', accion: 'save_sug', body: { empId: 1, periodo: '2026-9', tipo: 'faltas', cant: 1 } },
  { nombre: 'sug: semana cerrada', accion: 'save_sug', body: { scope: 's', empId: 3, periodo: '2026-10-05', tipo: 'hsmas' } },
  { nombre: 'sug: mensual', accion: 'save_sug', body: { empId: 1, periodo: '2026-10', tipo: 'hsmenos', cant: '2.5', n: '3', monto: 1234.567, descartado: true } },
  { nombre: 'sug: mensual otra vez', accion: 'save_sug', body: { empId: 1, periodo: '2026-10', tipo: 'hsmenos', cant: 1, n: 1, monto: 0 } },
  { nombre: 'sug: semanal', accion: 'save_sug', body: { scope: 's', empId: 3, periodo: '2026-11-30', tipo: 'debe', monto: 5000 } },
  { nombre: 'sug borrar: cerrada', accion: 'delete_sug', body: { empId: 1, periodo: '2026-9', tipo: 'faltas' } },
  { nombre: 'sug borrar: semana cerrada', accion: 'delete_sug', body: { scope: 's', empId: 3, periodo: '2026-10-05', tipo: 'faltas' } },
  { nombre: 'sug borrar', accion: 'delete_sug', body: { empId: 1, periodo: '2026-10', tipo: 'hsmenos' } },
  { nombre: 'sug borrar semanal', accion: 'delete_sug', body: { scope: 's', empId: 3, periodo: '2026-11-30', tipo: 'debe' } },

  /* ---- asistencia desde la liquidación ---- */
  { nombre: 'asist: mes cerrado', accion: 'marcar_asistencia', body: { empId: 1, fecha: '2026-10-10', estado: 1 } },
  { nombre: 'asist: empleado inexistente', accion: 'marcar_asistencia', body: { empId: 999, fecha: '2026-11-10', estado: 1 } },
  { nombre: 'asist: fecha mala', accion: 'marcar_asistencia', body: { empId: 1, fecha: '10/11/2026', estado: 1 } },
  { nombre: 'asist: presente', accion: 'marcar_asistencia', body: { empId: 1, fecha: '2026-11-30', estado: 1 } },
  { nombre: 'asist: ausente', accion: 'marcar_asistencia', body: { empId: 2, fecha: '2026-11-30', estado: 0, desde: '10:00', hasta: '12:00' } },
  { nombre: 'asist: horario propio', accion: 'marcar_asistencia', body: { empId: 1, fecha: '2026-12-01', estado: 1, desde: '10:00', hasta: '18:30' } },
  { nombre: 'asist: ajuste con coma', accion: 'marcar_asistencia', body: { empId: 1, fecha: '2026-12-02', estado: 1, ajuste: '1,5' } },
  { nombre: 'asist: hora inválida', accion: 'marcar_asistencia', body: { empId: 1, fecha: '2026-12-02', estado: 1, desde: '25:00', hasta: '26:00' } },
  { nombre: 'asist: ajuste fuera de rango', accion: 'marcar_asistencia', body: { empId: 1, fecha: '2026-12-02', estado: 1, ajuste: 30 } },
  { nombre: 'asist: franco en domingo', accion: 'marcar_asistencia', body: { empId: 8, fecha: '2026-11-29', estado: 0, franco: 1 } },
  { nombre: 'asist: franco común', accion: 'marcar_asistencia', body: { empId: 8, fecha: '2026-12-02', estado: 0, franco: 1 } },
  { nombre: 'asist: franco sin cupo', accion: 'marcar_asistencia', body: { empId: 1, fecha: '2026-12-03', estado: 0, franco: true } },
  { nombre: 'asist: franco de feriado', accion: 'marcar_asistencia', body: { empId: 9, fecha: '2026-12-02', franja: 1, estado: 0, franco: 1 } },
  { nombre: 'asist: tipo sin francos', accion: 'marcar_asistencia', body: { empId: 5, fecha: '2026-12-02', estado: 0, franco: 1 } },
  { nombre: 'asist: saca un franco', accion: 'marcar_asistencia', body: { empId: 9, fecha: '2026-12-02', franja: 1, estado: 1 } },
  { nombre: 'vacaciones para asist', accion: 'save_vacacion', body: { empId: 4, desde: '2026-12-14', hasta: '2026-12-16' } },
  { nombre: 'asist: de vacaciones', accion: 'marcar_asistencia', body: { empId: 4, fecha: '2026-12-15', estado: 1 } },

  /* ---- cierre y reapertura ---- */
  { nombre: 'cerrar: mes inválido', accion: 'cerrar_mes', body: { anio: 2026 } },
  { nombre: 'cerrar: no terminó', accion: 'cerrar_mes', body: { anio: 2026, mes: 11, foto } },
  { nombre: 'cerrar: ya cerrado', accion: 'cerrar_mes', body: { anio: 2026, mes: 9, foto } },
  { nombre: 'cerrar: sin foto', accion: 'cerrar_mes', body: { anio: 2026, mes: 10 } },
  { nombre: 'cerrar: foto sin filas', accion: 'cerrar_mes', body: { anio: 2026, mes: 10, foto: { totales: {} } } },
  { nombre: 'cerrar: filas que no son lista', accion: 'cerrar_mes', body: { anio: 2026, mes: 10, foto: { filas: 3 } } },
  { nombre: 'cerrar: noviembre', accion: 'cerrar_mes', body: { anio: 2026, mes: 10, foto } },
  mov('noviembre ya cerrado', { empId: 1, anio: 2026, mes: 10, campos: { extra: 1 } }),
  sem('semana de noviembre cerrada', { empId: 3, lunes: '2026-11-30', campos: { extra: 1 } }),
  { nombre: 'asist: noviembre cerrado', accion: 'marcar_asistencia', body: { empId: 1, fecha: '2026-11-30', estado: 0 } },
  { nombre: 'cerrar: agosto sin totales', accion: 'cerrar_mes', body: { anio: 2026, mes: 7, foto: { filas: [], totales: 'nada' } } },
  // queda cerrado hasta el final: la tabla compara la foto guardada (objetos vacíos y claves 0..n como en PHP, "/", acentos)
  { nombre: 'cerrar: septiembre', accion: 'cerrar_mes', body: { anio: 2026, mes: 8, foto: { ...foto, nota: 'Año ñandú', vacio: [] } } },
  { nombre: 'reabrir: sin motivo', accion: 'reabrir_mes', body: { anio: 2026, mes: 10, motivo: ' ab ' } },
  { nombre: 'reabrir: no estaba cerrado', accion: 'reabrir_mes', body: { anio: 2026, mes: 3, motivo: 'error' } },
  { nombre: 'reabrir: noviembre', accion: 'reabrir_mes', body: { anio: 2026, mes: 10, motivo: 'faltó un adelanto' } },
  { nombre: 'reabrir: octubre', accion: 'reabrir_mes', body: { anio: '2026', mes: '9', motivo: 'revisión' } },
  mov('octubre reabierto', { empId: 1, anio: 2026, mes: 9, campos: { extra: 4 } }),

  { nombre: 'registro: rango', accion: 'registro', body: { desde: '2026-01-01', hasta: '2037-12-31' }, ignorar: ['fecha'] },   // la hora de cada cambio
  // En la app (TIMESTAMP de MySQL) una fecha después del 19/01/2038 o que no existe no trae nada
  { nombre: 'registro: hasta 2099', accion: 'registro', body: { desde: '2026-01-01', hasta: '2099-12-31' } },
  { nombre: 'registro: fecha que no existe', accion: 'registro', body: { desde: '2026-13-45', hasta: '2027-01-01' } },
  { nombre: 'registro: rango vacío', accion: 'registro', body: { desde: '2001-01-01', hasta: '2001-01-02' } },
  { nombre: 'registro: fechas inválidas', accion: 'registro', body: { desde: 'ayer', hasta: 5 }, ignorar: ['fecha'] },
  { nombre: 'list al final', accion: 'list', ignorar: ['cerrado'] },
];
