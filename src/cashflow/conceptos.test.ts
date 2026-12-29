import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exigirProveedor } from './conceptos';

const c = (nombre: string, aplicaProveedor = true, tipo = 'egreso') => ({ nombre, tipo, aplicaProveedor });

test('un pago a proveedor suelto no entra, ni diciendo que es a mi cuenta', () => {
  assert.throws(() => exigirProveedor(c('Pago proveedor'), undefined), /elegí a cuál/);
  assert.throws(() => exigirProveedor(c('Pago proveedor'), true), /elegí a cuál/);
});

test('un depósito pide decir a quién fue', () => {
  assert.throws(() => exigirProveedor(c('Depósito en el banco'), undefined), /a un proveedor o a una cuenta nuestra/);
  assert.throws(() => exigirProveedor(c('DEPOSITO banco'), false), /a un proveedor o a una cuenta nuestra/);
  assert.doesNotThrow(() => exigirProveedor(c('Depósito en el banco'), true));
});

test('los demás conceptos siguen igual', () => {
  assert.doesNotThrow(() => exigirProveedor(c('Otro egreso', false), undefined));
  assert.doesNotThrow(() => exigirProveedor(c('Depósito', false), undefined));
  assert.doesNotThrow(() => exigirProveedor(c('Otro ingreso', false, 'ingreso'), undefined));
});
