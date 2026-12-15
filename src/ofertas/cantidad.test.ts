import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorUmbralCantidad, precioCantidad } from './cantidad';

const art = (minorista: number, mayorista: number | null, redondeo = 0) => ({
  iva: 21, redondeo, costoReal: 500, listaBaseId: 3,
  listas: [
    { listaId: 3, nombre: 'Minorista', modalidadId: 1, precio: minorista },
    ...(mayorista == null ? [] : [{ listaId: 1, nombre: 'Mayorista', modalidadId: 2, precio: mayorista }]),
  ],
});

test('el promedio cae a mitad de camino entre minorista y mayorista', () => {
  assert.deepEqual(precioCantidad({ porcentaje: 50 }, art(2000, 1500), 2), { minorista: 2000, mayorista: 1500, promo: 1750 });
  assert.equal(precioCantidad({ porcentaje: 25 }, art(2000, 1500), 2)!.promo, 1875);
  assert.equal(precioCantidad({ porcentaje: 100 }, art(2000, 1500), 2)!.promo, 1500);
});

test('redondeo de góndola si sigue entre los dos precios; si no, el exacto', () => {
  assert.equal(precioCantidad({ porcentaje: 50 }, art(2000, 1500, 100), 2)!.promo, 1800);   // 1750 → 1800
  assert.equal(precioCantidad({ porcentaje: 50 }, art(2000, 1950, 100), 2)!.promo, 1975);   // 2000 sería el minorista
});

test('precio a mano pisa al porcentaje; si no baja el minorista, no hay promo', () => {
  assert.equal(precioCantidad({ porcentaje: 50, precio: 1600 }, art(2000, 1500), 2)!.promo, 1600);
  assert.equal(precioCantidad({ precio: 2100 }, art(2000, 1500), 2)!.promo, null);
  assert.equal(precioCantidad({ precio: 1600 }, art(2000, null), 2)!.promo, 1600);   // a mano no necesita mayorista
});

test('sin precio mayorista (o más caro) no hay precio intermedio; sin minorista, nada', () => {
  assert.equal(precioCantidad({ porcentaje: 50 }, art(2000, null), 2)!.promo, null);
  assert.equal(precioCantidad({ porcentaje: 50 }, art(2000, 2100), 2)!.promo, null);
  assert.equal(precioCantidad({ porcentaje: 50 }, art(2000, 1500), null)!.promo, null);
  assert.equal(precioCantidad({ porcentaje: 50 }, undefined, 2), null);
});

test('el ticket tiene que llegar a la cantidad sumando todo el grupo', () => {
  const activas = new Map<number, any>([[7, { id: 7, tipo: 'cantidad', nombre: 'Coca 3+', lleva: 3,
    alcances: [{ tipo: 'producto', refId: 10 }, { tipo: 'producto', refId: 11 }] }]]);
  const r = (productoId: number, cantidad: number, ofertaId: number | null = 7) =>
    ({ productoId, presentacionId: null, cantidad, ofertaId, ofertaDescuento: ofertaId ? 50 : 0 });
  assert.equal(errorUmbralCantidad([r(10, 2), r(11, 1)], activas), null);
  assert.equal(errorUmbralCantidad([r(10, 2), r(11, 1, null)], activas), null);     // el otro sabor cuenta aunque no lleve la promo
  assert.match(errorUmbralCantidad([r(10, 2)], activas)!, /llevando 3 o más/);
  assert.match(errorUmbralCantidad([r(10, 2), r(99, 5, null)], activas)!, /hay 2/);  // otro producto no suma
});
