import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leerIngredientes, leerRespuesta } from './coffitcost-respuesta';

const real = JSON.stringify({
  success: true,
  data: {
    fecha: '2026-10-24', recibidos: 5,
    actualizados: [{ ingrediente_id: 107, nombre: 'Mayonesa natura', unidad: 'g', costo_anterior: 6.0346, costo_nuevo: 5.507 }],
    sin_cambios: ['Almendras', 'Cacao amargo'],
    mas_viejos: [],
    no_encontrados: ['LECHE FRANSAFE ENTERA MILKAUT'],
    ambiguos: [],
    unidad_incompatible: [{ nombre: 'Levadura seca sobre unidad', unidad_enviada: 'u', unidad_ingrediente: 'g' }],
    invalidos: [],
  },
});

test('leerRespuesta: separa actualizados, sin cambios y rechazados con su motivo', () => {
  const r = leerRespuesta(real);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.recibidos, 5);
  assert.equal(r.sinCambios, 2);
  assert.deepEqual(r.sinCambiosNombres, ['Almendras', 'Cacao amargo']);
  assert.deepEqual(r.actualizados, [{ nombre: 'Mayonesa natura', unidad: 'g', costoAnterior: 6.0346, costoNuevo: 5.507 }]);
  assert.equal(r.rechazados.length, 2);
  assert.deepEqual(r.rechazados.map((x) => [x.nombre, x.motivo]), [
    ['LECHE FRANSAFE ENTERA MILKAUT', 'no_encontrados'],
    ['Levadura seca sobre unidad', 'unidad_incompatible'],
  ]);
  assert.equal(r.rechazados[1].datos.unidad_enviada, 'u');
  assert.match(r.rechazados[1].detalle, /unidad enviada: u/);
});

test('leerRespuesta: una lista que no conocemos cuenta como rechazo «otro»', () => {
  const r = leerRespuesta(JSON.stringify({ data: { actualizados: [], sin_cambios: [], bloqueados: [{ nombre: 'X', razon: 'manual' }] } }));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.rechazados.map((x) => [x.nombre, x.motivo, x.clave]), [['X', 'otro', 'bloqueados']]);
});

test('leerRespuesta: cortada (las viejas de 2000 caracteres) o vacía', () => {
  assert.deepEqual(leerRespuesta(real.slice(0, 120)), { ok: false, motivo: 'cortada' });
  assert.deepEqual(leerRespuesta(''), { ok: false, motivo: 'vacia' });
  assert.deepEqual(leerRespuesta('{"success":false}'), { ok: false, motivo: 'sin-datos' });
});

test('la lista de ingredientes de CoffitCost, suelta o dentro de data', () => {
  const lista = [{ id: 7, nombre: 'Bondiola ', unidad: 'G', costo: '9.16', categoria: 'Fiambres' }, { id: 8, nombre: '' }];
  const esperado = [{ id: 7, nombre: 'Bondiola', unidad: 'g', costo: 9.16 }];
  assert.deepEqual(leerIngredientes(lista), esperado);
  assert.deepEqual(leerIngredientes({ success: true, data: lista }), esperado);
  assert.deepEqual(leerIngredientes({ success: false, message: 'x' }), []);
  assert.deepEqual(leerIngredientes(null), []);
});
