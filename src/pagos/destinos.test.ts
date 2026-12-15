import { test } from 'node:test';
import assert from 'node:assert/strict';
import { juntarDestinos, origenesPorPapel } from './destinos';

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

test('cada factura junta lo que la pagó: un renglón por pago, la NC aparte y las transferencias de clientes en uno', () => {
  const r = origenesPorPapel([
    { papel: 'comprobante-1', origen: 'Pago (efectivo) del 4/12/2026', importe: 1000 },
    { papel: 'comprobante-2', origen: 'Pago (transferencia) del 5/12/2026', importe: 300 },
    { papel: 'comprobante-1', origen: 'Transferencias de clientes', importe: 200.25 },
    { papel: 'comprobante-1', origen: 'Transferencias de clientes', importe: 99.75 },
    { papel: 'comprobante-1', origen: 'NC A 0001-00000007', importe: 50 },
  ]);
  assert.deepEqual(r.get('comprobante-1'), [
    { etiqueta: 'Pago (efectivo) del 4/12/2026', importe: 1000 },
    { etiqueta: 'Transferencias de clientes', importe: 300 },
    { etiqueta: 'NC A 0001-00000007', importe: 50 },
  ]);
  assert.deepEqual(r.get('comprobante-2'), [{ etiqueta: 'Pago (transferencia) del 5/12/2026', importe: 300 }]);
  assert.equal(r.has('comprobante-3'), false);
});
