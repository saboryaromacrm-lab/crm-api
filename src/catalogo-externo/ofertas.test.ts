/*
 * Ofertas vigentes para apps externas: qué se muestra, a qué productos llega y
 * qué se cuenta de las de vencimiento. Fechas armadas a mano alrededor de «ahora».
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { armarOfertasExternas, cartelOferta, valeHoy } from './ofertas';

const ahora = new Date('2026-12-03T15:00:00-03:00'); // jueves
const ayer = new Date('2026-12-02T00:00:00-03:00');
const manana = new Date('2026-12-04T23:59:00-03:00');

const prods = [
  { id: 1, marcaId: 10, categoriaId: 100, etiquetas: [7] },
  { id: 2, marcaId: 10, categoriaId: 200, etiquetas: [] },
  { id: 3, marcaId: 20, categoriaId: 100, etiquetas: [], estado: 'archivado' },
  { id: 4, marcaId: null, categoriaId: 300, etiquetas: [] }, // granel
];
const pres = [{ id: 40, productoId: 4 }, { id: 41, productoId: 4 }];
const of = (o: any) => ({
  id: 1, nombre: 'Oferta', tipo: 'porcentaje', porcentaje: 25, precio: 0, lleva: 0, paga: 0,
  desde: ayer, hasta: manana, dias: '', sucursales: '', listas: '', activa: true, porVencer: false,
  incluyeFraccionados: false, alcances: [], componentes: [], ...o,
});

test('cartel igual al del panel', () => {
  assert.equal(cartelOferta(of({})), '25% OFF');
  assert.equal(cartelOferta(of({ tipo: 'nxm', lleva: 3, paga: 2 })), '3×2');
  assert.equal(cartelOferta(of({ tipo: 'segunda_unidad', porcentaje: 50 })), '2ª unidad 50% OFF');
  assert.equal(cartelOferta(of({ tipo: 'precio_fijo', precio: 990 })), 'Precio especial');
});

test('solo vigentes, sin combos ni ticket, y con algún producto', () => {
  const r = armarOfertasExternas([
    of({ id: 1, alcances: [{ tipo: 'producto', refId: 1 }] }),
    of({ id: 2, activa: false, alcances: [{ tipo: 'producto', refId: 1 }] }),
    of({ id: 3, desde: manana, alcances: [{ tipo: 'producto', refId: 1 }] }),
    of({ id: 4, hasta: ayer, alcances: [{ tipo: 'producto', refId: 1 }] }),
    of({ id: 5, tipo: 'combo', componentes: [{ productoId: 1, cantidad: 1 }] }),
    of({ id: 6, tipo: 'ticket', porcentaje: 10 }),
    of({ id: 7, alcances: [{ tipo: 'producto', refId: 999 }] }),
    of({ id: 8, desde: null, hasta: null, alcances: [{ tipo: 'producto', refId: 2 }] }),
  ], prods, pres, [], ahora);
  assert.deepEqual(r.map((o) => o.id), [1, 8]);
  assert.equal(r[1].desde, null);
});

test('alcance por marca, categoría y etiqueta, uno por uno y sin archivados', () => {
  const [m] = armarOfertasExternas([of({ alcances: [{ tipo: 'marca', refId: 10 }] })], prods, pres, [], ahora);
  assert.deepEqual(m.productos, [{ productoId: 1, presentacionId: null }, { productoId: 2, presentacionId: null }]);
  const [c] = armarOfertasExternas([of({ alcances: [{ tipo: 'categoria', refId: 100 }] })], prods, pres, [], ahora);
  assert.deepEqual(c.productos.map((p) => p.productoId), [1]); // el 3 está archivado
  const [e] = armarOfertasExternas([of({ alcances: [{ tipo: 'etiqueta', refId: 7 }] })], prods, pres, [], ahora);
  assert.deepEqual(e.productos.map((p) => p.productoId), [1]);
});

test('fraccionados: solo con el tilde, o por presentación', () => {
  const [sin] = armarOfertasExternas([of({ alcances: [{ tipo: 'producto', refId: 4 }] })], prods, pres, [], ahora);
  assert.deepEqual(sin.productos, [{ productoId: 4, presentacionId: null }]);
  const [con] = armarOfertasExternas([of({ incluyeFraccionados: true, alcances: [{ tipo: 'producto', refId: 4 }] })], prods, pres, [], ahora);
  assert.deepEqual(con.productos.map((p) => p.presentacionId), [null, 40, 41]);
  const [una] = armarOfertasExternas([of({ alcances: [{ tipo: 'presentacion', refId: 41 }] })], prods, pres, [], ahora);
  assert.deepEqual(una.productos, [{ productoId: 4, presentacionId: 41 }]);
});

test('días, sucursales y listas', () => {
  assert.equal(valeHoy('', ahora), true);
  assert.equal(valeHoy('0001000', ahora), true); // jueves
  assert.equal(valeHoy('0000011', ahora), false);
  const [o] = armarOfertasExternas([of({ dias: '0000011', sucursales: '1, 5', listas: '3', alcances: [{ tipo: 'producto', refId: 1 }] })], prods, pres, [], ahora);
  assert.equal(o.hoy, false);
  assert.deepEqual(o.sucursales, [1, 5]);
  assert.deepEqual(o.listas, [3]);
});

test('medios de pago: solo efectivo, con su texto; sin medios, cualquiera', () => {
  const [o, t] = armarOfertasExternas([
    of({ id: 1, mediosPago: 'efectivo', alcances: [{ tipo: 'producto', refId: 1 }] }),
    of({ id: 2, mediosPago: 'transferencia,efectivo,raro', alcances: [{ tipo: 'producto', refId: 2 }] }),
  ], prods, pres, [], ahora);
  assert.deepEqual([o.mediosPago, o.medios], [['efectivo'], 'efectivo']);
  assert.deepEqual([t.mediosPago, t.medios], [['efectivo', 'transferencia'], 'efectivo o transferencia']);
  const [c] = armarOfertasExternas([of({ alcances: [{ tipo: 'producto', refId: 1 }] })], prods, pres, [], ahora);
  assert.deepEqual([c.mediosPago, c.medios], [[], '']);
});

test('vencimiento: sus registros sin procesar, el que vence antes primero', () => {
  const venc = [
    { ofertaId: 9, productoId: 2, presentacionId: null, sucursalId: 5, fechaVencimiento: '2026-12-20', cantidad: 4, procesado: false },
    { ofertaId: 9, productoId: 2, presentacionId: null, sucursalId: 1, fechaVencimiento: '2026-12-10', cantidad: 2.5, procesado: false },
    { ofertaId: 9, productoId: 2, presentacionId: null, sucursalId: 1, fechaVencimiento: '2026-11-30', cantidad: 1, procesado: true },
    { ofertaId: 8, productoId: 1, presentacionId: null, sucursalId: 1, fechaVencimiento: '2026-12-05', cantidad: 1, procesado: false },
  ];
  const r = armarOfertasExternas([
    of({ id: 9, porVencer: true, alcances: [{ tipo: 'producto', refId: 2 }] }),
    of({ id: 8, alcances: [{ tipo: 'producto', refId: 1 }] }), // no es de vencimiento: no los lleva
  ], prods, pres, venc, ahora);
  assert.deepEqual(r.find((o) => o.id === 9)!.vencimientos, [
    { productoId: 2, presentacionId: null, sucursalId: 1, fecha: '2026-12-10', cantidad: 2.5 },
    { productoId: 2, presentacionId: null, sucursalId: 5, fecha: '2026-12-20', cantidad: 4 },
  ]);
  assert.deepEqual(r.find((o) => o.id === 8)!.vencimientos, []);
  assert.equal(r.find((o) => o.id === 9)!.porVencer, true);
});
