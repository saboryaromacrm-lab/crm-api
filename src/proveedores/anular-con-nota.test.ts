import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notaCubreVenta } from './cuentas-disponibles.module';

test('la nota cubre la venta solo por el total (centavo de tolerancia)', () => {
  assert.equal(notaCubreVenta(243100, 243100), true);
  assert.equal(notaCubreVenta(243100, 243099.995), true);
  assert.equal(notaCubreVenta(243100, 243000), false);
  assert.equal(notaCubreVenta(243100, 0), false);
  assert.equal(notaCubreVenta(0, 0), false);
});
