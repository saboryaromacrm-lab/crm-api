import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decidirCuenta, negocioDelMedio } from './cuentas-propias';

/* Como en producción (10/12/2026): «saboryaroma» es de Sabor y Aroma; «coffit» y «cafefit. maca», de Coffit. */
const sya = { id: 1, nombre: 'saboryaroma', activa: true, negocio: 'sya' };
const coffit = { id: 2, nombre: 'coffit', activa: true, negocio: 'coffit' };
const cafefit = { id: 3, nombre: 'cafefit. maca', activa: true, negocio: 'coffit' };
const base = { hayDelNegocio: true, exigir: true };

test('qué negocio pide cada medio', () => {
  assert.equal(negocioDelMedio('transferencia'), 'sya');
  assert.equal(negocioDelMedio('pago_coffit'), 'coffit');
  // Efectivo por transferencia: es efectivo nuestro, no sale de una cuenta.
  assert.equal(negocioDelMedio('transferencia', 'Juan'), null);
  for (const m of ['efectivo', 'deposito', 'echeq', 'cheque', 'qr']) assert.equal(negocioDelMedio(m), null);
});

test('una transferencia de Sabor y Aroma sale de su cuenta, nunca de una de Coffit', () => {
  assert.deepEqual(decidirCuenta({ ...base, negocio: 'sya', elegida: { cuentaPropiaId: 1 }, fila: sya }), { cuentaPropiaId: 1, cuentaAMano: null });
  assert.throws(() => decidirCuenta({ ...base, negocio: 'sya', elegida: { cuentaPropiaId: 2 }, fila: coffit }), /«coffit» es una cuenta de Coffit.*Lo pagó Coffit/);
  assert.throws(() => decidirCuenta({ ...base, negocio: 'sya', elegida: { cuentaPropiaId: 3 }, fila: cafefit }), /«cafefit\. maca» es una cuenta de Coffit/);
});

test('lo que paga Coffit sale de una cuenta de Coffit, nunca de la de Sabor y Aroma', () => {
  assert.deepEqual(decidirCuenta({ ...base, negocio: 'coffit', elegida: { cuentaPropiaId: 3 }, fila: cafefit }), { cuentaPropiaId: 3, cuentaAMano: null });
  assert.throws(() => decidirCuenta({ ...base, negocio: 'coffit', elegida: { cuentaPropiaId: 1 }, fila: sya }), /«saboryaroma» es una cuenta de Sabor y Aroma.*pago tuyo/);
});

test('con cuentas de ese negocio, decir de cuál es obligatorio; a mano también vale', () => {
  assert.throws(() => decidirCuenta({ ...base, negocio: 'sya', elegida: {}, fila: null }), /cuenta tuya/);
  assert.throws(() => decidirCuenta({ ...base, negocio: 'coffit', elegida: {}, fila: null }), /cuenta de Coffit/);
  assert.deepEqual(decidirCuenta({ ...base, negocio: 'coffit', elegida: { cuentaAMano: '  banco  de   Ceci ' }, fila: null }), { cuentaPropiaId: null, cuentaAMano: 'banco de Ceci' });
  assert.throws(() => decidirCuenta({ ...base, negocio: 'coffit', elegida: { cuentaAMano: ' ' }, fila: null }), /cuenta de Coffit/);
  // Sin cuentas de ese negocio cargadas, no se pide nada.
  assert.deepEqual(decidirCuenta({ ...base, hayDelNegocio: false, negocio: 'coffit', elegida: {}, fila: null }), { cuentaPropiaId: null, cuentaAMano: null });
  // Al modificar un pago de Coffit viejo (sin cuenta), no se exige.
  assert.deepEqual(decidirCuenta({ ...base, exigir: false, negocio: 'coffit', elegida: {}, fila: null }), { cuentaPropiaId: null, cuentaAMano: null });
});

test('cuenta inexistente o desactivada', () => {
  assert.throws(() => decidirCuenta({ ...base, negocio: 'sya', elegida: { cuentaPropiaId: 9 }, fila: null }), /no existe o está desactivada/);
  assert.throws(() => decidirCuenta({ ...base, negocio: 'sya', elegida: { cuentaPropiaId: 1 }, fila: { ...sya, activa: false } }), /desactivada/);
});

test('al modificar, la cuenta que el pago ya tenía no traba corregir el papel', () => {
  // El pago #257 salió como transferencia de Sabor y Aroma desde «cafefit. maca»: cambiarle la referencia no se frena.
  assert.deepEqual(decidirCuenta({ ...base, negocio: 'sya', elegida: { cuentaPropiaId: 3 }, fila: cafefit, tolerar: [3] }), { cuentaPropiaId: 3, cuentaAMano: null });
  assert.deepEqual(decidirCuenta({ ...base, negocio: 'sya', elegida: { cuentaPropiaId: 1 }, fila: { ...sya, activa: false }, tolerar: [1] }), { cuentaPropiaId: 1, cuentaAMano: null });
  // Pero pasarlo a OTRA cuenta de Coffit, no.
  assert.throws(() => decidirCuenta({ ...base, negocio: 'sya', elegida: { cuentaPropiaId: 2 }, fila: coffit, tolerar: [3] }), /cuenta de Coffit/);
});
