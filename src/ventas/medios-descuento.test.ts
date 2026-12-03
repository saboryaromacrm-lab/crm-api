/*
 * Un descuento con varios medios de pago (0208): cómo se leen, se guardan y se
 * controlan al cobrar.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { faltaPorMedios, mediosDeDescuento, mediosLegibles, normalizarMedios, pagoFueraDeLista } from './medios-descuento';

test('lee la lista nueva; si está vacía, la columna vieja', () => {
  assert.deepEqual(mediosDeDescuento({ mediosPago: 'transferencia,efectivo' }), ['efectivo', 'transferencia']);
  assert.deepEqual(mediosDeDescuento({ mediosPago: '', medioPago: 'efectivo' }), ['efectivo']);
  assert.deepEqual(mediosDeDescuento({ mediosPago: '', medioPago: null }), []);
});

test('guarda sin repetidos, sin desconocidos y en el orden de la caja', () => {
  assert.deepEqual(normalizarMedios(['qr', 'efectivo', 'qr', 'inventado', ' transferencia ']), ['efectivo', 'transferencia', 'qr']);
  assert.deepEqual(normalizarMedios([]), []);
});

test('el texto para la cajera', () => {
  assert.equal(mediosLegibles(['efectivo']), 'efectivo');
  assert.equal(mediosLegibles(['efectivo', 'transferencia']), 'efectivo o transferencia');
  assert.equal(mediosLegibles(['efectivo', 'transferencia', 'qr']), 'efectivo, transferencia o QR / billetera');
});

test('repartir entre medios de la lista cumple; uno de afuera no', () => {
  const permitidos = ['efectivo', 'transferencia'];
  assert.equal(pagoFueraDeLista(permitidos, [{ medio: 'efectivo', importe: 500 }, { medio: 'transferencia', importe: 500 }]), null);
  assert.deepEqual(pagoFueraDeLista(permitidos, [{ medio: 'efectivo', importe: 900 }, { medio: 'tarjeta_debito', importe: 100 }]), { medio: 'tarjeta_debito', importe: 100 });
  // un renglón en $0 no cuenta como pago
  assert.equal(pagoFueraDeLista(permitidos, [{ medio: 'efectivo', importe: 1000 }, { medio: 'qr', importe: 0 }]), null);
  assert.equal(pagoFueraDeLista(permitidos, undefined), null);
});

test('oferta solo efectivo: la parte en oferta con efectivo, el resto con cualquier medio', () => {
  const partes = [{ medios: ['efectivo'], monto: 3000, nombre: '3×2 Tostadas' }];
  assert.equal(faltaPorMedios(partes, [{ medio: 'efectivo', importe: 3000 }, { medio: 'tarjeta_debito', importe: 7000 }]), null);
  assert.deepEqual(faltaPorMedios(partes, [{ medio: 'efectivo', importe: 1000 }, { medio: 'tarjeta_debito', importe: 9000 }]),
    { medios: ['efectivo'], exigido: 3000, cargado: 1000, nombres: ['3×2 Tostadas'] });
  // Todo pagado en efectivo siempre cumple, aunque el redondeo dé un centavo de más.
  assert.equal(faltaPorMedios([{ medios: ['efectivo'], monto: 1000.01 }].map((p) => ({ ...p, nombre: 'x' })), [{ medio: 'efectivo', importe: 1000 }]), null);
});

test('oferta en efectivo + parte mayorista: la plata tiene que alcanzar para las dos', () => {
  const partes = [
    { medios: ['efectivo'], monto: 50, nombre: 'la oferta «A»' },
    { medios: ['efectivo', 'transferencia'], monto: 50, nombre: 'la parte mayorista' },
  ];
  // Cada cuenta por separado pasaría (efectivo ≥ 50, efectivo+transf ≥ 50); juntas, no.
  const f = faltaPorMedios(partes, [{ medio: 'efectivo', importe: 50 }, { medio: 'tarjeta_debito', importe: 50 }]);
  assert.deepEqual(f, { medios: ['efectivo', 'transferencia'], exigido: 100, cargado: 50, nombres: ['la oferta «A»', 'la parte mayorista'] });
  assert.equal(faltaPorMedios(partes, [{ medio: 'efectivo', importe: 50 }, { medio: 'transferencia', importe: 50 }]), null);
  // La transferencia no sirve para la oferta en efectivo.
  assert.equal(faltaPorMedios(partes, [{ medio: 'transferencia', importe: 100 }])?.medios.join(), 'efectivo');
});
