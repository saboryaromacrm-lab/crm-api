import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorDeVuelto, motivoVuelto, transferidoDe, vueltoDe } from './vuelto';

test('vuelto y transferido: el caso de la venta 8328', () => {
  const p = { medio: 'transferencia_proveedor', importe: 72329, vuelto: 15132 };
  assert.equal(vueltoDe(p), 15132);
  assert.equal(transferidoDe(p), 87461);
  assert.equal(vueltoDe({ vuelto: undefined }), 0);
  assert.equal(vueltoDe({ vuelto: -5 }), 0);
  assert.equal(transferidoDe({ importe: 100.1, vuelto: 0.205 }), 100.31);
});

test('sin vuelto no hay nada que validar', () => {
  assert.equal(errorDeVuelto([{ medio: 'efectivo', importe: 100 }, { medio: 'tarjeta_debito', importe: 50, vuelto: 0 }], 'contado'), null);
});

test('el vuelto es solo de una transferencia', () => {
  assert.equal(errorDeVuelto([{ medio: 'transferencia', importe: 100, vuelto: 20 }], 'contado'), null);
  assert.equal(errorDeVuelto([{ medio: 'transferencia_proveedor', importe: 100, vuelto: 20 }], 'contado'), null);
  assert.match(errorDeVuelto([{ medio: 'tarjeta_debito', importe: 100, vuelto: 20 }], 'contado', () => 'Débito')!, /solo para una transferencia: «Débito»/);
  assert.match(errorDeVuelto([{ medio: 'qr', importe: 100, vuelto: 20 }], 'contado')!, /solo para una transferencia/);
  assert.match(errorDeVuelto([{ medio: 'efectivo', importe: 100, vuelto: 20 }], 'contado')!, /solo para una transferencia/);
});

test('al contado y en un renglón que paga algo', () => {
  assert.match(errorDeVuelto([{ medio: 'transferencia', importe: 100, vuelto: 20 }], 'cuenta_corriente')!, /al contado/);
  assert.match(errorDeVuelto([{ medio: 'transferencia', importe: 0, vuelto: 20 }], 'contado')!, /renglón de la transferencia que paga la venta/);
});

test('el motivo del egreso dice todo', () => {
  assert.equal(
    motivoVuelto('Venta 0001-00008328', 'Consumidor Final', 72329, 15132),
    'Vuelto de una transferencia · Venta 0001-00008328 · Consumidor Final · transfirió $87.461,00 por $72.329,00',
  );
  assert.equal(motivoVuelto('Venta 0001-00000001', '  ', 10, 5), 'Vuelto de una transferencia · Venta 0001-00000001 · transfirió $15,00 por $10,00');
  assert.ok(!motivoVuelto('Venta X', 'Y', 1, 1).startsWith('Devolución '), 'no puede caer en la clase «devolución» de la caja');
});
