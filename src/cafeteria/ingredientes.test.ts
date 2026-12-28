/*
 * Coffit · el costo convertido de un ingrediente (0140) y la horma al peso (0250).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertir, renglonCoffitcost } from './ingredientes.module';

const horma = { contenido: 3500, contenidoUnidad: 'g', unidadCosto: 'kg' };

test('el envase configurado: la horma de 3,5 kg', () => {
  assert.equal(convertir(35000, 'entero', horma), 10000);
  assert.equal(convertir(35000, 'entero', { ...horma, unidadCosto: 'g' }), 10);
  assert.equal(convertir(35000, 'entero', { ...horma, unidadCosto: 'u' }), 35000);
});

test('al peso manda lo que pesó: 14,97 kg en 4 hormas (La Serenísima, 28/11/2026)', () => {
  // El renglón: $195.304,61 neto en 4 hormas, con 21 % de IVA; cada horma pesó 3,7425 kg.
  const porHorma = (195304.61 / 4) * 1.21;
  const real = convertir(porHorma, 'entero', horma, 14.97 / 4)!;
  assert.ok(Math.abs(real - 13046.40 * 1.21) < 0.01, `kilo real ${real}`); // $15.786,14/kg con IVA
  const delNombre = convertir(porHorma, 'entero', horma)!;
  assert.ok(Math.abs(delNombre / real - 14.97 / 14) < 1e-6); // con los 3,5 kg del nombre: 6,9 % de más
  // Por unidad o por docena, el peso no importa.
  assert.equal(convertir(porHorma, 'entero', { ...horma, unidadCosto: 'u' }, 3.7425), porHorma);
});

test('el envase que trae unidades: el maple de 30 huevos (15/12/2026)', () => {
  const maple = { contenido: 30, contenidoUnidad: 'u', unidadCosto: 'u' };
  assert.equal(convertir(9000, 'entero', maple), 300);                           // $9.000 el maple → $300 el huevo
  assert.equal(convertir(9000, 'entero', { ...maple, unidadCosto: 'doc' }), 3600); // la docena
  // Sin unidades en el envase, «por unidad» sigue siendo el envase entero.
  assert.equal(convertir(9000, 'entero', { contenido: null, contenidoUnidad: 'g', unidadCosto: 'u' }), 9000);
});

test('convertir: el lomo de Paladini — 3 piezas, 3,7 kg: el kilo sale del peso real, no del envase', () => {
  const ing = { contenido: 3700, contenidoUnidad: 'g', unidadCosto: 'kg' };
  /* $20.015,33 con IVA cada pieza. Sin los kilos, el envase de 3.700 g daba el kilo a $5.409. */
  assert.equal(convertir(20015.33, 'entero', ing), 5409.5486);
  assert.equal(Math.round(convertir(20015.33, 'entero', ing, 3.7 / 3)! * 100) / 100, 16228.65);
});

test('el renglón que viaja a Coffit: nombre de allá, costo, unidad y el proveedor del comprobante', () => {
  const f = { nombre: 'QUESO PATEGRAS MILKAUT', nombreCoffit: '', costoConvertido: 11500, unidadCosto: 'kg', comprobante: { proveedor: ' Lácteos Norte ' } };
  assert.deepEqual(renglonCoffitcost(f), { nombre: 'QUESO PATEGRAS MILKAUT', costo: 11500, unidad: 'kg', proveedor: 'Lácteos Norte' });
  assert.deepEqual(
    renglonCoffitcost({ ...f, nombreCoffit: 'Queso pategras', costoConvertido: 1150, unidadCosto: '100g', comprobante: { proveedor: '' } }),
    { nombre: 'Queso pategras', costo: 11.5, unidad: 'g' }, // sin proveedor no va el campo vacío
  );
});
