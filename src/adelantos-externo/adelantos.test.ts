import test from 'node:test';
import assert from 'node:assert/strict';
import { esConceptoAdelanto, esConceptoSueldo } from '../cashflow/conceptos';
import { empleadoDelMovimiento, queSePaga } from '../personal/personal';
import { armarRespuesta, detalleDeMotivo, rangoPedido, type Adelanto } from './adelantos';

test('concepto de adelanto: egreso que dice «adelanto», sin importar tildes ni mayúsculas', () => {
  assert.ok(esConceptoAdelanto({ nombre: 'Adelantos sueldos', tipo: 'egreso' }));
  assert.ok(esConceptoAdelanto({ nombre: 'ADELANTO aguinaldo', tipo: 'egreso' }));
  assert.ok(!esConceptoAdelanto({ nombre: 'Adelantos sueldos', tipo: 'ingreso' }));
  assert.ok(!esConceptoAdelanto({ nombre: 'Sueldos', tipo: 'egreso' }));
});

test('concepto de pago de sueldo: egreso que dice «sueldo» y no es un adelanto', () => {
  assert.ok(esConceptoSueldo({ nombre: 'Sueldos', tipo: 'egreso' }));
  assert.ok(esConceptoSueldo({ nombre: 'Pago de SUELDO', tipo: 'egreso' }));
  assert.ok(!esConceptoSueldo({ nombre: 'Adelantos sueldos', tipo: 'egreso' }));
  assert.ok(!esConceptoSueldo({ nombre: 'Sueldos', tipo: 'ingreso' }));
});

test('pago de sueldo: pide el empleado y el mes (hasta el actual); el mes va al detalle', async () => {
  const db = { execute: async () => ({ rows: [{ id: 7, nombre: 'Karen', usuario_id: null }] }) } as any;
  const sueldos = { nombre: 'Sueldos', tipo: 'egreso' };
  assert.deepEqual(await empleadoDelMovimiento(db, sueldos, 7, 'en mano', '2026-11'),
    { personalId: 7, detalle: 'Karen · sueldo de noviembre 2026 · en mano', sueldoMes: '2026-11' });
  await assert.rejects(empleadoDelMovimiento(db, sueldos, 7, '', undefined), /qué se paga/);
  await assert.rejects(empleadoDelMovimiento(db, sueldos, 7, '', '2026-13'), /qué se paga/);
  await assert.rejects(empleadoDelMovimiento(db, sueldos, 7, '', '2999-01'), /qué se paga/);
  await assert.rejects(empleadoDelMovimiento(db, sueldos, null, '', '2026-11'), /a qué empleado se le pagó/);
  assert.deepEqual(await empleadoDelMovimiento(db, { nombre: 'Adelantos sueldos', tipo: 'egreso' }, 7, '', '2026-11'),
    { personalId: 7, detalle: 'Karen', sueldoMes: null }, 'el adelanto no lleva mes');
  assert.deepEqual(await empleadoDelMovimiento(db, { nombre: 'Luz', tipo: 'egreso' }, 7, 'x', '2026-11'), { personalId: null, detalle: 'x', sueldoMes: null });
});

test('aguinaldo desde la caja (10/12/2026): el semestre, desde su mes de pago', () => {
  assert.equal(queSePaga('2026-A2', '2026-12'), 'aguinaldo 2º semestre 2026');
  assert.equal(queSePaga('2026-A2', '2026-11'), null, 'el 2º semestre se paga desde diciembre');
  assert.equal(queSePaga('2027-A1', '2027-06'), 'aguinaldo 1º semestre 2027');
  assert.equal(queSePaga('2027-A1', '2027-05'), null);
  assert.equal(queSePaga('2026-A2', '2027-01'), 'aguinaldo 2º semestre 2026', 'pagado tarde');
  assert.equal(queSePaga('2026-A3', '2026-12'), null);
  assert.equal(queSePaga('2026-11', '2026-12'), 'sueldo de noviembre 2026');
  assert.equal(queSePaga('2027-01', '2026-12'), null);
});

test('el período: sin fechas el mes en curso; mal o al revés, error', () => {
  assert.deepEqual(rangoPedido({}, '2026-11-06'), { desde: '2026-11-01', hasta: '2026-11-06' });
  assert.deepEqual(rangoPedido({ desde: '2026-10-01', hasta: '2026-10-31' }, '2026-11-06'), { desde: '2026-10-01', hasta: '2026-10-31' });
  assert.deepEqual(rangoPedido({ hasta: '2026-10-15' }, '2026-11-06'), { desde: '2026-10-01', hasta: '2026-10-15' });
  assert.ok('error' in rangoPedido({ desde: '2026-13-01' }, '2026-11-06'));
  assert.ok('error' in rangoPedido({ desde: '2026-02-30' }, '2026-11-06'));
  assert.ok('error' in rangoPedido({ desde: '2026-11-05', hasta: '2026-11-01' }, '2026-11-06'));
});

test('el detalle de la caja del local sale del texto «concepto · detalle»', () => {
  assert.equal(detalleDeMotivo('Adelantos sueldos · Juan Pérez', 'Adelantos sueldos'), 'Juan Pérez');
  assert.equal(detalleDeMotivo('Adelantos sueldos', 'Adelantos sueldos'), '');
  assert.equal(detalleDeMotivo('Adelanto · Ana · semana 2', 'Adelantos sueldos'), 'Ana · semana 2', 'concepto renombrado después');
});

const a = (p: Partial<Adelanto>): Adelanto => ({
  id: 'x', origen: 'cashflow', movimientoId: 1, fecha: '2026-11-01T12:00:00.000Z', dia: '2026-11-01', importe: 0, detalle: '',
  concepto: 'Adelantos sueldos', lugar: '', sucursalId: null, turnoCajaId: null, cargadoPor: '', anulado: false, anuladoEn: null, anuladoMotivo: null, empleado: null, ...p,
});

test('la respuesta: del más viejo al más nuevo, el total sin los anulados', () => {
  const r = armarRespuesta([
    a({ id: 'caja-2', fecha: '2026-11-03T12:00:00.000Z', importe: 50000 }),
    a({ id: 'cashflow-1', fecha: '2026-11-02T12:00:00.000Z', importe: 100000.5 }),
    a({ id: 'cashflow-9', fecha: '2026-11-04T12:00:00.000Z', importe: 70000, anulado: true }),
  ], { desde: '2026-11-01', hasta: '2026-11-06' }, [], 'ahora');
  assert.deepEqual(r.adelantos.map((x) => x.id), ['cashflow-1', 'caja-2', 'cashflow-9']);
  assert.equal(r.total, 150000.5);
  assert.equal(r.cantidad, 2);
  assert.equal(r.anulados, 1);
});
