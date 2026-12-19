/*
 * El flete de lo de Coffit (18/12/2026): su parte por neto y el % de la entrega.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parteDelFlete, pctFlete } from './fletes';

test('parteDelFlete: toda la entrega de Coffit paga el flete entero; mezclada, por lo que vale', () => {
  assert.equal(parteDelFlete(32000, 555421, 555421), 32000);
  assert.equal(parteDelFlete(80800, 211910, 1945966), 8798.88);
  assert.equal(parteDelFlete(0, 100, 100), 0);
  assert.equal(parteDelFlete(1000, 100, 0), 0);
  assert.equal(parteDelFlete(1000, 150, 100), 1000, 'nunca más que el flete');
});

test('pctFlete: flete con IVA sobre la entrega con IVA', () => {
  assert.equal(pctFlete(32000, 672059.41), 4.76);
  assert.equal(pctFlete(0, 100), null);
  assert.equal(pctFlete(100, 0), null);
});
