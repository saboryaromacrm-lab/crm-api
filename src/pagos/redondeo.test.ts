import test from 'node:test';
import assert from 'node:assert/strict';
import { esRestoChico, restoRedondeo } from './redondeo';

test('menos de $10 de una factura ya pagada se redondea', () => {
  assert.equal(restoRedondeo(787561.2, 787561), 0.2);
  assert.equal(restoRedondeo(1000, 990.01), 9.99);
});

test('$10 o más se sigue debiendo', () => {
  assert.equal(restoRedondeo(1000, 990), 0);
  assert.equal(restoRedondeo(1000, 500), 0);
});

test('sin ningún pago no hay nada que redondear, ni con la factura saldada o pagada de más', () => {
  assert.equal(restoRedondeo(5, 0), 0);
  assert.equal(restoRedondeo(1000, 1000), 0);
  assert.equal(restoRedondeo(1000, 1005), 0);
});

test('la cuota que es solo el resto no arma nada; la factura entera chica, sí', () => {
  assert.equal(esRestoChico(0.2, 787561.2), true);
  assert.equal(esRestoChico(10, 787561.2), false);
  assert.equal(esRestoChico(8, 8), false);
});
