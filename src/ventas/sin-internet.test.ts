import { test } from 'node:test';
import assert from 'node:assert/strict';
import { momentoDeVenta, textoSinInternet } from './sin-internet';

const ahora = new Date('2026-12-29T18:00:00Z'); // 15:00 en Argentina
const haceUnaHora = new Date('2026-12-29T17:00:00Z');

test('el momento de la venta sale de hace cuánto fue', () => {
  assert.equal(momentoDeVenta(3600, ahora)?.toISOString(), '2026-12-29T17:00:00.000Z');
  assert.equal(momentoDeVenta(-300, ahora)?.getTime(), ahora.getTime(), 'nunca en el futuro');
});

test('una PC con la fecha mal no la manda a otro año: no se sabe', () => {
  for (const hace of [1e12, -86_400, NaN]) assert.equal(momentoDeVenta(hace, ahora), null);
});

test('el texto dice cuándo se vendió y cuándo se subió, en hora argentina', () => {
  const t = textoSinInternet({ momento: haceUnaHora, subida: ahora, offline: true, revisar: [] });
  assert.equal(t, 'Vendida sin internet el 29/12 14:00, subida el 29/12 15:00.');
});

test('la que se llevó el papel con código queda marcada aunque el corte haya sido de segundos; la reenviada, no', () => {
  const v = { momento: new Date(ahora.getTime() - 20_000), subida: ahora, revisar: [] };
  assert.equal(textoSinInternet({ ...v, offline: true }), 'Vendida sin internet el 29/12 14:59, subida el 29/12 15:00.');
  assert.equal(textoSinInternet({ ...v, offline: false }), '');
});

test('lo que hay que revisar queda escrito aunque se haya subido enseguida', () => {
  assert.equal(
    textoSinInternet({ momento: ahora, subida: ahora, offline: false, revisar: ['Yerba: cambió el precio.'] }),
    'Para revisar: Yerba: cambió el precio.',
  );
});
