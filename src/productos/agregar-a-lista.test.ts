/* Agregar productos a una lista de a muchos (15/12/2026, la «venta de a 3»). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planAgregarALista, type ProductoParaAgregar } from './agregar-a-lista';

const prod = (o: Partial<ProductoParaAgregar> = {}): ProductoParaAgregar => ({
  id: 1, nombre: 'Coca 500', marca: 'Coca-Cola', tipo: 'unidad', costoPrecio: 1000,
  opts: { iva: 21, redondeo: 0 }, mostrador: 1694, actual: null, ...o,
});

test('nuevo: precio = costo × (1+markup) con IVA, más barato que el mostrador', () => {
  const [f] = planAgregarALista([prod()], { markup: 25, pisar: false });
  assert.equal(f.estado, 'nuevo');
  assert.equal(f.precio, 1512.5); // 1000 × 1,25 × 1,21
  assert.equal(f.noConviene, false);
});

test('redondeo de góndola del producto', () => {
  const [f] = planAgregarALista([prod({ opts: { iva: 21, redondeo: 10 } })], { markup: 25, pisar: false });
  assert.equal(f.precio, 1510);
});

test('ya está en la lista: sin pisar queda; pisando se actualiza', () => {
  const actual = { id: 9, modoPrecio: 'markup', markup: 30, precioFijo: 0, unidadesMinimas: 3, precioFinal: 1573 };
  assert.equal(planAgregarALista([prod({ actual })], { markup: 25, pisar: false })[0].estado, 'ya-esta');
  const [f] = planAgregarALista([prod({ actual })], { markup: 25, pisar: true });
  assert.equal(f.estado, 'actualiza');
  assert.equal(f.precio, 1512.5);
});

test('granel y sin costo no entran', () => {
  const plan = planAgregarALista([prod({ tipo: 'granel' }), prod({ id: 2, costoPrecio: 0 })], { markup: 25, pisar: true });
  assert.deepEqual(plan.map((f) => f.estado), ['granel', 'sin-costo']);
  assert.deepEqual(plan.map((f) => f.precio), [null, null]);
});

test('igual o más caro que el mostrador: se avisa (en la caja nunca calificaría)', () => {
  assert.equal(planAgregarALista([prod({ mostrador: 1512.5 })], { markup: 25, pisar: false })[0].noConviene, true);
  assert.equal(planAgregarALista([prod({ mostrador: null })], { markup: 25, pisar: false })[0].noConviene, false);
});

test('sin precio de góndola no entra: la caja tomaría la lista nueva como mostrador', () => {
  const [f] = planAgregarALista([prod({ mostrador: null })], { markup: 25, pisar: false });
  assert.equal(f.estado, 'sin-base');
  assert.equal(f.precio, null);
  assert.equal(planAgregarALista([prod({ mostrador: null, actual: { modoPrecio: 'markup', markup: 10, precioFijo: 0, unidadesMinimas: 3, precioFinal: 1000 } })], { markup: 25, pisar: true })[0].estado, 'sin-base');
});
