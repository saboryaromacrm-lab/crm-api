import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buscarListaX3, marcarCombinables, precioX3, unidadesPorGrupo, vaConX3 } from './x3';

const gondola = { id: 7, marcaId: 4, gondola: 1000 };
const fila = { final: 880, minimo: 3, combinaMarca: true };

test('la lista se busca por nombre, activa y sin mirar mayúsculas', () => {
  const l = (id: number, nombre: string, activa = true) => ({ id, nombre, activa, orden: id });
  assert.equal(buscarListaX3([l(1, 'Minorista'), l(9, 'Especial X3'), l(5, 'ESPECIAL X3', false)])?.id, 9);
  assert.equal(buscarListaX3([l(1, 'Minorista'), l(2, 'Por 3 unidades')]), null);
});

test('el grupo es marca + precio si la lista combina; si no, el producto', () => {
  assert.deepEqual(precioX3(gondola, fila), { lleva: 3, precio: 880, grupo: 'm4|880', combina: false });
  assert.equal(precioX3(gondola, { ...fila, combinaMarca: false })?.grupo, 'p7');
  assert.equal(precioX3({ ...gondola, marcaId: null }, fila)?.grupo, 'p7');
});

test('no se ofrece si no ahorra, sin precio o sin mínimo de 2', () => {
  assert.equal(precioX3(gondola, { ...fila, final: 1000 }), null);
  assert.equal(precioX3(gondola, { ...fila, final: 0 }), null);
  assert.equal(precioX3(gondola, { ...fila, minimo: 0 }), null);
  assert.equal(precioX3(gondola, { ...fila, minimo: 1 }), null);
});

test('2 de un sabor y 1 de otro llegan a 3; una oferta mejor le gana', () => {
  const x3 = precioX3(gondola, fila)!;
  const g = unidadesPorGrupo([{ x3, cantidad: 2 }, { x3: { ...x3 }, cantidad: 1 }, { cantidad: 5 }]).get('m4|880')!;
  assert.equal(g, 3);
  assert.equal(vaConX3(x3, 2, g, 2000), true);
  assert.equal(vaConX3(x3, 2, 2, 2000), false, 'con 2 del grupo no llega');
  assert.equal(vaConX3(x3, 3, 3, 2400), false, 'la oferta deja cada una a 800');
  assert.equal(vaConX3(null, 3, 3, 3000), false);
});

test('«combiná» solo si hay otro del grupo con stock', () => {
  const x = () => precioX3(gondola, fila)!;
  const items = [{ enStock: true, x3: x() }, { enStock: false, x3: x() }, { enStock: true, x3: null }];
  marcarCombinables(items);
  assert.equal(items[0].x3!.combina, false);
  items[1].enStock = true;
  marcarCombinables(items);
  assert.equal(items[0].x3!.combina, true);
});
