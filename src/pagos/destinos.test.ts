import { test } from 'node:test';
import assert from 'node:assert/strict';
import { juntarDestinos } from './destinos';

test('las 20 transferencias de una cuenta disponible a la misma liquidación salen como un solo destino', () => {
  const liq = 'Liquidación X 0001-00000128';
  const r = juntarDestinos([
    [{ etiqueta: liq, importe: 626607 }],
    [{ etiqueta: liq, importe: 60733.89 }],
    [{ etiqueta: liq, importe: 220724.11 }],
  ]);
  assert.deepEqual(r, [{ etiqueta: liq, importe: 908065 }]);
});

test('un pago partido entre dos papeles conserva los dos, en el orden en que se aplicó', () => {
  const r = juntarDestinos([
    [{ etiqueta: 'Factura A 0003-00003691', importe: 1000 }, { etiqueta: 'Liquidación X 1000-00005093', importe: 500 }],
    [{ etiqueta: 'Liquidación X 1000-00005093', importe: 250.5 }],
  ]);
  assert.deepEqual(r, [
    { etiqueta: 'Factura A 0003-00003691', importe: 1000 },
    { etiqueta: 'Liquidación X 1000-00005093', importe: 750.5 },
  ]);
});

test('sin nada aplicado no hay destinos', () => {
  assert.deepEqual(juntarDestinos([]), []);
  assert.deepEqual(juntarDestinos([[], []]), []);
});

test('los centavos no se pierden al sumar', () => {
  const r = juntarDestinos([[{ etiqueta: 'X', importe: 0.1 }], [{ etiqueta: 'X', importe: 0.2 }]]);
  assert.equal(r[0].importe, 0.3);
});
