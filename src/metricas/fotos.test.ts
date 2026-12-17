/**
 * Stock promedio por proveedor (17/12/2026): la cuenta pura, sin base.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promediosDeStock } from './fotos';

const prov = new Map([[1, 10], [2, 10], [3, 20]]);
const provDe = (id: number) => prov.get(id) ?? null;

test('stock promedio: la plata de cada noche dividida por las noches, no (inicial + final) ÷ 2', () => {
  // 30 noches: el producto 1 entra de golpe ($ 300.000) y se vacía de a poco; 0 la primera y la última noche.
  let suma = 0;
  for (let d = 0; d < 30; d++) suma += d === 0 || d === 29 ? 0 : 300_000 * (1 - (d - 1) / 28);
  const r = promediosDeStock(new Map([[1, suma]]), 30, new Map([[1, { costo: 300_000, ventaNeta: 450_000, ventaCosteada: 450_000 }]]), provDe, 30);
  const p = r.proveedores.find((x) => x.proveedorId === 10)!;
  assert.ok(p.promedio > 140_000, `el promedio real ronda la mitad de la entrega (${p.promedio}); con las puntas daría 0`);
  assert.equal(p.costoVendido, 300_000);
  assert.equal(p.rotacion, Math.round((300_000 / p.promedio) * 100) / 100);
  assert.equal(p.diasCobertura, Math.round(p.promedio / (300_000 / 30)));
});

test('stock promedio: suma por proveedor, estima el costo de lo vendido sin costo y separa a los sin proveedor', () => {
  const fotos = new Map([[1, 100_000 * 10], [2, 50_000 * 10], [3, 200_000 * 10], [9, 10_000 * 10]]);
  const ventas = new Map([
    // vendió $ 200.000, de los que $ 100.000 tenían costo ($ 60.000): se estiman $ 120.000.
    [1, { costo: 60_000, ventaNeta: 200_000, ventaCosteada: 100_000 }],
    // sin ningún renglón costeado: no se inventa.
    [2, { costo: 0, ventaNeta: 50_000, ventaCosteada: 0 }],
  ]);
  const r = promediosDeStock(fotos, 10, ventas, provDe, 30);
  const p10 = r.proveedores.find((x) => x.proveedorId === 10)!;
  assert.deepEqual(p10, { proveedorId: 10, promedio: 150_000, costoVendido: 120_000, rotacion: 0.8, diasCobertura: 38 });
  const p20 = r.proveedores.find((x) => x.proveedorId === 20)!;
  assert.equal(p20.rotacion, 0);
  assert.equal(p20.diasCobertura, null, 'sin ventas no hay cobertura que calcular');
  assert.equal(r.proveedores.find((x) => x.proveedorId === null)!.promedio, 10_000);
  assert.equal(r.total.promedio, 360_000);
  assert.equal(r.proveedores[0].proveedorId, 20, 'de mayor a menor stock');
});

test('stock promedio: sin fotos no hay promedio (no se divide por cero)', () => {
  const r = promediosDeStock(new Map(), 0, new Map(), provDe, 30);
  assert.deepEqual(r.total, { promedio: 0, costoVendido: 0, rotacion: null, diasCobertura: null });
});
