/*
 * Ventas de una lista (18/12/2026): el período anterior contra el que se compara la participación.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { periodoAnterior } from './lista';

test('periodoAnterior: mismo largo, pegado antes del pedido', () => {
  assert.deepEqual(periodoAnterior('2026-12-01', '2026-12-18'), { desde: '2026-11-13', hasta: '2026-11-30' });
  assert.deepEqual(periodoAnterior('2026-12-18', '2026-12-18'), { desde: '2026-12-17', hasta: '2026-12-17' });
  assert.deepEqual(periodoAnterior('2026-03-01', '2026-03-31'), { desde: '2026-01-29', hasta: '2026-02-28' });
});
