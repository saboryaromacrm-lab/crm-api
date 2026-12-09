// Aguinaldo a mano (🎁 Aguinaldo): monto y cuotas por persona y semestre (agui_guardar), pagos en mano o por banco
// (agui_pagar, agui_anular) y el recibo de aguinaldo (agui_recibo_guardar, agui_recibo_borrar), con sus validaciones.
// Semilla (php/_seed.php), 2º semestre 2026: 1 tiene 281000 en mano con 140500 pagados; 17, 153000 con 76500 pagados;
// 2, 10 y 18 (Mixto) tienen recibo de aguinaldo con neto 205000 y nada pagado por banco; 3 y 18 sin monto; 12 no le
// corresponde; 9 no cobra aguinaldo (sin fila).
import type { Paso } from '../correr';

const ag = (nombre: string, body: Record<string, unknown>): Paso => ({ nombre, accion: 'agui_guardar', body: { anio: 2026, sem: 2, corresponde: 1, ...body } });
const pa = (nombre: string, body: Record<string, unknown>): Paso => ({ nombre, accion: 'agui_pagar', body: { anio: 2026, sem: 2, medio: 'mano', fecha: '2026-12-09', ...body } });
const re = (nombre: string, body: Record<string, unknown>): Paso => ({ nombre, accion: 'agui_recibo_guardar', body: { anio: 2026, sem: 2, bruto: 250000, costo_total: 315000, nombre_pdf: 'PERSONA', ...body } });
const rb = (nombre: string, body: Record<string, unknown>): Paso => ({ nombre, accion: 'agui_recibo_borrar', body: { anio: 2026, sem: 2, ...body } });
const c = (fecha: string, monto: unknown) => ({ fecha, monto });

export const pasos: Paso[] = [
  /* ---- agui_guardar: validaciones ---- */
  ag('guardar: empleado inexistente', { empId: 999, monto: 1000, cuotas: [c('2026-12-19', 1000)] }),
  ag('guardar: año inválido', { empId: 1, anio: 1999 }),
  ag('guardar: semestre inválido', { empId: 1, sem: 3 }),
  ag('guardar: semestre en texto', { empId: 1, sem: '2', monto: 281000, cuotas: [c('2026-12-18', 281000)] }),
  ag('guardar: monto negativo', { empId: 1, monto: -5 }),
  ag('guardar: monto enorme', { empId: 1, monto: 2e9 }),
  ag('guardar: cuota con fecha inválida', { empId: 1, monto: 1000, cuotas: [c('2026-12-32', 1000)] }),
  ag('guardar: cuota sin monto', { empId: 1, monto: 1000, cuotas: [c('2026-12-19', 0)] }),
  ag('guardar: sin cuotas', { empId: 1, monto: 1000, cuotas: [] }),
  ag('guardar: cuotas que no son lista', { empId: 1, monto: 1000, cuotas: 'x' }),
  ag('guardar: cinco cuotas', { empId: 1, monto: 500, cuotas: [1, 2, 3, 4, 5].map((d) => c(`2026-12-1${d}`, 100)) }),
  ag('guardar: cuotas que no suman', { empId: 1, monto: 1000, cuotas: [c('2026-12-19', 500)] }),
  ag('guardar: no corresponde con pagos', { empId: 1, corresponde: 0, monto: 281000, cuotas: [c('2026-12-18', 281000)] }),
  ag('guardar: menos que lo pagado', { empId: 1, monto: 100000, cuotas: [c('2026-12-18', 100000)] }),
  ag('guardar: sin monto con pagos', { empId: 17, monto: '' }),

  /* ---- agui_guardar: bien ---- */
  ag('guardar: cuotas desordenadas, con centavos', { empId: 1, monto: '281000.555', cuotas: [c('2027-01-10', 140500.28), c('2026-12-18', '140500.28')] }),
  ag('guardar: cuotas como objeto, una en 0', { empId: 3, monto: 100000, cuotas: { a: c('2026-12-26', 33333.33), b: c('2026-12-19', 33333.33), x: c('2027-01-02', 33333.34), y: c('2027-01-09', 0.0) } }),
  ag('guardar: cuatro cuotas bien', { empId: 3, monto: 100000, cuotas: [c('2026-12-26', 25000), c('2026-12-19', 25000), c('2027-01-02', 25000), c('2027-01-09', 25000)] }),
  ag('guardar: fila nueva de quien no cobra (sin monto)', { empId: 9, sem: 1, monto: '' }),
  ag('guardar: monto 0 (sin cuotas)', { empId: 18, monto: 0, cuotas: [c('2026-12-18', 1)] }),
  ag('guardar: no le corresponde', { empId: 12, corresponde: false, monto: null }),
  ag('guardar: monto sin cuotas', { empId: 20, monto: 273000, cuotas: [c('2026-12-18', 273000)] }),

  /* ---- agui_pagar ---- */
  pa('pagar: medio inválido', { empId: 1, medio: 'cheque', monto: 1000 }),
  pa('pagar: fecha inválida', { empId: 1, fecha: '2026-02-30', monto: 1000 }),
  pa('pagar: monto 0', { empId: 1, monto: 0.001 }),
  pa('pagar: empleado inexistente', { empId: 999, monto: 1000 }),
  pa('pagar: no le corresponde', { empId: 12, monto: 1000 }),
  pa('pagar: sin monto asignado', { empId: 18, monto: 1000 }),
  pa('pagar: por banco sin recibo', { empId: 1, medio: 'banco', monto: 1000 }),
  pa('pagar: otro semestre sin nada', { empId: 2, sem: 1, medio: 'banco', monto: 1000 }),
  pa('pagar: más de lo que falta', { empId: 17, monto: 80000 }),
  pa('pagar: en mano, lo que falta', { empId: 17, monto: '76500', idem: 'clave-agui-0001' }),
  pa('pagar: reintento', { empId: 17, monto: '76500', idem: 'clave-agui-0001' }),
  pa('pagar: ya no falta nada', { empId: 17, monto: 1 }),
  pa('pagar: por banco', { empId: 2, medio: 'banco', monto: 100000.555, fecha: '2026-12-10' }),
  pa('pagar: por banco, más que el neto', { empId: 2, medio: 'banco', monto: 200000 }),
  pa('pagar: en mano a un Mixto', { empId: 2, monto: 23000.5 }),
  pa('pagar: no le corresponde (sin fila, no cobra)', { empId: 9, monto: 100 }),

  /* ---- agui_anular ---- */
  { nombre: 'anular: no existe', accion: 'agui_anular', body: { id: 999 } },
  { nombre: 'anular: sin id', accion: 'agui_anular', body: {} },
  { nombre: 'anular: el pago en mano de la 1', accion: 'agui_anular', body: { id: 1 } },
  pa('pagar: la 1 otra vez (el saldo volvió)', { empId: 1, monto: 281000.56 }),

  /* ---- recibo de aguinaldo ---- */
  re('recibo: empleado inexistente', { empId: 999, neto: 1000 }),
  re('recibo: semestre inválido', { empId: 2, sem: 0, neto: 1000 }),
  re('recibo: año inválido', { empId: 2, anio: 2101, neto: 1000 }),
  re('recibo: sin neto', { empId: 2, neto: 0 }),
  re('recibo: neto texto', { empId: 2, neto: 'abc' }),
  re('recibo: neto enorme', { empId: 2, neto: 2e9 }),
  re('recibo: neto menor que lo pagado', { empId: 2, neto: 50000 }),
  re('recibo: cambia el neto', { empId: 2, neto: '210000.129', bruto: -5, costo_total: '300000.555', nombre_pdf: '  ' + 'Ñ'.repeat(200) + ' ' }),
  re('recibo: nuevo', { empId: 8, neto: 150000, bruto: undefined, costo_total: null, nombre_pdf: 'PERSONA 8' }),
  re('recibo: otro semestre', { empId: 8, sem: 1, neto: 140000 }),
  pa('pagar: por banco con recibo nuevo', { empId: 8, medio: 'banco', monto: 150000 }),
  rb('borrar recibo: con pagos por banco', { empId: 2 }),
  rb('borrar recibo: no existe', { empId: 1 }),
  rb('borrar recibo: empleado inexistente', { empId: 999 }),
  rb('borrar recibo: bien', { empId: 10 }),
  rb('borrar recibo: otro semestre', { empId: 8, sem: '1' }),
  ag('guardar: no corresponde con pagos por banco', { empId: 2, corresponde: 0, monto: 123000, cuotas: [c('2026-12-18', 61500), c('2027-01-10', 61500)] }),

  // creado: la hora de alta de cada pago (cada base pone la suya)
  { nombre: 'list al final', accion: 'list', ignorar: ['creado', 'cerrado'] },
  { nombre: 'registro', accion: 'registro', body: { desde: '2026-01-01', hasta: '2037-12-31' }, ignorar: ['fecha'] },   // la hora de cada cambio
];
