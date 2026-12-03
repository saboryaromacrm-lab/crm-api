import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aumentoDeCostos, cadaCuantosDias, concentracion, costoPromedio, esSinFactura, nombrePapel, partePct, variacionPct } from './compras';

test('el aumento de costos: lo pagado contra las mismas unidades al costo anterior', () => {
  const antes = [
    { productoId: 1, proveedorId: 9, unidades: 10, neto: 1000 }, // $100
    { productoId: 2, proveedorId: 9, unidades: 4, neto: 200 }, // $50
  ];
  const ahora = [
    { productoId: 1, proveedorId: 9, unidades: 20, neto: 2400 }, // $120 (+20 %)
    { productoId: 2, proveedorId: 9, unidades: 10, neto: 500 }, // $50 (igual)
    { productoId: 3, proveedorId: 9, unidades: 5, neto: 100 }, // nuevo: no se compara
  ];
  const a = aumentoDeCostos(ahora, antes);
  // 2900 pagados contra 20×100 + 10×50 = 2500 → +16 %
  assert.equal(a.variacion, 16);
  assert.equal(a.diferencia, 400);
  assert.equal(a.comparados, 2);
  assert.equal(a.cobertura, r(2900 / 3000 * 100));
});

test('el aumento junta las filas de un mismo producto (varios proveedores) y saltea las que no tienen unidades', () => {
  const antes = [{ productoId: 1, proveedorId: 1, unidades: 10, neto: 1000 }];
  const ahora = [
    { productoId: 1, proveedorId: 1, unidades: 5, neto: 550 },
    { productoId: 1, proveedorId: 2, unidades: 5, neto: 550 },
    { productoId: 2, proveedorId: 2, unidades: 0, neto: 300 },
  ];
  assert.equal(aumentoDeCostos(ahora, antes).variacion, 10);
  assert.equal(aumentoDeCostos([], antes).variacion, null);
  assert.equal(costoPromedio(100, 0), null);
  assert.equal(costoPromedio(0, 3), null);
});

test('el papel: con o sin factura y su nombre', () => {
  assert.equal(esSinFactura('liquidacion', 'X'), true);
  assert.equal(esSinFactura('factura', 'X'), true);
  assert.equal(esSinFactura('factura', 'A'), false);
  assert.equal(esSinFactura('nota_credito', 'A'), false);
  assert.equal(nombrePapel('nota_credito', 'A'), 'Nota de crédito A');
  assert.equal(nombrePapel('liquidacion', 'X'), 'Liquidación X');
});

test('concentración, partes, variaciones y frecuencia', () => {
  assert.equal(concentracion([50, 20, 10, 10, 5, 5]), 95);
  assert.equal(concentracion([10, -5, 0]), 100);
  assert.equal(concentracion([]), null);
  assert.equal(partePct(25, 200), 12.5);
  assert.equal(partePct(1, 0), null);
  assert.equal(variacionPct(120, 100), 20);
  assert.equal(variacionPct(5, 0), null);
  assert.equal(cadaCuantosDias(3, 30), 10);
  assert.equal(cadaCuantosDias(1, 30), null);
});

function r(n: number) { return Math.round(n * 100) / 100; }
