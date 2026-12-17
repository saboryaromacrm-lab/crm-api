import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { PERMISO_DEPOSITOS, conDepositos, esDia, motivoDelError, pagoAlDepositar, pagoPedido, textoCuenta } from './reglas';
import { leerComprobante } from '../common/archivos';

const PAGO = {
  proveedorId: 7, destino: 'mercaderia', medio: 'deposito', importe: 150000, fecha: '2026-12-16', referencia: 'x',
  imputaciones: [{ comprobanteId: 3, importe: 150000 }], fletes: [{ fleteId: 1, importe: 500 }], notas: [{ notaId: 5, comprobanteId: 3 }], parteCoffit: [{ comprobanteId: 3, importe: 1 }],
  cuentaCoffitId: 2, detalle: 'saldo de noviembre', conceptoId: 9, controlarDuplicado: true, confirmarDuplicado: true, confirmado: true,
  cambioPor: undefined,
};

test('pagoPedido: guarda lo que eligió el dueño, no lo que se define al depositar', () => {
  assert.deepEqual(pagoPedido(PAGO), {
    proveedorId: 7, destino: 'mercaderia', importe: 150000, imputaciones: PAGO.imputaciones, fletes: PAGO.fletes,
    notas: PAGO.notas, parteCoffit: PAGO.parteCoffit, cuentaCoffitId: 2, detalle: 'saldo de noviembre',
  });
});

test('pagoAlDepositar: depósito con el día, el comprobante y quién lo hizo', () => {
  const p = pagoAlDepositar(pagoPedido(PAGO), { id: 12, fechaDeposito: '2026-12-15', comprobante: '0045-778', quien: 'Juan' });
  assert.equal(p.medio, 'deposito');
  assert.equal(p.fecha, '2026-12-15');
  assert.equal(p.referencia, 'Depósito 0045-778');
  assert.equal(p.detalle, 'depósito #12 de Juan · saldo de noviembre');
  assert.equal(p.controlarDuplicado, false);
  assert.equal(p.confirmado, true);
  assert.deepEqual(p.imputaciones, PAGO.imputaciones);
  assert.equal((p as any).conceptoId, undefined);
});

test('pagoAlDepositar: sin comprobante, la referencia es el número de pedido', () => {
  const p = pagoAlDepositar({ detalle: '' }, { id: 4, fechaDeposito: '2026-12-16', comprobante: '', quien: 'Juan' });
  assert.equal(p.referencia, 'Depósito #4');
  assert.equal(p.detalle, 'depósito #4 de Juan');
});

test('pagoAlDepositar a cuenta: sin facturas, fletes, notas ni parte de Coffit', () => {
  const p: any = pagoAlDepositar(pagoPedido(PAGO), { id: 1, fechaDeposito: '2026-12-16', comprobante: '', quien: 'Juan' }, true);
  assert.deepEqual(p.imputaciones, []);
  assert.equal(p.fletes, undefined);
  assert.equal(p.notas, undefined);
  assert.equal(p.parteCoffit, undefined);
  assert.equal(p.cuentaCoffitId, undefined);
  assert.equal(p.importe, 150000);
});

test('motivoDelError: el mensaje de la API, o uno genérico si fue otra cosa', () => {
  assert.equal(motivoDelError(new BadRequestException('No alcanza: tenés $10 en mano.')), 'No alcanza: tenés $10 en mano.');
  assert.equal(motivoDelError(new BadRequestException(['a', 'b'])), 'a b');
  assert.match(motivoDelError(new Error('boom')), /^Error del servidor/);
});

test('esDia y textoCuenta', () => {
  assert.equal(esDia('2026-02-30'), false);
  assert.equal(esDia('2026-12-16'), true);
  assert.equal(textoCuenta({ cbuAlias: 'kayak.26.pay', titular: ' Carlos ', descripcion: '' }), 'kayak.26.pay · Carlos');
});

test('leerComprobante: mime de los bytes y tope de tamaño', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
  const ok = leerComprobante(`data:image/png;base64,${png.toString('base64')}`, 1000);
  assert.ok(!('error' in ok) && ok.mime === 'image/png');
  assert.match((leerComprobante(`data:image/jpeg;base64,${png.toString('base64')}`, 1000) as any).error, /dice ser image\/jpeg/);
  assert.match((leerComprobante(`data:image/png;base64,${png.toString('base64')}`, 10) as any).error, /máximo/);
  assert.match((leerComprobante('<svg/>', 1000) as any).error, /data URL/);
});

test('conDepositos: la llave la suma la marca del usuario, no el rol (0263)', () => {
  assert.deepEqual(conDepositos(['ventas.caja'], true), ['ventas.caja', PERMISO_DEPOSITOS]);
  assert.deepEqual(conDepositos(['ventas.caja'], false), ['ventas.caja']);
  assert.deepEqual(conDepositos([PERMISO_DEPOSITOS], true), [PERMISO_DEPOSITOS]);
});
