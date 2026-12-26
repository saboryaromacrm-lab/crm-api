import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kilosDelPapel } from './kilos-papel';

test('los gramos cargados como kilos se pasan a kilos (factura Paladini 437596)', () => {
  assert.equal(kilosDelPapel(12000, 12), 12);
  assert.equal(kilosDelPapel(3200, 3), 3.2);
  assert.equal(kilosDelPapel(7300, 6), 7.3);
});

test('los kilos bien cargados no se tocan', () => {
  assert.equal(kilosDelPapel(20.14, 1), 20.14);
  assert.equal(kilosDelPapel(3.7, 3), 3.7);
  assert.equal(kilosDelPapel(500, 20), 500);
  assert.equal(kilosDelPapel(0, 3), null);
  assert.equal(kilosDelPapel(undefined, 3), null);
});
