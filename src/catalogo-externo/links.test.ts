/* Links medibles pedidos por la plataforma de marketing: qué se acepta y qué no. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leerPedidoLink } from './links';
import { claveDeServicioValida } from '../auth/auth.guard';

test('acepta páginas de la tienda y limpia la dirección entera', () => {
  assert.deepEqual(leerPedidoLink({ nombre: 'Marketing · Carrusel 1', destino: '/tienda?ofertas=25,31' }), { nombre: 'Marketing · Carrusel 1', destino: '/tienda?ofertas=25%2C31', canal: '' }); // la coma viaja codificada; la tienda la lee igual
  assert.deepEqual(leerPedidoLink({ nombre: 'Marketing · Promo 2', destino: 'https://tiendaonline.saboryaroma.com/producto/mani-12?utm_source=x', canal: 'instagram' }), { nombre: 'Marketing · Promo 2', destino: '/producto/mani-12', canal: 'instagram' });
});

test('rechaza destinos de afuera, sin nombre o con canal raro', () => {
  assert.ok('error' in leerPedidoLink({ nombre: 'X1', destino: '//otro.com' }));
  assert.ok('error' in leerPedidoLink({ nombre: '', destino: '/' }));
  assert.ok('error' in leerPedidoLink({ nombre: 'Link', destino: '/', canal: 'mail' }));
});

test('sin la variable cargada la clave nunca sirve', () => {
  delete process.env.MARKETING_CLAVE_LINKS;
  assert.equal(claveDeServicioValida({ headers: { 'x-clave-servicio': 'algo' } }, 'MARKETING_CLAVE_LINKS'), false);
  process.env.MARKETING_CLAVE_LINKS = 'secreto-de-prueba';
  assert.equal(claveDeServicioValida({ headers: { 'x-clave-servicio': 'secreto-de-prueba' } }, 'MARKETING_CLAVE_LINKS'), true);
  assert.equal(claveDeServicioValida({ headers: { 'x-clave-servicio': 'otro' } }, 'MARKETING_CLAVE_LINKS'), false);
  delete process.env.MARKETING_CLAVE_LINKS;
});
