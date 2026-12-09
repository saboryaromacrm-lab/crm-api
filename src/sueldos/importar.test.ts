import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proponerEnlaces } from './importar';

const P = (id: number, nombre: string, activo = true) => ({ id, nombre, activo });
const personal = [P(1, 'Karen López'), P(2, 'Sonia Luz Gómez'), P(3, 'Agustín'), P(4, 'Diego Pérez'), P(5, 'Diego Ruiz'), P(6, 'Leo', false), P(7, 'Julio Benítez')];
const ver = (fichas: { id: number; nombre: string }[], ad = new Map<number, Map<number, number>>()) =>
  Object.fromEntries([...proponerEnlaces(fichas, personal, ad)].map(([k, v]) => [k, [v.propuesto, v.por]]));

test('mapeo de fichas (9/12/2026): los adelantos de la caja mandan sobre el nombre', () => {
  // «Julio» se llamaría igual a nadie, pero sus adelantos fueron a Julio Benítez (7)
  assert.deepEqual(ver([{ id: 27, nombre: 'Julio' }], new Map([[27, new Map([[7, 2]])]])), { 27: [7, 'adelantos'] });
  // si los adelantos fueron a dos personas, se propone la de más, pero marcado para revisar
  assert.deepEqual(ver([{ id: 27, nombre: 'Julio' }], new Map([[27, new Map([[7, 2], [1, 1]])]])), { 27: [7, 'parecido'] });
});

test('mapeo de fichas: igual, parecido, varios parecidos, nadie', () => {
  assert.deepEqual(ver([
    { id: 26, nombre: 'Agustin (Admin)' }, // igual sin tilde ni paréntesis
    { id: 21, nombre: 'Sonia luz' },        // contenido en un solo nombre
    { id: 18, nombre: 'Karen' },            // primer nombre, uno solo
    { id: 19, nombre: 'Diego' },            // dos Diego: que elija
    { id: 30, nombre: 'Camila' },           // no está
    { id: 25, nombre: 'Leo' },              // inactivo, pero se llama igual
  ]), { 26: [3, 'nombre'], 21: [2, 'parecido'], 18: [1, 'parecido'], 19: ['nuevo', 'nuevo'], 30: ['nuevo', 'nuevo'], 25: [6, 'nombre'] });
});

test('mapeo de fichas: una persona va a una sola ficha (gana el dato más seguro)', () => {
  // Karen por adelantos se queda con la 1; la otra «Karen» ya no la puede tomar
  const r = ver([{ id: 40, nombre: 'Karen' }, { id: 18, nombre: 'K' }], new Map([[18, new Map([[1, 1]])]]));
  assert.deepEqual(r, { 18: [1, 'adelantos'], 40: ['nuevo', 'nuevo'] });
});
