// Usuarios que no son el dueño: lo que ve cada uno en el 'list' (sin "ver montos" no viaja ningún sueldo ni nada del
// aguinaldo) y qué le deja hacer cada API según sus secciones y niveles. Los mismos usuarios que php/_seed.php.
// (Las acciones de usuarios en sí —usuarios, usuario_guardar, usuario_borrar— son otras en el ERP: no se prueban acá.)
import type { Paso } from '../correr';
import { permisosLimpios, type Usuario } from '../../../src/sueldos/servidor/base';

const usuario = (id: number, nombre: string, montos: boolean, p: Record<string, number>): Usuario =>
  ({ id, nombre, dueno: false, montos, permisos: permisosLimpios(p, montos) });
const ENCARGADA = usuario(1, 'Encargada', false, { planilla: 2, registros: 2, feriados: 2, refuerzos: 2, empleados: 1 });
const CONTADOR = usuario(2, 'Contador', true, { empleados: 1, liquidacion: 1, semanal: 1, adelantos: 1, pagoslibres: 1, blanco: 1, recibos: 1, resumen: 1, feriados: 1, aguinaldo: 1, registro: 1 });
const PAGOS = usuario(3, 'Pagos', false, { planilla: 1, pagoslibres: 2 });

const api = (yo: Usuario, nombre: string, accion: string, body?: unknown, extra: Partial<Paso> = {}): Paso => ({ yo, nombre, accion, body, ...extra });
const reg = (yo: Usuario, nombre: string, accion: string, body?: unknown): Paso => ({ yo, archivo: 'api_registros', nombre, accion, body });
const asi = (yo: Usuario, nombre: string, accion: string, body?: unknown): Paso => ({ yo, archivo: 'api_asistencia', nombre, accion, body });

export const pasos: Paso[] = [
  /* ---- lo que ve cada uno ---- */
  api(ENCARGADA, 'list encargada (sin montos)', 'list'),
  api(CONTADOR, 'list contador (con montos y aguinaldo)', 'list'),
  api(PAGOS, 'list pagos (sin montos, con pagos libres)', 'list'),

  /* ---- api.php: lo que no le toca ---- */
  api(ENCARGADA, 'encargada: liquidación', 'save_mov', { empId: 1, anio: 2026, mes: 11, extra: 2 }),
  api(ENCARGADA, 'encargada: cerrar mes', 'cerrar_mes', { anio: 2026, mes: 10 }),
  api(ENCARGADA, 'encargada: registro de cambios', 'registro'),
  api(ENCARGADA, 'encargada: vacaciones de la ficha', 'vac_corresponde', { empId: 1, periodo: 2026, dias: 14 }),
  api(ENCARGADA, 'encargada: ficha (solo ver)', 'save_empleado', { id: 1, nombre: 'X' }),
  api(ENCARGADA, 'encargada: acción que no está en la lista (solo el dueño)', 'accion_nueva'),
  api(ENCARGADA, 'encargada: aguinaldo', 'agui_guardar', { empId: 1, anio: 2026, sem: 2, corresponde: 1 }),
  api(ENCARGADA, 'encargada: importar recibo', 'import_recibo'),
  api(CONTADOR, 'contador: liquidación (solo ver)', 'save_mov', { empId: 1, anio: 2026, mes: 11, extra: 2 }),
  api(CONTADOR, 'contador: a pagar', 'ap_tilde', { anio: 2026, mes: 10, ids: [1] }),
  api(CONTADOR, 'contador: aguinaldo (solo ver)', 'agui_guardar', { empId: 1, anio: 2026, sem: 2, corresponde: 1 }),
  api(CONTADOR, 'contador: pagar aguinaldo (solo ver)', 'agui_pagar', { empId: 1, anio: 2026, sem: 2, medio: 'mano', fecha: '2026-12-09', monto: 1 }),
  api(CONTADOR, 'contador: anular pago de aguinaldo', 'agui_anular', { id: 1 }),
  api(CONTADOR, 'contador: recibo de aguinaldo', 'agui_recibo_guardar', { empId: 2, anio: 2026, sem: 2, neto: 1 }),
  api(CONTADOR, 'contador: borrar recibo de aguinaldo', 'agui_recibo_borrar', { empId: 2, anio: 2026, sem: 2 }),
  api(CONTADOR, 'contador: registro de cambios', 'registro', { desde: '2026-01-01', hasta: '2037-12-31' }, { ignorar: ['fecha', 'id'] }),
  api(PAGOS, 'pagos: feriados', 'feriado_marcar', { feriadoId: 6, empId: 1, modo: 'pago' }),
  api(PAGOS, 'pagos: borrar adelanto', 'delete_adelanto', { id: 1 }),

  /* ---- api.php: lo que sí ---- */
  api(ENCARGADA, 'encargada: marca en la liquidación', 'marcar_asistencia', { empId: 1, fecha: '2026-12-02', franja: 1, estado: 1 }),
  api(ENCARGADA, 'encargada: feriado trabajado', 'feriado_marcar', { feriadoId: 6, empId: 1, modo: 'pago' }),
  api(ENCARGADA, 'encargada: turno de refuerzo', 'save_turno_refuerzo', { empId: 5, fecha: '2026-12-01', desde: '19:00', hasta: '23:00' }),
  api(PAGOS, 'pagos: pago libre', 'save_pago_libre', { empId: 0, nombre: 'Plomero', fecha: '2026-12-03', monto: 15000, nota: '' }),
  api(PAGOS, 'pagos: horas extra (cualquiera)', 'save_horas_extra', { empId: 1, fecha: '2026-12-02', horas: 1 }),
  api(PAGOS, 'pagos: borrar horas extra (cualquiera)', 'delete_horas_extra', { id: 2 }),
  api(PAGOS, 'pagos: list después (el registro de cambios a su nombre)', 'list'),

  /* ---- registros ---- */
  reg(ENCARGADA, 'registros encargada', 'datos'),
  reg(CONTADOR, 'registros contador (sin la sección)', 'datos'),
  reg(PAGOS, 'registros pagos (sin la sección)', 'datos'),

  /* ---- planilla ---- */
  asi(ENCARGADA, 'planilla encargada', 'list'),
  asi(ENCARGADA, 'planilla encargada: marcar', 'marcar', { empId: 1, fecha: '2026-12-03', franja: 1, estado: 1 }),
  asi(CONTADOR, 'planilla contador (sin la sección)', 'list'),
  asi(PAGOS, 'planilla pagos (solo ver)', 'list'),
  asi(PAGOS, 'planilla pagos: marcar', 'marcar', { empId: 1, fecha: '2026-12-04', franja: 1, estado: 1 }),
  asi(PAGOS, 'planilla pagos: pago a un libre', 'save_pago_libre', { empId: 6, fecha: '2026-12-02', monto: 1000 }),
  asi(PAGOS, 'planilla pagos: turno de refuerzo', 'save_turno_refuerzo', { empId: 5, fecha: '2026-12-02', desde: '19:00', hasta: '23:00' }),

  { nombre: 'registro del dueño (quién hizo cada cosa)', accion: 'registro', body: { desde: '2026-01-01', hasta: '2037-12-31' }, ignorar: ['fecha'] },
];
