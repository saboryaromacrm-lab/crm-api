/**
 * LINKS MEDIBLES PEDIDOS POR LA PLATAFORMA DE MARKETING (05/12/2026, pedido del dueño)
 * ============================================================================
 * `POST /api/catalogo-externo/links` — la plataforma de marketing pone en cada
 * pieza (carrusel, promo, historia, reel) un link directo a la oferta. Para que
 * ese link sea MEDIBLE (visitas, carritos y pedidos en Web › Links medibles) lo
 * crea acá, igual que si el dueño lo armara a mano en el panel.
 *
 *   · Con CLAVE DE SERVICIO (`X-Clave-Servicio` = `MARKETING_CLAVE_LINKS`): sin
 *     la variable cargada, la puerta queda cerrada (401 siempre).
 *   · Solo links de la TIENDA MINORISTA y solo a páginas de la tienda
 *     (`destinoValido`, el mismo filtro del panel): nada que salga del sitio.
 *   · Si ya hay uno ACTIVO con el mismo nombre y destino, devuelve ese: pedirlo
 *     dos veces (un reintento, dos pestañas) no crea links repetidos.
 *   · Quedan sin usuario (`usuarioId` vacío): en el panel figuran sin «creado por»
 *     y con el nombre «Marketing · …» que manda la plataforma.
 */
import { CANALES_LINK, destinoValido } from '../web/links';

export interface PedidoLink { nombre: string; destino: string; canal: string }

/** Lo que manda la plataforma, ya validado; o el texto del error. */
export function leerPedidoLink(body: any): PedidoLink | { error: string } {
  const nombre = String(body?.nombre ?? '').trim().slice(0, 80);
  if (nombre.length < 2) return { error: 'Falta el nombre del link.' };
  const destino = destinoValido(body?.destino);
  if (destino == null) return { error: 'El destino tiene que ser una página de la tienda.' };
  const canal = String(body?.canal ?? '');
  if (canal && !(CANALES_LINK as readonly string[]).includes(canal)) return { error: 'Canal desconocido.' };
  return { nombre, destino, canal };
}
