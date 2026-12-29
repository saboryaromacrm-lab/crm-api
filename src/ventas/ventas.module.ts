/**
 * VENTAS
 * ============================================================================
 * Comprobante de venta: tabla propia, numeración asignada por el sistema y
 * estado que no vuelve atrás (confirmada → anulada, nunca editada).
 *
 * El punto de venta trabaja con **borradores**: una venta puede quedar abierta
 * mientras el cliente va a buscar otra cosa, y el cajero sigue atendiendo. Un
 * borrador vive en esta misma tabla con `estado='borrador'`, y por eso:
 *   - NO consume numeración (el índice único de `numero` es parcial),
 *   - NO descuenta stock ni exige caja ni pagos,
 *   - SÍ se puede editar, delegar a otro vendedor y descartar.
 * Confirmar es el único momento en que la venta toca el inventario y la caja.
 *
 * Convención de importes: los precios son NETOS (sin IVA), igual que en los
 * comprobantes de compra. El IVA se suma aparte. Un solo criterio en todo el
 * sistema evita el clásico descuadre de centavos entre compras y ventas.
 */
import {
  Body, Controller, Delete, ForbiddenException, Get, Inject, Injectable, Logger, Module,
  BadRequestException, NotFoundException, Param, ParseIntPipe, Patch, Post, Put, Query,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID,
  Matches, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';
import { and, desc, eq, gte, ilike, inArray, isNull, lte, ne, notInArray, or, sql } from 'drizzle-orm';
import { DRIZZLE, Database } from '../db/drizzle';
import { mpDeLosRenglones, type CobroQr, type FilaAtado } from './mp-del-pago';
import { errorDeVuelto, motivoVuelto, transferidoDe, vueltoDe } from './vuelto';
import { listarNotasCredito } from './notas-credito';
import {
  cambiosConSaldo, COMO_DEVOLVER, DEVOLUCIONES, saldoDelCambio, soloEfectivo,
  type CambioConSaldo, type ComoDevolver, type Devolucion,
} from './cambio';
import { exigirNoExclusivoCoffit } from '../productos/exclusivoCoffit';
import {
  cajaMovimientos, cajaSesiones,
  categorias, clientes, clienteListas, cobranzaImputaciones, cobranzas, descuentos, marcas,
  etiquetas, productoEtiquetas, productoListas, presentaciones, productoProveedores, productos,
  presupuestoItems, presupuestos, proveedorPagos, proveedores, roles, stock, sucursales, usuarios,
  listasVenta, modalidadesVenta, mpCobros, padronCuit, ventaExtras, ventaItems, ventaPagos, ventas, cupones,
  type ReceptorVenta,
} from '../db/schema';
import { ALICUOTAS_IVA } from '../common/iva';
import { agruparPor, grupo } from '../common/agrupar';
import { Auth, CualquierUsuario, Permiso, Sesion } from '../auth/auth.decoradores';
import { esJefe, sucursalDeOperacion, tienePermiso } from '../auth/auth.guard';
import { ClientesModule, ClientesService } from '../clientes/clientes.module';
import { ConfiguracionModule, ConfiguracionService } from '../configuracion/configuracion.module';
import { CajaModule, CajaService } from '../caja/caja.module';
import { ListasModule, ListasService } from '../listas/listas.module';
import { OfertasModule, OfertasService } from '../ofertas/ofertas.module';
import { errorUmbralCantidad } from '../ofertas/cantidad';
import { InventarioModule } from '../inventario/inventario.module';
import { InventarioService, stockSinControl } from '../inventario/inventario.service';
import { bultoCerrado, costoNetoPresentacion, costoPrecioEntry, costosFormato, escalaPaquete, formatoActivo, formatoDeCosto, precioVentaFila, r6 } from '../inventario/pricing';
import { ArcaModule, ArcaService } from '../arca/arca.module';
import { CuentasDisponiblesModule, CuentasDisponiblesService, type ContextoCobro } from '../proveedores/cuentas-disponibles.module';
import { urlQrFiscal, codigoComprobante } from '../arca/qr';
import { faltaIdentificar } from '../arca/comprobante';
import { consultarCuit, cuitValido, ErrorPadron, soloDigitos } from '../arca/padron';
import { resolverOperador } from '../usuarios/usuarios.module';
import { conPermisosBase } from '../auth/permisos-base';
import { esNotaCredito, etiquetaVenta, letraDe } from './etiqueta';
import { descuentoCuponNeto } from '../cupones/reglas';
import { faltaPorMedios, mediosDeDescuento, mediosLegibles, normalizarMedios, pagoFueraDeLista } from './medios-descuento';
import { cargosNoPermitidos, mensajeCargoNoPermitido } from './cargo-extra';
import { garantizaPrecio } from '../presupuestos/precio-garantizado';
import { contadoAntesDeSubir, momentoDeVenta, PARA_REVISAR, textoSinInternet } from './sin-internet';

const TIPOS = [
  'ticket', 'factura_a', 'factura_b', 'factura_c',
  'nota_credito_a', 'nota_credito_b', 'nota_credito_c',
  // La devolución de un ticket: nota de crédito por dentro, sin fiscalidad.
  'nota_credito_ticket',
  'nota_debito_a', 'nota_debito_b', 'nota_debito_c',
] as const;

/**
 * Lo que se puede PEDIR al crear una venta. Una nota de crédito no se crea a
 * mano: nace de la venta que ajusta (`POST /ventas/:id/nota-credito`), que es
 * lo único que sabe qué se está devolviendo y por cuánto.
 */
const TIPOS_CREABLES = ['ticket', 'factura_a', 'factura_b', 'factura_c'] as const;
// 0095: 'transferencia_proveedor' es la transferencia del cliente DIRECTO a la
// cuenta de un proveedor (Cuentas disponibles). Lleva `cuentaDisponibleId`.
const MEDIOS = ['efectivo', 'transferencia', 'tarjeta_debito', 'tarjeta_credito', 'cheque', 'qr', 'otro', 'transferencia_proveedor'] as const;
/** Con qué se cobra una venta: los medios, más la nota de crédito de un cambio (0236), que no se configura. */
const MEDIOS_COBRO = [...MEDIOS, 'nota_credito'] as const;
/** Cómo se dice cada medio en un mensaje al cajero. */
const NOMBRE_MEDIO: Record<string, string> = {
  efectivo: 'efectivo', transferencia: 'transferencia', tarjeta_debito: 'débito', tarjeta_credito: 'crédito',
  cheque: 'cheque', qr: 'QR', otro: 'otro medio', transferencia_proveedor: 'transferencia a proveedor',
  nota_credito: 'nota de crédito (cambio)',
};

/**
 * Las secciones del módulo Ventas, con las mismas claves del catálogo de
 * permisos (usuarios.module.ts). Sirven para los endpoints que no son de una
 * pantalla en particular sino del módulo entero — hoy el bootstrap.
 */
const SECCIONES_VENTAS = [
  'ventas.pos', 'ventas.listado', 'ventas.ordenes', 'ventas.presupuestos',
  'ventas.clientes', 'ventas.cobranzas', 'ventas.caja', 'ventas.listas',
  'ventas.ofertas', 'ventas.cambios', 'ventas.configuracion',
] as const;

/** Redondeo monetario a 2 decimales (evita el arrastre de flotantes). */
export const money = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * CUENTA CORRIENTE VENCIDA (28/10/2026, pedido del dueño). Cada comprobante
 * vence en su `vencimientoPago` (la venta + los días de plazo del cliente);
 * sin plazo vence el mismo día de la venta. Se cuenta en días de Argentina:
 * el atraso arranca al día siguiente del vencimiento.
 */
const ZONA_AR = 'America/Argentina/Buenos_Aires';
const diaAr = (d: Date) => d.toLocaleDateString('sv-SE', { timeZone: ZONA_AR });
export function diasDeAtraso(v: { fecha: Date; vencimientoPago: Date | null }, hoy = diaAr(new Date())) {
  return Math.max(0, Math.round((Date.parse(hoy) - Date.parse(diaAr(v.vencimientoPago ?? v.fecha))) / 86400000));
}

/** El precio de una oferta se carga CON IVA; las cuentas van en neto. */
const netoDe = (precioFinal: number, iva: number) => (Number(precioFinal) || 0) / (1 + (Number(iva) || 0) / 100);

/**
 * ¿ESTA OFERTA ALCANZA A ESTE RENGLÓN? Espejo de `alcanzaRenglon` del motor del
 * POS (`domain/ofertas.js`), del lado que manda.
 *
 * Faltaba por completo: el servidor comprobaba que la promo estuviera ACTIVA y
 * nada más, así que con cualquier oferta viva en el sistema se le colgaba su
 * descuento a un producto que no estaba en ella. Con un 3×2 de galletitas
 * activo, un renglón de aceite de $80.000 se cobraba $1.
 *
 * El paquete fraccionado es el caso fino y va igual que en el POS: lo alcanza su
 * propia `presentacion`, y las de la madre solo si la oferta lo dice
 * (`incluyeFraccionados`).
 */
export function ofertaAlcanza(
  o: { alcances?: { tipo: string; refId: number }[]; incluyeFraccionados?: boolean; tipo?: string;
    componentes?: { productoId: number }[] },
  r: { productoId: number; presentacionId: number | null; marcaId: number | null;
    categoriaId: number | null; etiquetas: number[] },
): boolean {
  /* La oferta AL TICKET no tiene alcance: corre sobre todo el ticket (26/9/2026).
   * Se guarda sin alcances a propósito, así que el `.some([])` de abajo la
   * rechazaba siempre y rompía la venta con la promo que la caja ofrecía. */
  if (o.tipo === 'ticket') return true;
  // El alcance del COMBO son sus componentes, no la tabla de alcances.
  if (o.tipo === 'combo') {
    return (o.componentes ?? []).some((c) => c.productoId === r.productoId);
  }
  const esPaquete = r.presentacionId != null;
  return (o.alcances ?? []).some((a) => {
    if (a.tipo === 'presentacion') return esPaquete && r.presentacionId === a.refId;
    if (esPaquete && !o.incluyeFraccionados) return false;
    switch (a.tipo) {
      case 'producto': return r.productoId === a.refId;
      case 'marca': return r.marcaId === a.refId;
      case 'categoria': return r.categoriaId === a.refId;
      case 'etiqueta': return (r.etiquetas ?? []).includes(a.refId);
      default: return false;
    }
  });
}

/**
 * LO MÁXIMO QUE ESTA MECÁNICA PUEDE DESCONTAR en un renglón. `null` = no se
 * puede acotar con lo que hay acá (el combo reparte su ahorro entre renglones de
 * productos distintos, así que su techo por renglón es el bruto).
 *
 * Antes solo se acotaban las de porcentaje; para `nxm`, `pack` y `precio_fijo`
 * el único límite era el 100% del renglón, o sea ninguno. Los tres techos de acá
 * son EXACTOS —salen de la misma cuenta que hace el motor del POS— y se miden
 * sobre el neto ya bonificado, que es donde el navegador también los mide.
 */
function techoDeOferta(
  o: { tipo: string; porcentaje?: number; precio?: number; lleva?: number; paga?: number;
    preciosCantidad?: Record<number, { promo: number | null }> | null },
  datos: { productoId: number; cantidad: number; precioUnitario: number; descuento: number; iva: number },
): number | null {
  const { cantidad: c, iva } = datos;
  const p = datos.precioUnitario * (1 - datos.descuento / 100);
  const lleva = Number(o.lleva) || 0;
  const paga = Number(o.paga) || 0;

  switch (o.tipo) {
    case 'porcentaje':
    /* La de ticket reparte su % renglón por renglón (`resolverOfertas` del
     * POS): su techo en cada renglón es exactamente el de un porcentaje. */
    case 'ticket':
      return money(c * p * ((Number(o.porcentaje) || 0) / 100));
    case 'segunda_unidad':
      // Un par por cada dos unidades, y el descuento cae sobre la segunda.
      return money(Math.floor(c / 2) * p * ((Number(o.porcentaje) || 0) / 100));
    case 'nxm': {
      if (lleva < 2 || paga < 1 || paga >= lleva) return 0;
      return money(Math.floor(c / lleva) * (lleva - paga) * p);
    }
    case 'precio_fijo': {
      const pf = netoDe(Number(o.precio) || 0, iva);
      return pf >= p ? 0 : money(c * (p - pf));
    }
    case 'pack': {
      if (lleva < 2) return 0;
      const ahorro = lleva * p - netoDe(Number(o.precio) || 0, iva);
      return ahorro <= 0 ? 0 : money(Math.floor(c / lleva) * ahorro);
    }
    case 'cantidad': {
      /* El precio de la promo para ESTE producto, el que cotizó el servidor (0259).
       * Que el ticket llegue a la cantidad se mide aparte, sobre todo el grupo. */
      const promo = o.preciosCantidad?.[datos.productoId]?.promo;
      if (!(Number(promo) > 0)) return 0;
      const pf = netoDe(Number(promo), iva);
      return pf >= p ? 0 : money(c * (p - pf));
    }
    default:
      // 'combo': el importe no se deriva de este renglón solo (ver errorTechoCombos).
      return null;
  }
}

/**
 * ¿VALE ESTE DÍA DE LA SEMANA? La máscara de ofertas y descuentos va de lunes
 * a domingo ('0010000' = solo miércoles); vacía, todos los días. `getDay()`
 * arranca en domingo, de ahí el corrimiento.
 */
export function valeElDia(dias: unknown, ahora: Date): boolean {
  const m = String(dias ?? '');
  return m.length !== 7 || m[(ahora.getDay() + 6) % 7] === '1';
}

const NOMBRES_DIAS = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados', 'domingos'];
/** «los miércoles», «los lunes y miércoles»: para el mensaje del descuento que hoy no vale. */
export function textoDias(dias: string): string {
  const n = NOMBRES_DIAS.filter((_, i) => dias[i] === '1');
  return `los ${n.length > 1 ? `${n.slice(0, -1).join(', ')} y ${n[n.length - 1]}` : n[0] ?? ''}`;
}

/**
 * ¿LA OFERTA ESTÁ VIVA AHORA, ACÁ? (26/9/2026) La MISMA regla que la caja
 * (`ofertaVigente` en domain/ofertas.js): fechas, días de la semana y
 * sucursal. El servidor solo miraba el tilde "activa", así que una promo del
 * 50% cargada para enero se seguía aplicando en septiembre por la API, y un
 * ticket armado a las 23:50 se cobraba con la promo a las 00:10.
 */
export function ofertaVigenteAhora(o: any, ahora: Date, sucursalId?: number | null): boolean {
  if (!o || o.activa === false) return false;
  if (o.desde && ahora < new Date(o.desde)) return false;
  if (o.hasta && ahora > new Date(o.hasta)) return false;
  if (!valeElDia(o.dias, ahora)) return false;
  if (o.sucursales && sucursalId != null) {
    const ids = String(o.sucursales).split(',').map((x) => x.trim()).filter(Boolean);
    if (ids.length && !ids.includes(String(sucursalId))) return false;
  }
  return true;
}

/**
 * LA OFERTA AL TICKET PIDE SU MONTO MÍNIMO (26/9/2026). La caja la sugiere
 * cuando el total la alcanza; el servidor no lo miraba, así que "10% desde
 * $50.000" se podía colgar de un ticket de $2.000. Se mide como la caja: el
 * total final ANTES de esta oferta (con las otras promos ya restadas).
 */
export function errorMontoOfertaTicket(
  renglones: Array<{ cantidad: number; precioUnitario: number; descuento: number; iva: number;
    ofertaId?: number | null; ofertaDescuento?: number }>,
  ofertasActivas: Map<number, any>,
): string | null {
  const deTicket = new Set(renglones
    .filter((r) => r.ofertaId != null && ofertasActivas.get(r.ofertaId)?.tipo === 'ticket' && (Number(r.ofertaDescuento) || 0) > 0)
    .map((r) => r.ofertaId as number));
  if (!deTicket.size) return null;
  if (deTicket.size > 1) return 'Hay dos ofertas al ticket aplicadas a la vez: el ticket lleva una sola.';
  const o = ofertasActivas.get([...deTicket][0]);
  const total = renglones.reduce((a, r) => {
    const neto = (Number(r.cantidad) || 0) * (Number(r.precioUnitario) || 0) * (1 - (Number(r.descuento) || 0) / 100);
    const otra = r.ofertaId != null && r.ofertaId !== o.id ? Number(r.ofertaDescuento) || 0 : 0;
    return a + (neto - otra) * (1 + (Number(r.iva) || 0) / 100);
  }, 0);
  const minimo = Number(o.montoMinimo) || 0;
  return total + 0.01 < minimo
    ? `La oferta "${o.nombre}" es para tickets desde $${minimo.toFixed(2)} y este suma $${total.toFixed(2)}.`
    : null;
}

/**
 * EL TECHO DEL COMBO, medido sobre el TICKET ENTERO (26/9/2026).
 *
 * El combo era la única oferta sin tope: su ahorro se reparte entre renglones
 * de productos distintos, así que renglón por renglón no se puede acotar, y el
 * techo quedaba en el bruto. Con un combo "Aceite + Lino" vivo, tres aceites
 * SIN el lino se cobraban $0 con la etiqueta de la promo — cualquiera que
 * pueda vender, sin el permiso de pisar precios.
 *
 * Es la misma cuenta que hace la caja (`aplicarCombos` en domain/ofertas.js):
 * cuántos conjuntos COMPLETOS se arman con los renglones que llevan el combo, lo
 * que valen esas unidades a precio final, menos el precio del combo por
 * conjunto. El valor se toma de los renglones más caros primero: si el mismo
 * producto está dos veces con precios distintos, el techo nunca queda por
 * debajo de lo que la caja pudo calcular.
 *
 * Devuelve el texto del error, o null si el combo cierra.
 */
export function errorTechoCombos(
  renglones: Array<{ productoId: number; cantidad: number; precioUnitario: number; iva: number;
    ofertaId?: number | null; ofertaDescuento?: number }>,
  ofertasActivas: Map<number, any>,
  nombreDe: (productoId: number) => string,
): string | null {
  const porCombo = new Map<number, typeof renglones>();
  for (const r of renglones) {
    const o = r.ofertaId != null ? ofertasActivas.get(r.ofertaId) : null;
    if (!o || o.tipo !== 'combo' || !((Number(r.ofertaDescuento) || 0) > 0)) continue;
    const arr = porCombo.get(o.id) ?? [];
    arr.push(r);
    porCombo.set(o.id, arr);
  }
  for (const [id, rs] of porCombo) {
    const o = ofertasActivas.get(id);
    const comps: Array<{ productoId: number; cantidad: number }> = o.componentes ?? [];
    const precioCombo = Number(o.precio) || 0;
    const cantidadDe = (pid: number) => rs.filter((r) => r.productoId === pid)
      .reduce((a, r) => a + (Number(r.cantidad) || 0), 0);
    const conjuntos = comps.length < 2 || !(precioCombo > 0) ? 0
      : Math.min(...comps.map((c) => Math.floor((cantidadDe(c.productoId) + 1e-9) / (Number(c.cantidad) || 1))));
    if (!(conjuntos >= 1)) {
      const receta = comps.map((c) => `${c.cantidad} ${nombreDe(c.productoId)}`).join(' + ');
      return `El combo "${o.nombre}" es ${receta}: en este ticket no se completa ninguno, así que no descuenta nada.`;
    }
    let valorFinal = 0;
    for (const c of comps) {
      let falta = (Number(c.cantidad) || 1) * conjuntos;
      const suyos = rs.filter((r) => r.productoId === c.productoId)
        .sort((a, b) => b.precioUnitario * (1 + b.iva / 100) - a.precioUnitario * (1 + a.iva / 100));
      for (const r of suyos) {
        if (falta <= 1e-9) break;
        const toma = Math.min(Number(r.cantidad) || 0, falta);
        valorFinal += toma * r.precioUnitario * (1 + (Number(r.iva) || 0) / 100);
        falta -= toma;
      }
    }
    const techo = Math.max(0, valorFinal - conjuntos * precioCombo);
    const aplicado = rs.reduce((a, r) => a + (Number(r.ofertaDescuento) || 0) * (1 + (Number(r.iva) || 0) / 100), 0);
    if (aplicado > techo + 0.02 * rs.length) {
      return `El combo "${o.nombre}" (${conjuntos} ${conjuntos > 1 ? 'conjuntos' : 'conjunto'} a $${precioCombo.toFixed(2)}) `
        + `descuenta hasta $${techo.toFixed(2)} y se está aplicando $${aplicado.toFixed(2)}.`;
    }
  }
  return null;
}

/**
 * LA FECHA DE UN DOCUMENTO DE MOSTRADOR. Es AHORA, salvo para un jefe.
 *
 * Un cajero podía emitir un ticket fechado dos meses atrás y colgarlo del turno
 * abierto de hoy: quedaba fuera de cualquier corte por fecha y adentro del
 * arqueo de hoy. El jefe sí necesita fechar distinto (carga diferida,
 * corrección), pero la fecha tiene que ser real: `new Date('chau')` es un
 * `Invalid Date` que llegaba crudo al insert y salía un 500 donde va un 400.
 *
 * Vive acá y exportada porque la venta y la COBRANZA son el mismo caso, y la
 * cobranza nació sin esta regla: se podía fechar un recibo en noviembre, la
 * plata entraba al turno de hoy y ningún corte del mes lo veía.
 */
export function fechaDeDocumento(pedida: string | undefined, esJefeSesion: boolean) {
  if (!pedida || !esJefeSesion) return new Date();
  const f = new Date(pedida);
  if (Number.isNaN(f.getTime())) throw new BadRequestException(`Fecha inválida: ${pedida}`);
  return f;
}

/* ---------------- Días de un filtro de fechas ----------------
 *
 * `new Date('2026-08-10')` es medianoche UTC = 21:00 del 9 en Argentina: un
 * filtro "de hoy a hoy" se comía las ventas de la mañana y sumaba las de
 * anoche. Con la hora explícita el string se interpreta en la zona del server,
 * que es la del negocio. Misma trampa que en los vencimientos de pago.
 */
const desdeDia = (s?: string) => (s ? new Date(`${s}T00:00:00`) : null);
const hastaDia = (s?: string) => (s ? new Date(`${s}T23:59:59.999`) : null);

/**
 * Tipo de comprobante que corresponde emitir. Depende de NUESTRA condición
 * fiscal y de la del cliente; con ARCA apagado siempre es ticket interno.
 */
export function tipoVentaPara(cliente: { condicionIva: string }, config: Record<string, any>) {
  if (!config.arcaHabilitado) return 'ticket';
  return letraFacturaPara(cliente, config);
}

/**
 * Letra que corresponde cuando se decide FACTURAR explícitamente (F7 en la
 * caja). A diferencia de `tipoVentaPara`, no mira `arcaHabilitado`: el cajero
 * pidió factura, así que se emite el comprobante fiscal igual — con ARCA
 * apagado sale sin CAE, que es exactamente la etapa en la que estamos.
 */
export function letraFacturaPara(cliente: { condicionIva: string }, config: Record<string, any>) {
  const empresa = config.condicionIvaEmpresa;
  if (empresa === 'monotributo' || empresa === 'exento') return 'factura_c';
  /*
   * AL MONOTRIBUTISTA, FACTURA A (26/9/2026). Desde la RG 5003 (2021) un
   * Responsable Inscripto le emite comprobantes clase A al monotributista —con
   * su CUIT y la condición "Responsable Monotributo" (6)—. Salía B, que ARCA
   * rechaza con la condición del receptor informada (RG 5616): la venta quedaba
   * trabada como ticket provisorio y "Facturar" reintentaba la misma letra para
   * siempre. B queda para consumidor final, exento y no categorizado.
   */
  return cliente.condicionIva === 'responsable_inscripto' || cliente.condicionIva === 'monotributo'
    ? 'factura_a' : 'factura_b';
}

/* ------------------------------- DTOs ------------------------------- */

/**
 * Lo mismo que `esNotaCredito` pero del lado de Postgres, para las sumas: una
 * nota de crédito entra con signo negativo. Se compara sobre `::text` porque
 * `tipo` es un enum y los enums no tienen `like`.
 */
const SIGNO_NC = sql`(case when ${ventas.tipo}::text like 'nota_credito%' then -1 else 1 end)`;

/* LO QUE VINO DE LA TIENDA ONLINE (28/10/2026, pedido del dueño): el pedido del
 * sitio, de las dos tiendas o de una (`p` es el presupuesto). Sin `modo_tienda`
 * son los mayoristas de antes de la tienda minorista (0173). */
const DE_TIENDA = {
  tienda: sql``,
  minorista: sql` and p.modo_tienda = 'minorista'`,
  mayorista: sql` and coalesce(p.modo_tienda, 'mayorista') <> 'minorista'`,
};
const esDeTienda = (origen?: string): origen is keyof typeof DE_TIENDA => !!origen && origen in DE_TIENDA;

/**
 * UN CLIENTE DE «RETIROS SIN COSTO» NO COMPRA (0146): lo que se lleva es un
 * retiro (`retiros`), que no toca caja, ventas, ARCA ni IVA. Si un ticket suyo
 * llegara a cobrarse por acá, entraría a todo eso en $0 o con plata.
 */
function exigirNoEsRetiro(cliente: { retiroSinCosto?: boolean; nombre?: string }) {
  if (cliente?.retiroSinCosto) {
    throw new BadRequestException(`${cliente.nombre ?? 'Este cliente'} es de «Retiros sin costo»: no se le cobra. Registralo como retiro (F2).`);
  }
}

const ORIGENES_LISTA = ['base', 'cliente', 'auto', 'manual', 'marca', 'monto', 'presupuesto', 'bulto'] as const;

/**
 * Renglón YA pasado por `resolverRenglones`. El tipo es distinto del DTO a
 * propósito: `iva` no existe en lo que manda el cliente y sí existe acá, así que
 * el compilador impide calcular totales con renglones sin resolver.
 */
type RenglonResuelto = VentaItemDto & {
  iva: number;
  precioUnitario: number;
  precioLista: number;
  descuento: number;
  ofertaDescuento: number;
  /** Descuento con nombre que GANÓ en este renglón (null si no ganó ninguno). */
  descuentoId: number | null;
  descuentoNombre: string;
  /**
   * El que el renglón traía por su cuenta, antes del nombrado. Se guarda para
   * que reabrir el borrador no confunda un porcentaje autorizado con uno
   * tipeado a mano — ver el comentario de `descuentoBase` en el esquema.
   */
  descuentoBase: number;
  /** El costo congelado al resolver (0072) — ver el comentario en el esquema. */
  costoUnitario: number;
  ivaAbsorbidoUnitario: number;
  porcSinFactura: number;
  /** El cupón de la tienda (0190): de cuál y qué parte del descuento fue (o, en una nota, cuánto). */
  cuponId?: number | null;
  cuponPct?: number;
  cuponDescuento?: number;
};

/**
 * Lo que un presupuesto confirmado ya prometió de un renglón: el precio, la
 * lista y el descuento de la tienda (barrio y cupón). `cuponPct` es la parte
 * de ese descuento que fue el cupón (0190), como fracción.
 */
/** `cantidad`: lo que cubre el precio garantizado (lo cotizado, o lo armado si la casa armó más) — 6/11/2026. */
type Congelado = { precioLista: number; listaId: number | null; descuento: number; cuponId: number | null; cuponPct: number; cantidad: number };

/** Un descuento con nombre ya validado y listo para aplicar. */
type DescuentoResuelto = {
  id: number;
  nombre: string;
  porcentaje: number;
  listaId: number;
  /** Con qué se puede pagar (0208); vacío = cualquier forma. */
  medios: string[];
};

/**
 * Lo que el CONTROLLER resolvió de la sesión y el body no puede decir.
 *
 * Está en un objeto aparte del DTO justamente para que se vea la frontera: todo
 * lo de acá lo decide el servidor mirando quién llamó, no lo que mandó.
 */
export interface OpcionesVenta {
  /**
   * POR QUÉ PUERTA ENTRÓ EL PEDIDO DE DESHACER UNA VENTA. `true` = por
   * `POST /:id/devolucion` (permiso `devoluciones`, el del cajero), que solo
   * acepta TICKETS; `false`/ausente = por `POST /:id/nota-credito` (permiso
   * `nota_credito`, solo administración), que solo acepta FACTURAS. Es el
   * servicio el que cierra la puerta: sin esto, la llave del cajero abriría
   * también la nota de crédito fiscal, que es justo lo que la 0080 cerró.
   */
  desdeTicket?: boolean;
  /**
   * DÓNDE SE GRABA la venta nueva: la sucursal de la sesión, o la pedida si
   * quien llama es un jefe (`sucursalDeOperacion`).
   */
  sucursalSesion?: number;
  /**
   * QUÉ SE PUEDE TOCAR de lo que ya existe. `undefined` = sin restricción (jefe);
   * un número = solo los documentos de esa sucursal.
   *
   * Son dos cosas distintas y por eso son dos campos: el jefe GRABA en la
   * sucursal que elige y además puede TOCAR la de cualquiera; el cajero hace las
   * dos cosas únicamente en la suya. Cuando esto era un solo campo, el jefe
   * quedaba encerrado en su propia sucursal para editar y anular.
   */
  soloSuSucursal?: number;
  /** Permiso `precio_manual`: pisar el precio, la lista y el tope de descuento. */
  puedePisarPrecio?: boolean;
  /** Permiso `cargo_extra`: escribir un cargo a mano con concepto, precio e IVA libres (ver `cargo-extra.ts`). */
  puedeCargoExtra?: boolean;
  /** Rol admin/superadmin: puede fechar la venta y anular contra un turno cerrado. */
  esJefe?: boolean;
  /** El cierre automático de un cobro por QR de Mercado Pago (0126): el único que pasa el candado del cobro vivo. */
  desdeMercadoPago?: boolean;
  /** Una venta que se hizo sin internet y se está subiendo (0273, ver `registrarSinInternet`). */
  sinInternet?: SubidaSinInternet;
}

interface SubidaSinInternet {
  claveLocal: string;
  /** Cuándo se vendió: las fechas de ofertas y descuentos se miran a esa hora, y la venta se fecha así. */
  momento: Date;
  /**
   * La venta se registra COMO SE COBRÓ aunque hoy no se pueda armar igual (cambió
   * un precio, se apagó una oferta): la mercadería y la plata ya se movieron. Se
   * prueba primero sin esto; si hizo falta, el motivo queda escrito en la venta.
   */
  comoSeCobro: boolean;
}

class VentaItemDto {
  @IsInt() productoId!: number;
  @IsOptional() @IsInt() presentacionId?: number;
  /* Con techo: `1e12` unidades no es un error de tipeo del cajero, y sin `@Max`
   * el subtotal se va a Infinity y contamina cualquier suma que lo incluya. */
  @IsNumber() @Min(0) @Max(1_000_000) cantidad!: number;
  @IsOptional() @IsInt() listaId?: number;
  @IsOptional() @IsString() lista?: string;
  @IsOptional() @IsIn(ORIGENES_LISTA as unknown as string[]) listaOrigen?: string;
  @IsOptional() @IsNumber() @Min(0) precioLista?: number;
  @IsOptional() @IsNumber() @Min(0) precioUnitario?: number;
  /** PORCENTAJE. El tope del vendedor lo pone la configuración; 100 es el techo físico. */
  @IsOptional() @IsNumber() @Min(0) @Max(100) descuento?: number;
  /** Oferta aplicada por el motor del POS: referencia + nombre + importe neto. */
  @IsOptional() @IsInt() ofertaId?: number;
  @IsOptional() @IsString() oferta?: string;
  @IsOptional() @IsNumber() @Min(0) ofertaDescuento?: number;
  /*
   * `iva` NO está acá: la alícuota es del PRODUCTO y la pone el servidor (ver
   * `resolverRenglones`). Cuando la elegía el cliente, un `iva: -200` daba un
   * total negativo y una venta en cuenta corriente le BAJABA la deuda al cliente
   * — invisible en Cobranzas, que solo lista saldos positivos.
   */
}

/**
 * LOS PLANES DE CUOTAS QUE EXISTEN. Lista cerrada y no un rango: son los que
 * se ofrecen en el mostrador y los que tienen % cargado. Con un campo libre se
 * podría cobrar "en 4" sin tener porcentaje para 4, y el recargo saldría 0 sin
 * que nadie se entere -- que es la peor forma de perder plata.
 */
const PLANES_CUOTAS = [1, 3, 6] as const;

/** El renglón que agrega el plan de cuotas al cobrar: "Recargo 3 cuotas (20%)". */
const RE_RECARGO_CUOTAS = /^Recargo \d+ cuotas? \(/;
const esRecargoCuotas = (concepto?: string | null) => RE_RECARGO_CUOTAS.test(String(concepto ?? ''));

/** El % configurado para un plan. Sin plan o sin config, no hay recargo. */
function porcentajeRecargo(config: any, cuotas?: number | null): number {
  if (!cuotas) return 0;
  const v = Number(config?.[`recargoCuotas${cuotas}`]);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

class VentaExtraDto {
  @IsString() @MaxLength(120) concepto!: string;
  @IsNumber() @Min(0) @Max(100_000_000) importe!: number;
  /* Acá sí la elige el cargador —un flete no es un producto del catálogo— pero
   * solo entre las alícuotas que existen en la ley. */
  @IsOptional() @IsIn(ALICUOTAS_IVA as unknown as number[]) iva?: number;
}

class VentaPagoDto {
  @IsIn(MEDIOS_COBRO as unknown as string[]) medio!: (typeof MEDIOS_COBRO)[number];
  /**
   * Lo que se cobra por este medio, RECARGO INCLUIDO: es el número que pasa
   * por el posnet y el que tiene que cerrar contra el total de la venta.
   */
  @IsNumber() @Min(0) @Max(100_000_000) importe!: number;
  @IsOptional() @IsString() @MaxLength(120) referencia?: string;
  /**
   * EL PLAN DE CUOTAS (0100), solo para tarjeta de crédito. Del plan sale el %
   * de recargo, y del % sale cuánto de `importe` es financiación.
   *
   * El cliente manda el PLAN, nunca el porcentaje ni el monto: si mandara el
   * recargo, cualquiera podría cobrar una venta declarando que la mitad es
   * financiación. El servidor lo calcula con el % de configuración y con eso
   * arma el cargo, valida los pagos y congela el número en el cobro.
   */
  @IsOptional() @IsInt() @IsIn(PLANES_CUOTAS) cuotas?: number;
  /** A qué cuenta disponible va, cuando el medio es 'transferencia_proveedor'. */
  @IsOptional() @IsInt() cuentaDisponibleId?: number;
  /** El cliente YA le transfirió a esa cuenta más de lo que le faltaba (21/11/2026): entra entero. */
  @IsOptional() @IsBoolean() deMas?: boolean;
  /**
   * VUELTO EN EFECTIVO DE UNA TRANSFERENCIA (0258): el cliente transfirió MÁS
   * que lo que paga este renglón y la caja le devolvió la diferencia en
   * efectivo. `importe` sigue siendo lo que paga de la venta; lo transferido es
   * importe + vuelto. Solo «Transferencia» y «Transf. a proveedor», al contado y
   * con el turno de caja abierto (el vuelto sale del cajón). Ver `vuelto.ts`.
   */
  @IsOptional() @IsNumber() @Min(0) @Max(100_000_000) vuelto?: number;
  /** La nota de crédito del cambio, cuando el medio es 'nota_credito' (0236). */
  @IsOptional() @IsInt() ncVentaId?: number;
}

export class CreateVentaDto {
  @IsOptional() @IsInt() clienteId?: number;
  @IsOptional() @IsInt() sucursalId?: number;
  @IsOptional() @IsInt() usuarioId?: number;
  /**
   * EL RELEVO DE CAJA (0088): quién está físicamente en la registradora cuando
   * no es el de la sesión ("la cajera se ausenta, cobra el repositor"). El
   * AutorInterceptor NO lo toca a propósito — significa OTRO usuario, como
   * `paraUsuarioId` — y el servidor lo valida: activo y habilitado como relevo.
   */
  @IsOptional() @IsInt() operadorId?: number;
  @IsOptional() @IsInt() cajaSesionId?: number;
  @IsOptional() @IsIn(TIPOS_CREABLES as unknown as string[]) tipo?: (typeof TIPOS)[number];
  /** 'borrador' deja la venta abierta en el punto de venta. */
  @IsOptional() @IsIn(['borrador', 'confirmada']) estado?: 'borrador' | 'confirmada';
  @IsOptional() @IsIn(['contado', 'cuenta_corriente']) condicionPago?: 'contado' | 'cuenta_corriente';
  @IsOptional() @IsString() fecha?: string;
  @IsOptional() @IsString() listaPrecio?: string;
  @IsOptional() @IsString() observaciones?: string;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => VentaItemDto)
  items?: VentaItemDto[];
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => VentaExtraDto)
  extras?: VentaExtraDto[];
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => VentaPagoDto)
  pagos?: VentaPagoDto[];
  /** Venta que nace de (o cierra) un presupuesto confirmado. */
  @IsOptional() @IsInt() presupuestoId?: number;
  /**
   * DESCUENTOS CON NOMBRE aplicados al ticket, por ID. Nunca porcentajes.
   *
   * Es la misma frontera que ya rige para el precio y la lista: el cliente dice
   * CUÁL, el servidor dice CUÁNTO. Un `porcentaje` que llegara por acá sería
   * exactamente el agujero que se cerró en Ventas — se lee de la tabla, se
   * valida vigencia, sucursal, lista y permiso, y recién ahí se aplica.
   *
   * Uno por lista: dos de la misma lista competirían por los mismos renglones.
   */
  @IsOptional() @IsArray() @IsInt({ each: true }) descuentos?: number[];
}

/** Los datos cargados A MANO cuando ARCA no respondió la consulta del CUIT (0125). */
class ReceptorManualDto {
  @IsString() @MaxLength(160) nombre!: string;
  @IsIn(['responsable_inscripto', 'monotributo', 'exento', 'consumidor_final']) condicionIva!: ReceptorVenta['condicionIva'];
  @IsOptional() @IsString() @MaxLength(200) direccion?: string;
  @IsOptional() @IsString() @MaxLength(120) localidad?: string;
}

/**
 * FACTURA A UN CUIT DESDE LA CAJA (0125). Solo el CUIT: el nombre y la
 * condición de IVA los pone ARCA (el servidor consulta, no le cree a la
 * pantalla). `manual` solo cuenta si ARCA no tiene el dato a mano.
 */
class FacturaCuitDto {
  @IsString() @MaxLength(20) cuit!: string;
  @IsOptional() @ValidateNested() @Type(() => ReceptorManualDto) manual?: ReceptorManualDto;
}

class ConfirmarVentaDto {
  /** Facturar a un CUIT que no es el cliente del ticket (vendiendo a Consumidor Final). */
  @IsOptional() @ValidateNested() @Type(() => FacturaCuitDto) facturaCuit?: FacturaCuitDto;
  /**
   * Cómo se cierra: 'ticket' = liquidar (comprobante interno), 'factura' =
   * facturar (la letra la resuelve el backend según las dos condiciones de
   * IVA). Si no viene, se respeta el tipo con el que nació el borrador.
   */
  @IsOptional() @IsIn(['ticket', 'factura']) tipo?: 'ticket' | 'factura';
  @IsOptional() @IsIn(['contado', 'cuenta_corriente']) condicionPago?: 'contado' | 'cuenta_corriente';
  @IsOptional() @IsInt() cajaSesionId?: number;
  @IsOptional() @IsInt() usuarioId?: number;
  @IsOptional() @IsString() observaciones?: string;
  /** El relevo de caja (0088): quién cobra de verdad. Ver `CreateVentaDto`. */
  @IsOptional() @IsInt() operadorId?: number;
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => VentaPagoDto)
  pagos?: VentaPagoDto[];
  /** Un cambio que paga más que el ticket (0236): cómo se devuelve lo que sobra de la nota. */
  @IsOptional() @IsIn(COMO_DEVOLVER as unknown as string[]) sobranteCambio?: ComoDevolver;
}

/** UNA VENTA HECHA SIN INTERNET, tal como la guardó la PC de la caja (0273). */
class VentaSinInternetDto {
  /** El nombre propio de la venta en esa PC: subirla dos veces devuelve la misma. */
  @IsUUID() clave!: string;
  /** El ticket del servidor donde se armó, si se abrió antes del corte. */
  @IsOptional() @IsInt() ventaId?: number;
  @IsInt() sucursalId!: number;
  /** Quién vendió: puede no ser quien la sube. `usuarioId` lo pisa el servidor con el de la sesión. */
  @IsInt() vendedorId!: number;
  @IsNumber() haceSegundos!: number;
  /** El cliente se llevó el papel con código (se cobró sin conexión): se marca OFFLINE. */
  @IsOptional() @IsBoolean() offline?: boolean;
  /** Lo cobrado, recargo incluido: para reconocer si el ticket de `ventaId` ya se cobró por este mismo importe. */
  @IsNumber() @Min(0) total!: number;
  @ValidateNested() @Type(() => CreateVentaDto) ticket!: CreateVentaDto;
  @ValidateNested() @Type(() => ConfirmarVentaDto) cobro!: ConfirmarVentaDto;
}

/*
 * DELEGAR ES EL CASO EN QUE EL id NO ES EL PROPIO: se le pasa el borrador a
 * otro vendedor. Por eso el campo se llama `paraUsuarioId` y no `usuarioId` —
 * si se llamara igual que el autor, el interceptor que pone el autor del lado
 * del servidor lo pisaria y delegar terminaria delegandose a uno mismo.
 */
class DelegarVentaDto {
  @IsInt() paraUsuarioId!: number;
}

/**
 * ANULAR PIDE MOTIVO, y es obligatorio a propósito: es lo único que distingue
 * una devolución legítima de un faltante tapado. Queda en `anuladoMotivo` (0059)
 * junto a quién y cuándo.
 */
class AnularVentaDto {
  @IsString() @MaxLength(300) motivo!: string;
}

/** Un renglón que se devuelve, con cuánto de él. */
class NotaCreditoItemDto {
  @IsInt() itemId!: number;
  @IsNumber() @Min(0) @Max(1_000_000) cantidad!: number;
}

/**
 * LA NOTA DE CRÉDITO. Sin `items`, es TOTAL (todos los renglones completos más
 * los extras); con `items`, devuelve solo eso.
 *
 * `devuelveMercaderia` y `devolucion` son dos cosas distintas y por eso son
 * dos campos: una nota por un error de precio no mueve stock, y una
 * devolución de un cliente de cuenta corriente no saca plata de la caja.
 */
class NotaCreditoDto {
  @IsString() @MaxLength(300) motivo!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => NotaCreditoItemDto)
  items?: NotaCreditoItemDto[];
  /** Default `true`: lo normal es que la mercadería vuelva al depósito. */
  @IsOptional() @IsBoolean() devuelveMercaderia?: boolean;
  /**
   * CÓMO SE LE DEVUELVE LA PLATA (0236): `efectivo` sale del turno abierto,
   * `medio` va por el mismo medio con que se cobró (fuera de la caja, queda
   * anotado) y `cambio` deja la nota como crédito para la venta que se arma en
   * el momento (ver cambio.ts). Sin el campo vale `devolverEfectivo`, el tilde
   * de antes (una pestaña vieja del ERP durante el deploy).
   */
  @IsOptional() @IsIn(DEVOLUCIONES as unknown as string[]) devolucion?: Devolucion;
  /** El tilde de antes: `true` = `devolucion: 'efectivo'`. */
  @IsOptional() @IsBoolean() devolverEfectivo?: boolean;
  @IsOptional() @IsInt() usuarioId?: number;
}

class DevolverCambioDto {
  @IsIn(COMO_DEVOLVER as unknown as string[]) como!: ComoDevolver;
  @IsOptional() @IsInt() usuarioId?: number;
}

/**
 * Filtros del listado de ventas. Van por query string (es una LECTURA: se
 * comparte por link y se recarga), así que llegan como texto y se normalizan
 * en el controlador.
 */
type ListadoVentasQ = {
  desde?: string; hasta?: string;
  sucursalId?: number; usuarioId?: number; clienteId?: number; cajaSesionId?: number;
  estado?: string; medioPago?: string; origen?: string;
  conOferta?: boolean; sinFacturar?: boolean; q?: string;
  /** Las hechas sin internet (0273): todas, o las que dicen algo para revisar. */
  offline?: string;
  offset?: number; limit?: number;
  /** Quien puede ver costos recibe la rentabilidad del filtro (1/10/2026). */
  verRentabilidad?: boolean;
};

@Injectable()
export class VentasService {
  private readonly log = new Logger(VentasService.name);
  /** Para las consultas de solo lectura que viven en su propio archivo (`notas-credito.ts`). */
  get baseDeDatos() { return this.db; }
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly inv: InventarioService,
    private readonly cfg: ConfiguracionService,
    private readonly cli: ClientesService,
    private readonly caja: CajaService,
    private readonly listas: ListasService,
    private readonly ofertas: OfertasService,
    private readonly arca: ArcaService,
    private readonly ctasDisp: CuentasDisponiblesService,
  ) {}

  /* ------------------------------ Lectura ------------------------------ */

  /**
   * Importe ya cobrado de cada venta (solo cobranzas confirmadas). Se resuelve
   * en UNA consulta agrupada en vez de una por documento.
   */
  private async imputadoPorVenta(ventaIds: number[]) {
    const mapa = new Map<number, number>();
    if (!ventaIds.length) return mapa;
    const filas = await this.db
      .select({
        ventaId: cobranzaImputaciones.ventaId,
        importe: sql<number>`coalesce(sum(${cobranzaImputaciones.importe}), 0)`,
      })
      .from(cobranzaImputaciones)
      .innerJoin(cobranzas, eq(cobranzas.id, cobranzaImputaciones.cobranzaId))
      .where(and(eq(cobranzas.estado, 'confirmada'), inArray(cobranzaImputaciones.ventaId, ventaIds)))
      .groupBy(cobranzaImputaciones.ventaId);
    for (const f of filas) mapa.set(f.ventaId, Number(f.importe) || 0);
    return mapa;
  }

  async list(q: {
    clienteId?: number; sucursalId?: number; estado?: string;
    desde?: string; hasta?: string; limit?: number; incluirItems?: boolean; incluirPagos?: boolean;
  }) {
    const conds: any[] = [];
    if (q.clienteId) conds.push(eq(ventas.clienteId, Number(q.clienteId)));
    if (q.sucursalId) conds.push(eq(ventas.sucursalId, Number(q.sucursalId)));
    if (q.estado) conds.push(eq(ventas.estado, q.estado as any));
    const d = desdeDia(q.desde); if (d) conds.push(gte(ventas.fecha, d));
    const h = hastaDia(q.hasta); if (h) conds.push(lte(ventas.fecha, h));

    // Límite por defecto: el listado nunca trae la tabla entera.
    const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
    const rows = await this.db.select().from(ventas)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(ventas.id))
      .limit(limit);
    if (!rows.length) return [];

    const ids = rows.map((v) => v.id);
    const imput = await this.imputadoPorVenta(ids);

    // Los ítems se piden solo si el llamador los necesita (la lista de ventas
    // abiertas los usa para mostrar el último producto cargado); una consulta
    // para todo el lote, no una por venta.
    const [items, pagos, notas] = await Promise.all([
      q.incluirItems ? this.db.select().from(ventaItems).where(inArray(ventaItems.ventaId, ids)) : null,
      /* Con qué se pagó cada una (18/11/2026, la ficha del cliente). */
      q.incluirPagos
        ? this.db.select({ ventaId: ventaPagos.ventaId, medio: ventaPagos.medio, importe: ventaPagos.importe, cuotas: ventaPagos.cuotas })
          .from(ventaPagos).where(inArray(ventaPagos.ventaId, ids)).orderBy(ventaPagos.id)
        : null,
      /* Lo que le bajan las notas de crédito vivas, como en `cuenta()` y el listado. */
      this.db.select({ refVentaId: ventas.refVentaId, total: sql<number>`coalesce(sum(${ventas.total}), 0)` }).from(ventas)
        .where(and(inArray(ventas.refVentaId, ids), ne(ventas.estado, 'anulada'))).groupBy(ventas.refVentaId),
    ]);
    const acreditado = new Map(notas.map((n) => [Number(n.refVentaId), Number(n.total) || 0]));

    return rows.map((v) => {
      const cobrado = imput.get(v.id) ?? 0;
      /* SALDO solo tiene la de cuenta corriente viva, menos lo cobrado y lo
       * acreditado con notas de crédito (igual que la pestaña Cuenta
       * corriente). La de contado se cobró en la caja (sus pagos no son
       * imputaciones de un recibo): antes figuraba debiendo entera. */
      const vive = v.estado === 'confirmada' || v.estado === 'pendiente_cae';
      const saldo = v.condicionPago === 'contado' || esNotaCredito(v.tipo) || !vive
        ? 0
        : Math.max(0, money(v.total - cobrado - (acreditado.get(v.id) ?? 0)));
      return {
        ...v, cobrado, saldo,
        ...(items ? { items: items.filter((i) => i.ventaId === v.id) } : {}),
        ...(pagos ? { pagos: pagos.filter((p) => p.ventaId === v.id) } : {}),
      };
    });
  }

  /**
   * EL LISTADO DE VENTAS — la pregunta "¿qué se vendió?" con todos sus cortes.
   *
   * Tres cosas lo separan de `list()`, que es el primitivo que usan el POS y la
   * ficha del cliente:
   *
   *   1. PAGINADO DE VERDAD (`offset` + `total`): la tabla de ventas crece para
   *      siempre y una pantalla no puede depender de un `limit` que corta en
   *      silencio.
   *   2. Viene RESUELTA: nombres de cliente, cajero y sucursal, medios de pago,
   *      renglones y lo que descontó cada promo. Sin eso la pantalla tendría
   *      que pedir una consulta por fila.
   *   3. TOTALES DEL FILTRO ENTERO, no de la página: "vendí $X hoy" tiene que
   *      sumar las 300 ventas del día, no las 25 que se están viendo. Y suman
   *      SOLO las no anuladas — una anulada figura en la lista (hay que poder
   *      auditarla) pero no es plata que entró.
   *
   * El BORRADOR no es una venta: si no se pide un estado puntual, queda afuera
   * (los tickets abiertos viven en el Punto de venta, que es donde se retoman).
   */
  private condicionesListado(q: ListadoVentasQ) {
    const conds: any[] = [];
    if (q.sucursalId) conds.push(eq(ventas.sucursalId, Number(q.sucursalId)));
    if (q.usuarioId) conds.push(eq(ventas.usuarioId, Number(q.usuarioId)));
    if (q.clienteId) conds.push(eq(ventas.clienteId, Number(q.clienteId)));
    if (q.cajaSesionId) conds.push(eq(ventas.cajaSesionId, Number(q.cajaSesionId)));
    if (q.estado) conds.push(eq(ventas.estado, q.estado as any));
    else conds.push(ne(ventas.estado, 'borrador'));
    const d = desdeDia(q.desde); if (d) conds.push(gte(ventas.fecha, d));
    const h = hastaDia(q.hasta); if (h) conds.push(lte(ventas.fecha, h));
    /* Origen: la venta de mostrador nace sin presupuesto detrás. La que viene
     * de un pedido (mayorista cotizado o del sitio web) tiene `presupuestoId`,
     * y NO la hizo el cajero en la caja. */
    if (q.origen === 'pos') conds.push(sql`${ventas.presupuestoId} is null`);
    if (q.origen === 'presupuesto') conds.push(sql`${ventas.presupuestoId} is not null`);
    if (esDeTienda(q.origen)) {
      conds.push(sql`exists (select 1 from presupuestos p where p.id = ${ventas.presupuestoId} and p.origen = 'web'${DE_TIENDA[q.origen]})`);
    }
    /*
     * QR MERCADO PAGO, APARTE (3/10/2026, pedido del dueño): el cobro con el QR
     * de la caja se guarda como `qr` con la referencia «MP <operación>» (ver
     * mercadopago.module, `cerrarVenta`). Se distingue por eso —también las
     * ventas viejas, sin migración—: «QR Mercado Pago» son esas, y «QR /
     * billetera» las otras (un QR cobrado por fuera del sistema).
     */
    if (q.medioPago === 'qr_mp') {
      conds.push(sql`exists (select 1 from venta_pagos vp where vp.venta_id = ${ventas.id} and vp.medio = 'qr' and vp.referencia like 'MP %')`);
    } else if (q.medioPago === 'qr') {
      conds.push(sql`exists (select 1 from venta_pagos vp where vp.venta_id = ${ventas.id} and vp.medio = 'qr' and vp.referencia not like 'MP %')`);
    } else if (q.medioPago) {
      conds.push(sql`exists (select 1 from venta_pagos vp where vp.venta_id = ${ventas.id} and vp.medio = ${q.medioPago})`);
    }
    if (q.conOferta) {
      conds.push(sql`exists (select 1 from venta_items vi where vi.venta_id = ${ventas.id} and vi.oferta_id is not null)`);
    }
    /*
     * La pestaña "Sin facturar" (0073): tickets provisorios esperando ARCA.
     *
     * EXCLUYE LAS ANULADAS, igual que el contador de la pestaña. Sin eso los
     * dos no coincidían: el badge decía 0 y la lista mostraba filas, porque
     * `facturarPendiente` queda en `true` en la venta anulada (es historia de
     * por qué salió provisoria, no una tarea). La pestaña es una BANDEJA DE
     * PENDIENTES —lo que hay que emitir— y una venta anulada no se emite nunca
     * más. Importa de verdad al pasar a producción: la regla es "esta pestaña
     * tiene que estar VACÍA antes de instalar el certificado", y si limpiar
     * anulando la dejaba con filas, la regla no se podía cumplir mirando.
     */
    if (q.sinFacturar) {
      conds.push(eq(ventas.facturarPendiente, true));
      conds.push(ne(ventas.estado, 'anulada'));
    }
    if (q.offline) conds.push(q.offline === 'revisar' ? ilike(ventas.sinInternet, `%${PARA_REVISAR}%`) : ne(ventas.sinInternet, ''));
    if (q.q) {
      // Un número de ticket o un pedazo del nombre del cliente: lo que uno
      // tiene a mano cuando alguien vuelve con una bolsa y un papel.
      const t = q.q.trim();
      const digitos = t.replace(/\D/g, '');
      const ors: any[] = [ilike(clientes.nombre, `%${t}%`)];
      if (digitos) ors.push(eq(ventas.numero, Number(digitos)));
      /* El código que lleva el papel de una venta hecha sin internet (0273). */
      if (/^[0-9a-f]{6}$/i.test(t)) ors.push(sql`${ventas.claveLocal}::text like ${`${t.toLowerCase()}%`}`);
      conds.push(or(...ors));
    }
    return conds;
  }

  async listado(q: ListadoVentasQ) {
    const conds = this.condicionesListado(q);
    const donde = and(...conds);
    const limit = Math.min(Math.max(Number(q.limit) || 25, 1), 200);
    const offset = Math.max(Number(q.offset) || 0, 0);
    const vivas = and(...conds, ne(ventas.estado, 'anulada'));

    /*
     * FACTURADO vs LIQUIDADO (30/9/2026, pedido del dueño). Facturado = lo que
     * se cobró con «Facturar» (F8): facturas y sus notas de crédito, más los
     * provisorios que esperan a ARCA (se pidió factura). Liquidado = «Liquidar»
     * (F10): tickets internos y sus devoluciones. Las NC restan en su lado.
     */
    const FACTURADO = sql`(${ventas.tipo}::text like 'factura%' or (${ventas.tipo}::text like 'nota_credito_%' and ${ventas.tipo}::text <> 'nota_credito_ticket') or ${ventas.facturarPendiente})`;
    /** La mercadería con IVA de los renglones (la NC resta) y en cuántos tickets: por lista y por modalidad. */
    const IMPORTE_LISTA = sql<number>`coalesce(sum(${ventaItems.subtotal} * (1 + coalesce(${ventaItems.iva}, 21) / 100.0) * ${SIGNO_NC}), 0)`;
    const TICKETS_LISTA = sql<number>`count(distinct ${ventaItems.ventaId}) filter (where ${ventas.tipo}::text not like 'nota_credito%')::int`;
    const [filas, [tot], porMedio, [fac], porLista, porModalidad, [ren], mpTipos, porSucursal, porTienda] = await Promise.all([
      this.db.select({
        v: ventas,
        // Factura a un CUIT (0125): en el listado se ve a quién se facturó, no «Consumidor Final».
        clienteNombre: sql<string>`coalesce(${ventas.receptor}->>'nombre', ${clientes.nombre})`,
        sucursalNombre: sucursales.nombre,
        cajeroNombre: usuarios.nombre,
        /* El pedido del que nació y, si vino del sitio, de qué tienda (28/10/2026). */
        pedidoCodigo: sql<string | null>`(select p.codigo from presupuestos p where p.id = ${ventas.presupuestoId})`,
        tienda: sql<string | null>`(select coalesce(p.modo_tienda, 'mayorista') from presupuestos p where p.id = ${ventas.presupuestoId} and p.origen = 'web')`,
        /* Cómo se entregó el pedido: retiro | cadete | camioneta (3/11/2026). */
        entrega: sql<string | null>`(select p.entrega from presupuestos p where p.id = ${ventas.presupuestoId})`,
      }).from(ventas)
        .innerJoin(clientes, eq(clientes.id, ventas.clienteId))
        .leftJoin(sucursales, eq(sucursales.id, ventas.sucursalId))
        .leftJoin(usuarios, eq(usuarios.id, ventas.usuarioId))
        .where(donde)
        .orderBy(desc(ventas.fecha), desc(ventas.id))
        .limit(limit).offset(offset),

      /* Las notas de crédito viven en la misma tabla y en el mismo filtro, pero
       * NO son venta: entran con signo negativo en la plata (devolvieron) y no
       * cuentan como ticket (nadie vendió nada). Su cantidad viaja aparte, que
       * es el número que el dueño mira cuando pregunta "¿cuánto se devolvió?". */
      this.db.select({
        registros: sql<number>`count(*)::int`,
        anuladas: sql<number>`count(*) filter (where ${ventas.estado} = 'anulada')::int`,
        tickets: sql<number>`count(*) filter (where ${ventas.estado} <> 'anulada' and ${ventas.tipo}::text not like 'nota_credito%')::int`,
        notasCredito: sql<number>`count(*) filter (where ${ventas.estado} <> 'anulada' and ${ventas.tipo}::text like 'nota_credito%')::int`,
        plataAcreditada: sql<number>`coalesce(sum(${ventas.total}) filter (where ${ventas.estado} <> 'anulada' and ${ventas.tipo}::text like 'nota_credito%'), 0)`,
        plata: sql<number>`coalesce(sum(${ventas.total} * ${SIGNO_NC}) filter (where ${ventas.estado} <> 'anulada'), 0)`,
        neto: sql<number>`coalesce(sum(${ventas.subtotalNeto} * ${SIGNO_NC}) filter (where ${ventas.estado} <> 'anulada'), 0)`,
        iva: sql<number>`coalesce(sum(${ventas.ivaTotal} * ${SIGNO_NC}) filter (where ${ventas.estado} <> 'anulada'), 0)`,
        descuentos: sql<number>`coalesce(sum(${ventas.descuentoTotal} * ${SIGNO_NC}) filter (where ${ventas.estado} <> 'anulada'), 0)`,
        plataAnulada: sql<number>`coalesce(sum(${ventas.total}) filter (where ${ventas.estado} = 'anulada'), 0)`,
        // Tickets provisorios esperando ARCA, DEL FILTRO: alimenta la pestaña.
        sinFacturar: sql<number>`count(*) filter (where ${ventas.facturarPendiente} and ${ventas.estado} <> 'anulada')::int`,
      }).from(ventas)
        .innerJoin(clientes, eq(clientes.id, ventas.clienteId))
        .where(donde),

      this.db.select({
        medio: sql<string>`case when ${ventaPagos.medio} = 'qr' and ${ventaPagos.referencia} like 'MP %' then 'qr_mp' else ${ventaPagos.medio}::text end`,
        importe: sql<number>`coalesce(sum(${ventaPagos.importe}), 0)`,
      }).from(ventaPagos)
        .innerJoin(ventas, eq(ventas.id, ventaPagos.ventaId))
        .innerJoin(clientes, eq(clientes.id, ventas.clienteId))
        .where(vivas)
        .groupBy(sql`1`),

      this.db.select({
        facturado: sql<number>`coalesce(sum(${ventas.total} * ${SIGNO_NC}) filter (where ${FACTURADO}), 0)`,
        facturadoCae: sql<number>`coalesce(sum(${ventas.total} * ${SIGNO_NC}) filter (where ${FACTURADO} and ${ventas.cae} <> ''), 0)`,
        facturas: sql<number>`count(*) filter (where ${FACTURADO} and ${ventas.tipo}::text not like 'nota_credito%')::int`,
        liquidado: sql<number>`coalesce(sum(${ventas.total} * ${SIGNO_NC}) filter (where not ${FACTURADO}), 0)`,
        liquidaciones: sql<number>`count(*) filter (where not ${FACTURADO} and ${ventas.tipo}::text not like 'nota_credito%')::int`,
      }).from(ventas)
        .innerJoin(clientes, eq(clientes.id, ventas.clienteId))
        .where(vivas),

      /* POR LISTA DE PRECIOS (30/9/2026): la mercadería con IVA de cada lista
       * (la NC resta). Agrupa por la lista; el nombre es el de hoy, o el
       * congelado en el renglón si la lista ya no existe. Recargos y envíos no
       * son de ninguna lista: quedan fuera de este reparto. */
      this.db.select({
        listaId: ventaItems.listaId,
        modalidadId: sql<number | null>`max(${listasVenta.modalidadId})`,
        nombre: sql<string>`coalesce(max(${listasVenta.nombre}), max(nullif(${ventaItems.lista}, '')), 'Sin lista')`,
        importe: IMPORTE_LISTA,
        ventas: TICKETS_LISTA,
      }).from(ventaItems)
        .innerJoin(ventas, eq(ventas.id, ventaItems.ventaId))
        .innerJoin(clientes, eq(clientes.id, ventas.clienteId))
        .leftJoin(listasVenta, eq(listasVenta.id, ventaItems.listaId))
        .where(vivas)
        .groupBy(ventaItems.listaId),
      /* POR MODALIDAD (12/10/2026, pedido del dueño): lo mismo agrupado por la
       * modalidad de la lista (Minorista, Mayorista…), con los tickets contados
       * UNA vez por modalidad (un ticket con dos listas minoristas es uno). Lo
       * que no tiene lista (o la lista ya no existe) va a «Sin modalidad». */
      this.db.select({
        modalidadId: listasVenta.modalidadId,
        nombre: sql<string>`coalesce(max(${modalidadesVenta.nombre}), 'Sin modalidad')`,
        orden: sql<number>`coalesce(max(${modalidadesVenta.orden}), 999)`,
        importe: IMPORTE_LISTA,
        ventas: TICKETS_LISTA,
      }).from(ventaItems)
        .innerJoin(ventas, eq(ventas.id, ventaItems.ventaId))
        .innerJoin(clientes, eq(clientes.id, ventas.clienteId))
        .leftJoin(listasVenta, eq(listasVenta.id, ventaItems.listaId))
        .leftJoin(modalidadesVenta, eq(modalidadesVenta.id, listasVenta.modalidadId))
        .where(vivas)
        .groupBy(listasVenta.modalidadId),

      /* RENTABILIDAD DEL FILTRO (1/10/2026, pedido del dueño): la mercadería
       * SIN IVA contra el costo CONGELADO al vender (0072) — la misma cuenta
       * que Gerencia › Métricas. Los renglones sin costo (anteriores a 0072)
       * no entran en el margen, y se dice cuántos son. Las NC restan. Solo
       * para quien puede ver costos: el margen es el dato más sensible. */
      q.verRentabilidad
        ? this.db.select({
          ventaNeta: sql<number>`coalesce(sum(${ventaItems.subtotal} * ${SIGNO_NC}), 0)`,
          ventaCosteada: sql<number>`coalesce(sum(${ventaItems.subtotal} * ${SIGNO_NC}) filter (where ${ventaItems.costoUnitario} is not null), 0)`,
          costo: sql<number>`coalesce(sum(${ventaItems.cantidad} * ${ventaItems.costoUnitario} * ${SIGNO_NC}), 0)`,
          ivaAbsorbido: sql<number>`coalesce(sum(${ventaItems.cantidad} * ${ventaItems.ivaAbsorbidoUnitario} * ${SIGNO_NC}), 0)`,
          renglones: sql<number>`count(*) filter (where ${ventas.tipo}::text not like 'nota_credito%')::int`,
          sinCosto: sql<number>`count(*) filter (where ${ventaItems.costoUnitario} is null and ${ventas.tipo}::text not like 'nota_credito%')::int`,
        }).from(ventaItems)
          .innerJoin(ventas, eq(ventas.id, ventaItems.ventaId))
          .innerJoin(clientes, eq(clientes.id, ventas.clienteId))
          .where(vivas)
        : Promise.resolve([null]),

      /* LO COBRADO POR EL QR DE MERCADO PAGO, POR CÓMO PAGÓ EL CLIENTE (0131,
       * 3/10/2026, pedido del dueño): dinero en cuenta / débito / crédito, con
       * lo que descontó Mercado Pago y lo que quedó. `sinDatos` = cobros cuyo
       * detalle todavía no se pudo leer (se completan solos). */
      this.db.select({
        tipo: sql<string>`coalesce(nullif(${mpCobros.pagoInfo}->>'tipo', ''), 'sin_datos')`,
        cobros: sql<number>`count(*)::int`,
        importe: sql<number>`coalesce(sum(${mpCobros.monto}), 0)`,
        enCuotas: sql<number>`count(*) filter (where coalesce((${mpCobros.pagoInfo}->>'cuotas')::int, 1) > 1)::int`,
        comision: sql<number>`coalesce(sum((${mpCobros.pagoInfo}->>'comision')::numeric), 0)`,
        neto: sql<number>`coalesce(sum((${mpCobros.pagoInfo}->>'neto')::numeric), 0)`,
        sinComision: sql<number>`count(*) filter (where ${mpCobros.pagoInfo}->>'comision' is null)::int`,
      }).from(mpCobros)
        .innerJoin(ventas, eq(ventas.id, mpCobros.ventaId))
        .innerJoin(clientes, eq(clientes.id, ventas.clienteId))
        .where(and(vivas, eq(mpCobros.estado, 'pagado')))
        .groupBy(sql`1`),

      /* POR SUCURSAL (15/10/2026, pedido del dueño): lo vendido de cada local
       * con la MISMA cuenta que «Vendido» (total con IVA, la NC resta) y sus
       * tickets (las notas no cuentan): las sucursales suman ese total. */
      this.db.select({
        sucursalId: ventas.sucursalId,
        nombre: sql<string>`coalesce(max(${sucursales.nombre}), 'Sin sucursal')`,
        importe: sql<number>`coalesce(sum(${ventas.total} * ${SIGNO_NC}), 0)`,
        tickets: sql<number>`count(*) filter (where ${ventas.tipo}::text not like 'nota_credito%')::int`,
      }).from(ventas)
        .innerJoin(clientes, eq(clientes.id, ventas.clienteId))
        .leftJoin(sucursales, eq(sucursales.id, ventas.sucursalId))
        .where(vivas)
        .groupBy(ventas.sucursalId),

      /* POR TIENDA (28/10/2026), solo en Ventas online: cada tienda con la misma
       * cuenta que «Vendido» y sus tickets. */
      esDeTienda(q.origen)
        ? this.db.select({
          tienda: sql<string>`(select coalesce(p.modo_tienda, 'mayorista') from presupuestos p where p.id = ${ventas.presupuestoId})`,
          importe: sql<number>`coalesce(sum(${ventas.total} * ${SIGNO_NC}), 0)`,
          tickets: sql<number>`count(*) filter (where ${ventas.tipo}::text not like 'nota_credito%')::int`,
        }).from(ventas)
          .innerJoin(clientes, eq(clientes.id, ventas.clienteId))
          .where(vivas)
          .groupBy(sql`1`)
        : [],
    ]);

    const ids = filas.map((f) => f.v.id);
    const [pagos, agg, imput, notas, cobrosMp] = ids.length
      ? await Promise.all([
        this.db.select().from(ventaPagos).where(inArray(ventaPagos.ventaId, ids)),
        this.db.select({
          ventaId: ventaItems.ventaId,
          renglones: sql<number>`count(*)::int`,
          unidades: sql<number>`coalesce(sum(${ventaItems.cantidad}), 0)`,
          ofertaDescuento: sql<number>`coalesce(sum(${ventaItems.ofertaDescuento}), 0)`,
          // Los nombres CONGELADOS al vender: el ticket viejo dice qué promo se
          // le aplicó aunque hoy esa oferta ya no exista.
          ofertas: sql<string[]>`array_remove(array_agg(distinct nullif(${ventaItems.oferta}, '')), null)`,
          listas: sql<string[]>`array_remove(array_agg(distinct nullif(${ventaItems.lista}, '')), null)`,
        }).from(ventaItems).where(inArray(ventaItems.ventaId, ids)).groupBy(ventaItems.ventaId),
        this.imputadoPorVenta(ids),
        /* Lo que las notas de crédito le sacaron a cada venta de la página.
         * Se consulta aparte porque las notas pueden ser de OTRA página o de
         * otro filtro: el saldo de la fila no puede depender de si la nota
         * entró o no en la misma consulta. */
        this.db.select({
          refVentaId: ventas.refVentaId,
          total: sql<number>`coalesce(sum(${ventas.total}), 0)`,
        }).from(ventas)
          .where(and(inArray(ventas.refVentaId, ids), ne(ventas.estado, 'anulada')))
          .groupBy(ventas.refVentaId),
        this.db.select({ ventaId: mpCobros.ventaId, pagoInfo: mpCobros.pagoInfo }).from(mpCobros)
          .where(and(inArray(mpCobros.ventaId, ids), eq(mpCobros.estado, 'pagado'))),
      ])
      : [[], [], new Map<number, number>(), [], []];
    const infoMpDe = new Map<number, any>((cobrosMp as any[]).map((x) => [x.ventaId, x.pagoInfo]));

    const registros = Number(tot?.registros) || 0;
    const tickets = Number(tot?.tickets) || 0;
    const plata = money(Number(tot?.plata));
    const acreditadoDe = new Map<number, number>(
      (notas as any[]).map((n) => [Number(n.refVentaId), Number(n.total) || 0]),
    );
    return {
      filas: filas.map(({ v, clienteNombre, sucursalNombre, cajeroNombre, pedidoCodigo, tienda, entrega }) => {
        const a = agg.find((x: any) => x.ventaId === v.id);
        const cobrado = imput.get(v.id) ?? 0;
        const acreditado = acreditadoDe.get(v.id) ?? 0;
        return {
          ...v,
          clienteNombre,
          sucursalNombre: sucursalNombre ?? '—',
          cajeroNombre: cajeroNombre ?? '—',
          cobrado,
          acreditado: money(acreditado),
          /* UNA NOTA DE CRÉDITO NO TIENE SALDO: no se cobra. Poner acá su
           * total la haría ver como deuda del cliente, que es exactamente lo
           * contrario de lo que dice el comprobante. */
          saldo: esNotaCredito(v.tipo) ? 0 : money(v.total - cobrado - acreditado),
          medios: pagos.filter((p: any) => p.ventaId === v.id)
            .map((p: any) => {
              const esMp = p.medio === 'qr' && /^MP /.test(String(p.referencia ?? ''));
              const i = esMp ? infoMpDe.get(v.id) : null;
              /* Con qué pagó por el QR (0131). La comisión y el neto viajan; el
               * controlador los saca para el que no es jefe. */
              return {
                medio: esMp ? 'qr_mp' : p.medio, importe: p.importe,
                ...(i ? { mp: { tipo: i.tipo ?? '', cuotas: i.cuotas ?? 1, comision: i.comision ?? null, interesCliente: i.interesCliente ?? 0, neto: i.neto ?? null } } : {}),
              };
            }),
          renglones: Number(a?.renglones) || 0,
          unidades: money(Number(a?.unidades)),
          ofertaDescuento: money(Number(a?.ofertaDescuento)),
          ofertas: a?.ofertas ?? [],
          listas: a?.listas ?? [],
          /** De mostrador o nacida de un pedido: la pantalla lo distingue. */
          origen: v.presupuestoId ? 'presupuesto' : 'pos',
          pedidoCodigo,
          /** De qué tienda online vino ('minorista' | 'mayorista'), o null. */
          tienda,
          /** Cómo se entregó el pedido del que nació ('retiro' | 'cadete' | 'camioneta'), o null. */
          entrega,
        };
      }),
      // `total` es de lo que MATCHEA (incluidas las anuladas): es el universo
      // que el paginado recorre.
      total: registros,
      paginado: { offset, limit },
      totales: {
        registros,
        tickets,
        anuladas: Number(tot?.anuladas) || 0,
        plata,
        neto: money(Number(tot?.neto)),
        iva: money(Number(tot?.iva)),
        descuentos: money(Number(tot?.descuentos)),
        plataAnulada: money(Number(tot?.plataAnulada)),
        notasCredito: Number(tot?.notasCredito) || 0,
        plataAcreditada: money(Number(tot?.plataAcreditada)),
        promedio: tickets ? money(plata / tickets) : 0,
        sinFacturar: Number(tot?.sinFacturar) || 0,
        /* El QR de Mercado Pago por cómo pagó el cliente (0131). */
        mercadoPago: (() => {
          const filasT = (mpTipos as any[]).map((t) => ({
            tipo: t.tipo, cobros: Number(t.cobros) || 0, importe: money(Number(t.importe)), enCuotas: Number(t.enCuotas) || 0,
            comision: money(Number(t.comision)), neto: money(Number(t.neto)), sinComision: Number(t.sinComision) || 0,
          })).sort((a, b) => b.importe - a.importe);
          if (!filasT.length) return null;
          const suma = (k: 'cobros' | 'importe' | 'comision' | 'neto' | 'sinComision') => filasT.reduce((a, x) => a + x[k], 0);
          return { cobros: suma('cobros'), importe: money(suma('importe')), comision: money(suma('comision')), neto: money(suma('neto')), sinComision: suma('sinComision'), porTipo: filasT };
        })(),
        /* Con el % de cada medio sobre lo cobrado (1/10/2026), de mayor a menor. */
        porMedio: (() => {
          const filasM = porMedio.map((m) => ({ medio: m.medio, importe: money(Number(m.importe)) }));
          const base = filasM.reduce((a, x) => a + Math.max(0, x.importe), 0);
          return filasM
            .map((x) => ({ ...x, pct: base > 0 ? Math.round((Math.max(0, x.importe) / base) * 1000) / 10 : null }))
            .sort((a, b) => b.importe - a.importe);
        })(),
        rentabilidad: ren ? (() => {
          const ventaCosteada = money(Number(ren.ventaCosteada)); const costo = money(Number(ren.costo));
          const margen = money(ventaCosteada - costo);
          return {
            ventaNeta: money(Number(ren.ventaNeta)), ventaCosteada, costo, margen,
            margenPct: ventaCosteada > 0 ? Math.round((margen / ventaCosteada) * 1000) / 10 : null,
            markupPct: costo > 0 ? Math.round((margen / costo) * 1000) / 10 : null,
            ivaAbsorbido: money(Number(ren.ivaAbsorbido)),
            renglones: Number(ren.renglones) || 0, sinCosto: Number(ren.sinCosto) || 0,
          };
        })() : null,
        facturacion: (() => {
          const f = money(Number(fac?.facturado)); const l = money(Number(fac?.liquidado));
          const base = f + l;
          const pct = (x: number) => (base > 0 ? Math.round((x / base) * 1000) / 10 : null);
          return {
            facturado: f, facturadoCae: money(Number(fac?.facturadoCae)), facturadoSinCae: money(f - Number(fac?.facturadoCae)),
            facturas: Number(fac?.facturas) || 0, pctFacturado: pct(f),
            liquidado: l, liquidaciones: Number(fac?.liquidaciones) || 0, pctLiquidado: pct(l),
          };
        })(),
        /* Cada tienda con su % de lo vendido y su ticket promedio (solo en Ventas online). */
        porTienda: porTienda
          .map((x) => {
            const importe = money(Number(x.importe)); const tk = Number(x.tickets) || 0;
            return { tienda: x.tienda, importe, tickets: tk, promedio: tk ? money(importe / tk) : 0, pct: plata > 0 ? Math.round((importe / plata) * 1000) / 10 : null };
          })
          .sort((a, b) => b.importe - a.importe),
        /* Cada sucursal con su % de lo vendido y su ticket promedio, de mayor a menor. */
        porSucursal: porSucursal
          .map((x) => {
            const importe = money(Number(x.importe)); const tk = Number(x.tickets) || 0;
            return { sucursalId: x.sucursalId, nombre: x.nombre, importe, tickets: tk, promedio: tk ? money(importe / tk) : 0, pct: plata > 0 ? Math.round((importe / plata) * 1000) / 10 : null };
          })
          .sort((a, b) => b.importe - a.importe),
        /* Cada modalidad con su % del total y, adentro, sus listas con su % de la modalidad. */
        porModalidad: (() => {
          const pctDe = (x: number, base: number) => (base > 0 ? Math.round((x / base) * 1000) / 10 : null);
          const base = porModalidad.reduce((a, m) => a + money(Number(m.importe)), 0);
          return porModalidad
            .map((m) => {
              const importe = money(Number(m.importe));
              const listas = porLista
                .filter((l) => (l.modalidadId ?? null) === (m.modalidadId ?? null))
                .map((l) => ({ listaId: l.listaId, nombre: l.nombre, importe: money(Number(l.importe)), ventas: Number(l.ventas) || 0 }))
                .map((l) => ({ ...l, pct: pctDe(l.importe, importe) }))
                .sort((a, b) => b.importe - a.importe);
              return { modalidadId: m.modalidadId, nombre: m.nombre, orden: Number(m.orden), importe, ventas: Number(m.ventas) || 0, pct: pctDe(importe, base), listas };
            })
            .sort((a, b) => b.importe - a.importe || a.orden - b.orden);
        })(),
      },
    };
  }

  /**
   * SEGÚN MERCADO PAGO (19/11/2026): los atados de la Conciliación MP de los
   * renglones de pago de esta venta (con la caja del QR, si vino de un QR del
   * local) y, si algún renglón lo es, los cobros con el QR del ERP. Si algo
   * falla, el detalle de la venta sale igual, sin esta parte.
   */
  private async lecturaMp(ventaId: number, conQrDelErp: boolean): Promise<{ atados: FilaAtado[]; cobrosQr: CobroQr[] }> {
    try {
      const [a, c]: any[] = await Promise.all([
        this.db.execute(sql`
          select ce.venta_pago_id as "ventaPagoId", mc.tipo as atado, mc.motivo, ce.medio_anterior as "medioAnterior",
            m.id, m.estado, m.familia, m.tipo, m.metodo, m.cuotas, m.bruto, m.devuelto,
            (select cj.nombre from mp_cajas cj where m.pos_id <> '' and cj.mp_pos_id = m.pos_id order by cj.id limit 1) as caja
          from venta_pagos vp
            join mp_conciliacion_erp ce on ce.venta_pago_id = vp.id
            join mp_conciliaciones mc on mc.id = ce.conciliacion_id
            left join mp_movimientos m on m.conciliacion_id = ce.conciliacion_id
          where vp.venta_id = ${ventaId}
          order by m.fecha nulls last, m.id`),
        conQrDelErp
          ? this.db.execute(sql`
            select co.payment_id as "paymentId", co.order_id as "orderId", co.pago_info as info, co.monto, cj.nombre as caja
            from mp_cobros co join mp_cajas cj on cj.id = co.caja_id
            where co.venta_id = ${ventaId} and co.estado = 'pagado'`)
          : { rows: [] },
      ]);
      return { atados: a.rows ?? [], cobrosQr: c.rows ?? [] };
    } catch (e) {
      this.log.warn(`Venta ${ventaId}: no se pudo leer lo de Mercado Pago: ${(e as Error).message}`);
      return { atados: [], cobrosQr: [] };
    }
  }

  async get(id: number) {
    const [v] = await this.db.select().from(ventas).where(eq(ventas.id, id)).limit(1);
    if (!v) throw new NotFoundException('Venta inexistente.');
    const [items, extras, pagosFilas, imput, nc] = await Promise.all([
      this.db.select().from(ventaItems).where(eq(ventaItems.ventaId, id)).orderBy(ventaItems.id),
      this.db.select().from(ventaExtras).where(eq(ventaExtras.ventaId, id)).orderBy(ventaExtras.id),
      this.db.select().from(ventaPagos).where(eq(ventaPagos.ventaId, id)),
      this.imputadoPorVenta([id]),
      this.acreditado(id),
    ]);
    /* Cada renglón de pago con lo que dijo Mercado Pago (`mp-del-pago.ts`). Un
     * borrador sin pagos —el autoguardado del ticket— no consulta nada. */
    const mpFilas = pagosFilas.length
      ? await this.lecturaMp(id, pagosFilas.some((p) => p.medio === 'qr' && p.referencia.startsWith('MP ')))
      : { atados: [], cobrosQr: [] };
    const mpDe = mpDeLosRenglones(pagosFilas, mpFilas.atados, mpFilas.cobrosQr);
    /* La transferencia que fue directo a un proveedor (0246): a quién, para poder deshacerla desde acá. */
    const directos = new Map(pagosFilas.some((p) => p.medio === 'transferencia_proveedor')
      ? (await this.db.select({ ventaPagoId: proveedorPagos.ventaPagoId, proveedor: proveedores.nombre })
        .from(proveedorPagos).innerJoin(proveedores, eq(proveedores.id, proveedorPagos.proveedorId))
        .where(and(inArray(proveedorPagos.ventaPagoId, pagosFilas.map((p) => p.id)), eq(proveedorPagos.estado, 'activo'))))
        .map((x) => [x.ventaPagoId, x.proveedor])
      : []);
    const pagos = pagosFilas.map((p) => ({ ...p, mp: mpDe.get(p.id) ?? null, directoA: directos.get(p.id) ?? null }));
    const cobrado = imput.get(id) ?? 0;

    /*
     * LAS SIETE LECTURAS SUELTAS, DE UNA SOLA VEZ.
     *
     * Ninguna depende de otra: todas salen de la fila de la venta que ya se
     * tiene. Pedirlas en fila era pagar siete viajes a la base uno después del
     * otro, y esta ficha se arma en CADA autoguardado del ticket (una vez por
     * tecla, con retardo) y en cada cobro. Con la base en otro contenedor,
     * cada viaje son milisegundos que se suman mientras la caja espera.
     */
    const prodIds = [...new Set(items.map((i) => i.productoId))];
    const presIds = [...new Set(items.map((i) => i.presentacionId).filter(Boolean) as number[])];
    const nada: any[] = [];
    const [[origen], filasProd, filasPres, [cli], [suc], [usr], [cobrador], usadoEn] = await Promise.all([
      /* Si ESTE comprobante es una nota, de quién viene: el detalle y el
       * impreso tienen que decir a qué factura ajusta. */
      v.refVentaId
        ? this.db.select({
          id: ventas.id, tipo: ventas.tipo, puntoVenta: ventas.puntoVenta,
          numero: ventas.numero, fecha: ventas.fecha, total: ventas.total,
        }).from(ventas).where(eq(ventas.id, v.refVentaId)).limit(1)
        : nada,
      /*
       * Los NOMBRES, que hasta acá no venían: el ticket se reimprime desde el
       * listado y desde el POS, y sin esto salía "#12" en lugar del producto y
       * sin el nombre del cliente. El nombre del producto NO está congelado en
       * el renglón (a diferencia de la lista y la oferta), así que se resuelve
       * al leer: si alguien renombró el producto, el ticket reimpreso dice el
       * nombre de hoy — que es el que el cliente reconoce en la góndola.
       */
      prodIds.length
        ? this.db.select({ id: productos.id, nombre: productos.nombre, tipo: productos.tipo })
          .from(productos).where(inArray(productos.id, prodIds))
        : nada,
      presIds.length
        ? this.db.select({ id: presentaciones.id, tamKg: presentaciones.tamKg })
          .from(presentaciones).where(inArray(presentaciones.id, presIds))
        : nada,
      /* Los datos FISCALES del cliente, no solo el nombre: una factura impresa
       * los lleva por ley (documento, condición frente al IVA y domicilio), y
       * el QR de la RG 4892 necesita tipo y número de documento. */
      this.db.select({
        nombre: clientes.nombre,
        tipoDoc: clientes.tipoDoc,
        numeroDoc: clientes.numeroDoc,
        condicionIva: clientes.condicionIva,
        direccion: clientes.direccion,
        localidad: clientes.localidad,
      }).from(clientes).where(eq(clientes.id, v.clienteId)).limit(1),
      /* El domicilio va junto al nombre porque la FACTURA lleva el domicilio
       * comercial del punto de venta que la emitió (0077), no uno solo de la
       * empresa: la de Belgrano 728 tiene que decir Belgrano 728. */
      v.sucursalId
        ? this.db.select({
          nombre: sucursales.nombre,
          direccion: sucursales.direccion,
          puntoVenta: sucursales.puntoVenta,
        }).from(sucursales).where(eq(sucursales.id, v.sucursalId)).limit(1)
        : nada,
      v.usuarioId
        ? this.db.select({ nombre: usuarios.nombre })
          .from(usuarios).where(eq(usuarios.id, v.usuarioId)).limit(1)
        : nada,
      /* Quién COBRÓ, cuando no es quien armó (0060/0088): con el relevo de
       * caja esta es LA respuesta a "¿quién cerró esta venta?". */
      v.cobradoPor && v.cobradoPor !== v.usuarioId
        ? this.db.select({ nombre: usuarios.nombre })
          .from(usuarios).where(eq(usuarios.id, v.cobradoPor)).limit(1)
        : nada,
      /* La nota de un cambio (0236): en qué venta se usó. */
      v.cambio
        ? this.db.select({
          id: ventas.id, tipo: ventas.tipo, puntoVenta: ventas.puntoVenta, numero: ventas.numero,
          fecha: ventas.fecha, estado: ventas.estado, importe: ventaPagos.importe,
        }).from(ventaPagos).innerJoin(ventas, eq(ventas.id, ventaPagos.ventaId))
          .where(eq(ventaPagos.ncVentaId, id)).orderBy(ventas.id)
        : nada,
    ]);
    const prods = new Map<number, { nombre: string; tipo: string }>();
    for (const p of filasProd) prods.set(p.id, { nombre: p.nombre, tipo: p.tipo });
    const tamDe = new Map<number, number>();
    for (const p of filasPres) tamDe.set(p.id, p.tamKg);
    const tam = (kg: number) => (kg < 1 ? `${Math.round(kg * 1000)} g` : `${kg} kg`);

    const devueltoRenglon = this.devueltoPorRenglon(items, nc.renglonesNotas);
    const itemsSalida = items.map((it) => {
      const p = prods.get(it.productoId);
      const kg = it.presentacionId ? tamDe.get(it.presentacionId) : undefined;
      const base = p?.nombre ?? `#${it.productoId}`;
      /* Cuánto de ESTE renglón ya volvió por una nota anterior. Sale del mismo
       * cálculo que valida la nota nueva (`acreditado()`), así que la pantalla
       * no puede ofrecer una cantidad que la API vaya a rechazar. */
      const devuelto = devueltoRenglon.get(it.id) ?? 0;
      return {
        ...it,
        nombre: kg !== undefined ? `${base} · ${tam(kg)}` : base,
        unidad: kg !== undefined ? 'paq.' : (p?.tipo === 'granel' ? 'kg' : 'u.'),
        devuelto: money(devuelto),
        devolvible: money(Number(it.cantidad) - devuelto),
      };
    });

    /* ¿Queda MERCADERÍA sin acreditar? Es la pregunta que decide si se puede
     * emitir otra nota — ver el comentario de `acreditable` más abajo. */
    const quedaAlgo = itemsSalida.some((it) => it.devolvible > 0.0001)
      || (extras.length > 0 && !nc.extras);

    /* El mismo perdón del centavo que hace `cuenta()`, y por la misma razón:
     * si ya no queda nada que devolver, lo que sobra es redondeo del IVA, no
     * deuda. Hasta un centavo por nota emitida. */
    const saldoCrudo = money(v.total - cobrado - nc.total);
    const saldoReal = !quedaAlgo && saldoCrudo > 0 && saldoCrudo <= 0.01 * nc.notas.length + 1e-9
      ? 0
      : saldoCrudo;

    /* Factura a un CUIT (0125): el papel lleva al comprador congelado, no al
     * cliente de la venta («Consumidor Final») ni a como esté hoy ese cliente. */
    const comprador = v.receptor ? this.compradorDe(cli ?? {}, v.receptor) : cli;
    return {
      ...v,
      clienteNombre: comprador?.nombre ?? '—',
      cliente: comprador ?? null,
      /* El QR de la RG 4892, ya armado. Lo calcula la API porque acá viven la
       * tabla de códigos y el CUIT del certificado; el navegador solo lo
       * dibuja. `null` = este comprobante no lleva QR (ticket interno, o sin
       * CAE todavía). */
      qrArca: urlQrFiscal({
        tipo: v.tipo, puntoVenta: v.puntoVenta, numero: v.numero,
        fecha: v.facturaFecha ?? v.fecha, total: v.total, cae: v.cae,
        receptor: comprador ? { tipoDoc: comprador.tipoDoc, numeroDoc: comprador.numeroDoc } : null,
      }),
      codigoComprobante: codigoComprobante(v.tipo),
      sucursalNombre: suc?.nombre ?? '—',
      /* Vacío si la sucursal no lo tiene cargado: el impreso cae al de la
       * empresa, que es lo correcto mientras haya un solo local. */
      sucursalDireccion: suc?.direccion ?? '',
      cajeroNombre: usr?.nombre ?? '—',
      cobradoPorNombre: cobrador?.nombre ?? '',
      items: itemsSalida,
      extras,
      pagos,
      cobrado,
      /* El saldo descuenta las notas, igual que `cuenta()` y que el listado:
       * si la mitad de la venta volvió, el cliente no debe el total. Una nota
       * no tiene saldo propio — no se cobra. */
      saldo: esNotaCredito(v.tipo) ? 0 : saldoReal,
      /* Las notas de crédito de esta venta y lo que queda por acreditar: es lo
       * que decide si el botón "Nota de crédito" se puede apretar. */
      notas: nc.notas,
      acreditado: money(nc.total),
      /*
       * LO QUE QUEDA POR ACREDITAR SE MIDE EN MERCADERÍA, NO EN PLATA.
       *
       * Partir un comprobante en dos notas redondea el IVA dos veces, así que
       * la suma de las notas puede quedar un centavo abajo del total. Ese
       * centavo NO es algo que se pueda devolver: no hay renglón que lo
       * respalde, y una nota de un centavo la rechazaría ARCA. Cuando no queda
       * ni una unidad ni un cargo sin acreditar, esto es cero y el botón se
       * apaga.
       */
      acreditable: quedaAlgo ? money(v.total - nc.total) : 0,
      /* Si los otros cargos ya se devolvieron: la pantalla de la nota no los
       * tiene que volver a sumar en su vista previa. */
      extrasAcreditados: nc.extras,
      origen: origen ?? null,
      /* El cambio (0236): dónde se usó la nota, lo devuelto y lo que le queda. */
      cambio: v.cambio
        ? {
          usadoEn,
          efectivo: v.cambioEfectivo,
          medio: v.cambioMedio,
          saldo: saldoDelCambio({
            total: v.total, cambioEfectivo: v.cambioEfectivo, cambioMedio: v.cambioMedio,
            usado: usadoEn.filter((u: any) => u.estado !== 'anulada').reduce((a: number, u: any) => a + u.importe, 0),
          }),
        }
        : null,
      cotizados: await this.cotizadosDelBorrador(v),
    };
  }

  /**
   * LO QUE CUBRE EL PRECIO GARANTIZADO, para la caja (6/11/2026). Solo en un
   * borrador que cierra un presupuesto confirmado: por artículo, cuánto entra al
   * precio cotizado. La caja parte el renglón cuando el cliente lleva más, y el
   * servidor lo vuelve a medir igual (`resolverRenglones`).
   */
  private async cotizadosDelBorrador(v: { estado: string; presupuestoId: number | null; clienteId: number }) {
    if (v.estado !== 'borrador' || !v.presupuestoId) return [];
    try {
      const mapa = await this.congeladosDePresupuesto(v.presupuestoId, v.clienteId, null);
      return [...mapa].map(([clave, c]) => ({ clave, cantidad: c.cantidad, precioLista: c.precioLista }));
    } catch {
      return [];
    }
  }

  /**
   * Lo que las notas de crédito de una venta ya devolvieron: cuánta plata en
   * total y cuántas unidades de cada renglón.
   *
   * Vive en un solo lugar a propósito. Lo usan el detalle (para mostrar cuánto
   * queda) y `notaCredito()` (para no dejar acreditar de más): si fueran dos
   * cuentas distintas, la pantalla ofrecería devolver algo que la API rechaza.
   * Las notas ANULADAS no cuentan — nunca existieron.
   */
  /**
   * `db` es un parámetro para poder recalcular esto DENTRO de la transacción de
   * `notaCredito`, con la venta original ya tomada con candado: es la cuenta
   * que decide cuánto queda por acreditar, y leerla afuera es lo que permitía
   * que dos notas simultáneas devolvieran el 200%. Por defecto lee suelto, que
   * es lo que necesitan la ficha de la venta y el listado.
   */
  private async acreditado(ventaId: number, db: any = this.db) {
    const notas = await db.select({
      id: ventas.id, tipo: ventas.tipo, puntoVenta: ventas.puntoVenta, numero: ventas.numero,
      fecha: ventas.fecha, total: ventas.total, cae: ventas.cae,
      facturarPendiente: ventas.facturarPendiente, observaciones: ventas.observaciones,
    }).from(ventas)
      .where(and(eq(ventas.refVentaId, ventaId), ne(ventas.estado, 'anulada')))
      .orderBy(ventas.id);

    const porClave = new Map<string, number>();
    let total = 0;
    let extras = false;
    let renglonesNotas: any[] = [];
    for (const n of notas) total += n.total;
    if (notas.length) {
      const ids = notas.map((n) => n.id);
      const [its, exs] = await Promise.all([
        db.select().from(ventaItems).where(inArray(ventaItems.ventaId, ids)),
        db.select({ id: ventaExtras.id }).from(ventaExtras)
          .where(inArray(ventaExtras.ventaId, ids)).limit(1),
      ]);
      renglonesNotas = its;
      for (const it of its) {
        const k = `${it.productoId}:${it.presentacionId ?? ''}`;
        porClave.set(k, (porClave.get(k) ?? 0) + Number(it.cantidad));
      }
      /* Los otros cargos se devuelven UNA sola vez: el envío no se cobró por
       * renglón. Si ya viajaron en una nota anterior, no vuelven a viajar. */
      extras = exs.length > 0;
    }
    return { notas, porClave, renglonesNotas, total: money(total), extras };
  }

  /**
   * CUÁNTO VOLVIÓ DE CADA RENGLÓN (26/9/2026). Se contaba por PRODUCTO y se
   * topeaba por RENGLÓN: con el mismo aceite en dos renglones (2 y 3 u.),
   * devolver el primero entero dejaba al segundo con "quedan 1" en vez de 3.
   *
   * Las notas nuevas guardan de qué renglón vienen (`refItemId`). Las viejas no
   * lo tienen: su cantidad se reparte entre los renglones de ese producto en
   * orden, sin pasarse de lo que cada uno llevaba — el total por producto
   * sigue siendo exacto, que es lo que importa para no devolver de más.
   */
  private devueltoPorRenglon(items: any[], renglonesNotas: any[]) {
    const porRenglon = new Map<number, number>();
    const sinRenglon = new Map<string, number>();
    const ids = new Set(items.map((it) => it.id));
    for (const n of renglonesNotas) {
      const cant = Number(n.cantidad) || 0;
      if (n.refItemId != null && ids.has(n.refItemId)) {
        porRenglon.set(n.refItemId, (porRenglon.get(n.refItemId) ?? 0) + cant);
      } else {
        const k = `${n.productoId}:${n.presentacionId ?? ''}`;
        sinRenglon.set(k, (sinRenglon.get(k) ?? 0) + cant);
      }
    }
    for (const it of [...items].sort((a, b) => a.id - b.id)) {
      const k = `${it.productoId}:${it.presentacionId ?? ''}`;
      const resto = sinRenglon.get(k) ?? 0;
      if (!(resto > 0)) continue;
      const cabe = Math.max(0, Math.min(resto, Number(it.cantidad) - (porRenglon.get(it.id) ?? 0)));
      porRenglon.set(it.id, (porRenglon.get(it.id) ?? 0) + cabe);
      sinRenglon.set(k, resto - cabe);
    }
    return porRenglon;
  }

  /**
   * Cuenta corriente del cliente: saldo global + los comprobantes que todavía
   * deben algo. Es lo que consume la pantalla de cobranzas para imputar.
   *
   * LAS NOTAS DE CRÉDITO NO SON UN COMPROBANTE MÁS: no se cobran, se
   * DESCUENTAN. Por eso no aparecen en la lista para imputarles un pago —
   * bajan el saldo del comprobante que ajustan, exactamente igual que una
   * cobranza. Si se las dejara sumar, devolver mercadería aumentaría la deuda.
   */
  async cuenta(clienteId: number) {
    const cliente = await this.cli.get(clienteId);

    const todos = await this.db.select().from(ventas)
      .where(and(
        eq(ventas.clienteId, clienteId),
        eq(ventas.estado, 'confirmada'),
        eq(ventas.condicionPago, 'cuenta_corriente'),
      ))
      .orderBy(ventas.fecha, ventas.id);

    /* Lo acreditado por notas, agrupado por la venta que ajustan. */
    const notas = todos.filter((v) => esNotaCredito(v.tipo));
    const pendientes = todos.filter((v) => !esNotaCredito(v.tipo));
    const acreditado = new Map<number, number>();
    const cuantasNotas = new Map<number, number>();
    let acreditadoTotal = 0;
    for (const n of notas) {
      acreditadoTotal += n.total;
      if (n.refVentaId) {
        acreditado.set(n.refVentaId, (acreditado.get(n.refVentaId) ?? 0) + n.total);
        cuantasNotas.set(n.refVentaId, (cuantasNotas.get(n.refVentaId) ?? 0) + 1);
      }
    }

    const [imput, regla] = await Promise.all([
      this.imputadoPorVenta(pendientes.map((v) => v.id)),
      this.reglaMayorista(),
    ]);

    /*
     * EL CENTAVO DEL REDONDEO NO ES UNA DEUDA.
     *
     * El IVA se redondea comprobante por comprobante. Partir una factura en
     * dos notas lo redondea DOS veces, así que la suma de las notas puede
     * quedar hasta un centavo por nota abajo del total —y esa diferencia no se
     * puede acreditar: no hay mercadería que la respalde y ARCA no toma una
     * nota de un centavo. Sin este perdón, una factura devuelta ENTERA se
     * quedaría para siempre en Cobranzas pidiendo $0,01.
     *
     * Se perdona solo lo que el redondeo puede explicar. Un peso de verdad
     * sigue siendo un peso de verdad.
     */
    let perdonado = 0;
    const hoy = diaAr(new Date());
    const comprobantes = pendientes.map((v) => {
      const cobrado = imput.get(v.id) ?? 0;
      const nc = acreditado.get(v.id) ?? 0;
      const crudo = money(v.total - cobrado - nc);
      const tolerancia = 0.01 * (cuantasNotas.get(v.id) ?? 0);
      const saldo = crudo > 0 && crudo <= tolerancia + 1e-9 ? 0 : crudo;
      if (saldo === 0 && crudo > 0) perdonado = money(perdonado + crudo);
      /* Mayorista (1/10/2026): se cobra solo con `mediosMayorista`. */
      return { ...v, cobrado, acreditado: money(nc), saldo, mayorista: !!regla && !!v.mayorista, diasAtraso: diasDeAtraso(v, hoy) };
    });

    // El saldo global incluye lo cobrado "a cuenta" (no imputado a un documento),
    // por eso se calcula sobre los totales y no sumando los saldos de arriba.
    const [agg] = await this.db
      .select({ t: sql<number>`coalesce(sum(${cobranzas.total}), 0)` })
      .from(cobranzas)
      .where(and(eq(cobranzas.clienteId, clienteId), eq(cobranzas.estado, 'confirmada')));

    const facturado = pendientes.reduce((a, v) => a + v.total, 0);
    const cobradoTotal = Number(agg?.t) || 0;
    // `perdonado` sale también del global: si no, el encabezado diría que el
    // cliente debe un centavo que ningún comprobante de la lista reclama.
    const saldo = money(facturado - acreditadoTotal - cobradoTotal - perdonado);
    const disponible = cliente.limiteCredito > 0 ? money(cliente.limiteCredito - saldo) : null;
    const impagos = comprobantes.filter((c) => c.saldo > 0.009);
    const vencidos = impagos.filter((c) => c.diasAtraso > 0);
    /* Lo cobrado «a cuenta» (sin imputar) paga primero lo más viejo, que es lo
     * vencido: por eso lo vencido nunca pasa del saldo global. */
    const vencido = Math.max(0, Math.min(saldo, money(vencidos.reduce((a, c) => a + c.saldo, 0))));

    return {
      clienteId,
      saldo,
      vencido,
      /** Días de atraso del comprobante vencido más viejo (0 = al día). */
      diasAtraso: vencido > 0 ? Math.max(...vencidos.map((c) => c.diasAtraso)) : 0,
      facturado: money(facturado),
      acreditado: money(acreditadoTotal),
      cobrado: money(cobradoTotal),
      limiteCredito: cliente.limiteCredito,
      disponible,
      /** Con qué se cobran las facturas mayoristas (vacío = sin restricción). */
      mediosMayorista: regla?.permitidos ?? [],
      comprobantes: impagos,
    };
  }

  /**
   * LOS CLIENTES CON LA CUENTA CORRIENTE VENCIDA (28/10/2026), para el banner
   * de administración. La consulta solo achica la lista a los que tienen algún
   * comprobante vencido sin saldar; lo vencido de cada uno sale de `cuenta`,
   * la misma cuenta que ve la ficha del cliente.
   */
  async cuentasVencidas() {
    const r = await this.db.execute(sql`
      select v.cliente_id as id, c.nombre, c.telefono
      from ventas v join clientes c on c.id = v.cliente_id
      where v.estado = 'confirmada' and v.condicion_pago = 'cuenta_corriente' and v.tipo::text not like 'nota_credito%'
        and (coalesce(v.vencimiento_pago, v.fecha) at time zone ${ZONA_AR})::date < (now() at time zone ${ZONA_AR})::date
        and v.total
          - coalesce((select sum(ci.importe) from cobranza_imputaciones ci join cobranzas co on co.id = ci.cobranza_id
                      where ci.venta_id = v.id and co.estado = 'confirmada'), 0)
          - coalesce((select sum(n.total) from ventas n
                      where n.ref_venta_id = v.id and n.estado = 'confirmada' and n.condicion_pago = 'cuenta_corriente'
                        and n.tipo::text like 'nota_credito%'), 0) > 0.009
      group by v.cliente_id, c.nombre, c.telefono`);
    const clientes = (await Promise.all((r.rows as any[]).map(async (c) => {
      const cta = await this.cuenta(c.id);
      return {
        clienteId: c.id, nombre: c.nombre, telefono: c.telefono,
        vencido: cta.vencido, diasAtraso: cta.diasAtraso, saldo: cta.saldo,
        comprobantes: cta.comprobantes.filter((x) => x.diasAtraso > 0).length,
      };
    }))).filter((c) => c.vencido > 0).sort((a, b) => b.vencido - a.vencido);
    return { clientes, total: money(clientes.reduce((a, c) => a + c.vencido, 0)) };
  }

  /* ------------------------------ Catálogo POS ------------------------------ */

  /**
   * Todo lo VENDIBLE, con precios y stock ya resueltos.
   *
   * Devuelve una fila por cosa que se puede tipear en la caja: el producto
   * entero, el granel suelto (por kg) y cada presentación fraccionada. El punto
   * de venta lo pide UNA vez al abrir y busca en memoria — a 200 tickets por
   * día no se puede pagar un viaje a la API por tecla.
   *
   * Cada fila trae el stock de la sucursal (`stock`), el de todas
   * (`stockSucursales`) y su FORMATO DE VENTA: el precio en cada lista que el
   * producto tenga cargada, con el mínimo de unidades que la habilita
   * (`precios: [{listaId, precio, unidadesMinimas}]`).
   *
   * La condición viaja con el ARTÍCULO, no con la lista: la misma "Mayorista 1"
   * puede pedir 12 unidades en un producto y ninguna en otro. Lo que viaja una
   * sola vez en `listas` es la identidad (modalidad, número, nombre, orden),
   * que sí es común — repetirla por artículo multiplicaría la respuesta sin
   * aportar nada. El frontend cruza por `listaId`.
   *
   * Se arma con 7 consultas y se cruza en memoria; no hay N+1.
   */
  async catalogo(sucursalId: number) {
    const [prods, provs, formatos, cat, press, existencias, sucs, cfg, ms, cs, etiqs, ofs, etiqCat, provCat] = await Promise.all([
      /* Sin los ARCHIVADOS: fuera de catálogo es fuera de la caja. El
       * DISCONTINUADO sí viaja — dejó de comprarse, pero lo que hay en góndola
       * se vende hasta agotar (para eso son dos estados y no un interruptor).
       * Lo de USO EXCLUSIVO DE COFFIT tampoco (19/10/2026): para la caja no
       * existe (exclusivoCoffit.ts). */
      this.db.select().from(productos)
        .where(and(ne(productos.estado, 'archivado'), eq(productos.soloCafeteria, false))).orderBy(productos.nombre),
      this.db.select().from(productoProveedores),
      this.db.select().from(productoListas),
      this.listas.catalogo(),
      this.db.select().from(presentaciones),
      this.db.select().from(stock).where(eq(stock.estado, 'disponible')),
      this.db.select().from(sucursales).where(eq(sucursales.activa, true)).orderBy(sucursales.nombre),
      this.cfg.get('ventas'),
      this.db.select({ id: marcas.id, nombre: marcas.nombre }).from(marcas),
      this.db.select({ id: categorias.id, nombre: categorias.nombre }).from(categorias),
      this.db.select().from(productoEtiquetas),
      this.ofertas.activas(),
      this.db.select({ id: etiquetas.id, nombre: etiquetas.nombre }).from(etiquetas),
      this.db.select({ id: proveedores.id, nombre: proveedores.nombre }).from(proveedores).orderBy(proveedores.nombre),
    ]);
    // Proveedores por producto: es lo que permite filtrar la consulta de
    // existencias por proveedor (un producto puede venir de varios).
    const proveedoresDe = new Map<number, number[]>();
    for (const f of provs) {
      const arr = proveedoresDe.get(f.productoId);
      if (arr) { if (!arr.includes(f.proveedorId)) arr.push(f.proveedorId); }
      else proveedoresDe.set(f.productoId, [f.proveedorId]);
    }
    // Etiquetas por producto: el motor de ofertas matchea el alcance por id.
    const etiquetasDe = new Map<number, number[]>();
    for (const e of etiqs) {
      const arr = etiquetasDe.get(e.productoId);
      if (arr) arr.push(e.etiquetaId); else etiquetasDe.set(e.productoId, [e.etiquetaId]);
    }
    // Nombres resueltos una vez: los filtros de la búsqueda masiva los muestran
    // y el motor de listas compara por id, así que viajan los dos.
    const nombreMarca = new Map(ms.map((m) => [m.id, m.nombre]));
    const nombreCategoria = new Map(cs.map((c) => [c.id, c.nombre]));
    const redondeo = cfg.redondeoPrecio;
    const activas = cat.listas.filter((l: any) => l.activa);
    const porLista = new Map<number, any>(activas.map((l: any) => [l.id, l]));
    const listaBase = activas.find((l: any) => l.id === cfg.listaBaseId) || activas[0] || null;

    /*
     * LOS TRES ÍNDICES QUE EVITAN RECORRER TODO POR CADA PRODUCTO.
     *
     * Abajo hay un bucle por producto que necesita, para cada uno, sus filas de
     * proveedor, sus formatos de venta y sus presentaciones. Cuando eso se
     * resolvía con un `filter` adentro del bucle, cada producto volvía a
     * recorrer la lista ENTERA: con 2.700 productos y 15.000 formatos son
     * decenas de millones de comparaciones, y Node las hace en un solo hilo —
     * mientras tanto la API no contesta nada, ni la venta de la otra caja.
     *
     * Agrupando una vez por adelantado, buscar el grupo de un producto es
     * instantáneo. `agruparPor` conserva el orden original dentro de cada
     * grupo, que es lo que hace que el resultado sea idéntico al de antes:
     * `formatoActivo` elige "el primero" cuando ninguno está marcado, así que
     * alterar ese orden cambiaría el costo — y con él, el precio.
     */
    const provsDe = agruparPor(provs, (x) => x.productoId);
    const presDe = agruparPor(press, (x) => x.productoId);
    /* Los formatos se piden siempre por producto Y presentación juntos (el
     * suelto o un paquete), así que la clave los lleva a los dos. */
    const formatosDe = agruparPor(formatos, (f) => `${f.productoId}:${f.presentacionId ?? ''}`);

    const costoPorProd = new Map<number, number>();
    const bultoPorProd = new Map<number, number>();
    for (const p of prods) {
      const suyos = grupo(provsDe, p.id);
      // La BASE del precio (0072): la parte sin factura entra sin el IVA que
      // el negocio absorbe. El costo real no viaja al POS — acá se cotiza.
      costoPorProd.set(p.id, costoPrecioEntry(formatoDeCosto(p, suyos) as any, p.iva));
      // El bulto cerrado (ficha o caja del proveedor): la MISMA cuenta que valida la venta.
      bultoPorProd.set(p.id, bultoCerrado(p, suyos));
    }

    /** Stock por (producto, presentación, sucursal); presentación `null` = suelto. */
    const clave = (prodId: number, presId: number | null, sucId: number) => `${prodId}:${presId ?? ''}:${sucId}`;
    const stockDe = new Map<string, number>();
    for (const e of existencias) {
      const k = clave(e.productoId, e.presentacionId, e.sucursalId);
      stockDe.set(k, (stockDe.get(k) ?? 0) + e.cantidad);
    }
    const desglose = (prodId: number, presId: number | null) =>
      sucs.map((su) => ({
        sucursalId: su.id,
        nombre: su.nombre,
        cantidad: money(stockDe.get(clave(prodId, presId, su.id)) ?? 0),
      }));

    /**
     * LOS FORMATOS QUE TIENEN IDENTIDAD PROPIA en la caja: los que traen su
     * código de caja y los que se venden de a N ("caja x12"). Uno y otro son
     * la misma cosa vista de dos lados, y el POS los usa para las dos puertas
     * que llevan al bulto — escanear su EAN, y elegirlo en el buscador.
     *
     * Estaba escrito dos veces, igual, en el producto y en el paquete: la
     * segunda copia es la que se olvida de crecer (`finalFormato` habría
     * llegado a la madre y no al fraccionado, y la caja x12 de bolsas de 500 g
     * habría mostrado el precio mal).
     */
    const formatosConIdentidad = (efs: any[]) => efs
      .filter((ef) => ef.codigoBarras || ef.unidades > 1)
      .map((ef) => ({
        listaId: ef.listaId,
        codigoBarras: ef.codigoBarras,
        unidades: ef.unidades,
        /** Lo que sale el bulto cerrado, para mostrarlo sin recalcularlo. */
        precioFormato: money(ef.finalFormato),
      }));

    const items: any[] = [];
    for (const p of prods) {
      const costoNeto = costoPorProd.get(p.id) ?? 0;
      // El redondeo del producto pisa al de configuración — mismo criterio que
      // la ficha y el historial: si acá difiriera, el POS mostraría un final
      // que ninguna etiqueta imprimió.
      const opts = { iva: p.iva, redondeo: p.redondeo ?? redondeo };

      /*
       * El formato de venta, ordenado por preferencia de lista. Solo esto llega
       * al POS: lo que no está cargado, no se vende. Cada fila resuelve su precio
       * con el MISMO helper que la ficha del producto (markup o precio definido).
       *
       * `presId` elige de quién son las filas: null = el producto suelto, un id =
       * uno de sus paquetes, que se cotiza solo desde la 0053. Sin ese filtro, la
       * madre mostraría como propios los precios de sus hijos.
       */
      const efectivasDe = (presId: number | null, costo: number) => grupo(formatosDe, `${p.id}:${presId ?? ''}`)
        .filter((f) => porLista.has(f.listaId))
        .map((f) => {
          /* Los DOS precios de la fila: el neto es la moneda del motor (el
           * renglón del ticket trabaja en neto y el IVA se suma al total); el
           * FINAL es el que ve el cliente — todo lo que MUESTRA un precio de
           * lista (Alt+F3, buscadores del POS) usa el final, porque acá los
           * precios al público llevan el IVA adentro (19/8/2026). */
          const pv = precioVentaFila(costo, f, opts);
          return {
            ...f,
            orden: porLista.get(f.listaId)!.orden,
            netoUnitario: pv.netoUnitario,
            /* El que cobra la caja: vuelve EXACTO al final de la góndola. */
            netoExacto: pv.netoExacto,
            finalUnitario: pv.finalUnitario,
            /*
             * EL PRECIO DEL BULTO ENTERO, y no el unitario multiplicado.
             *
             * En modo `precio` el número que fijó una persona es el del FORMATO
             * ("caja x12 $10.000") y el unitario es el derivado —$833,33, con
             * centavos que no cierran—. Multiplicar ese unitario por 12 en la
             * pantalla daría $9.999,96: un cartel que contradice al que lo
             * puso. Viaja el exacto, que es el que el POS tiene que mostrar.
             */
            finalFormato: pv.finalFormato,
          };
        })
        .sort((a, b) => a.orden - b.orden);

      const efectivas = efectivasDe(null, costoNeto);

      // El precio "de vidriera" es el del piso: lo que se paga sin habilitar
      // nada. Si el producto no tiene el piso cargado, la más cara de las suyas.
      const filaBase = efectivas.find((ef) => ef.listaId === listaBase?.id)
        ?? efectivas[efectivas.length - 1] ?? null;
      /*
       * EL GRANEL SE VENDE COMO SU FORMATO (3/10/2026, pedido del dueño): el
       * madre no se vende suelto, se vende como dice su formato de venta —una
       * sola lista—: «Bolsa de 10 kg». El renglón sigue en KILOS (stock, precio
       * por kg, presupuestos y la API no cambian); la caja suma de a una bolsa
       * y avisa si la cantidad no da bolsas justas, como con el «vende por N».
       */
      const bolsaKg = p.tipo === 'granel' && filaBase ? Math.round((Number(filaBase.unidades) || 1) * 1000) / 1000 : 0;

      /*
       * El "solo para fraccionar" (la Pimienta de Jamaica que llega 1 kg y se
       * fracciona entera en paquetes) NO viaja suelto al POS: no está a la
       * venta por kg. Sus paquetes, abajo, van normal. Esto es solo lo que se
       * OFRECE — el candado que vale está en la venta (validarSoloFraccionar).
       */
      if (!p.soloFraccionar) items.push({
        key: `p${p.id}`,
        productoId: p.id,
        presentacionId: null,
        codigo: p.codigoBarras || p.codigoPropio,
        /** Código INTERNO del producto: es el que se muestra en las búsquedas. */
        codigoPropio: p.codigoPropio,
        nombre: p.nombre,
        marcaId: p.marcaId,
        marca: nombreMarca.get(p.marcaId as number) ?? '',
        categoriaId: p.categoriaId,
        categoria: nombreCategoria.get(p.categoriaId as number) ?? '',
        etiquetas: etiquetasDe.get(p.id) ?? [],
        proveedorIds: proveedoresDe.get(p.id) ?? [],
        /** Sin control de stock (el propio del producto o la llave de su tipo): la caja no frena ni marca «sin stock». */
        stockLibre: stockSinControl(cfg, p),
        detalle: p.tipo === 'granel'
          ? (bolsaKg > 0 ? `Bolsa de ${bolsaKg < 1 ? `${Math.round(bolsaKg * 1000)} g` : `${String(bolsaKg).replace('.', ',')} kg`}` : 'Suelto (por kg)')
          : 'Unidad',
        /** Los kilos de la bolsa del formato (granel madre; 0 = no aplica). La caja suma de a esto. */
        bolsaKg,
        /** Lo que sale la bolsa cerrada, para mostrarlo sin recalcularlo. */
        precioBolsa: bolsaKg > 0 ? money(filaBase!.finalFormato) : 0,
        tipo: p.tipo,
        unidad: p.tipo === 'granel' ? 'kg' : 'u',
        fraccionable: p.tipo === 'granel',   // admite cantidad decimal
        /*
         * EL BULTO (21/9/2026; 1/10/2026 también el del proveedor, ver
         * `bultoCerrado`): cuántas unidades trae la caja cerrada. Además de
         * sumar de a un bulto, abre la sugerencia de precio mayorista por
         * bulto cerrado.
         *
         * Antes era solo el de la ficha, el que
         * identifica el DUN. Viaja para que la caja registradora pueda sumar
         * de a un bulto tambien en MOSTRADOR — donde la lista vende suelto y
         * el "vende por N" del formato no existe.
         *
         * Es una COMODIDAD para cargar, no una regla: a diferencia del "vende
         * por N" de la lista, vender 5 sueltos de una caja de 10 es normal y
         * no se avisa nada. Solo viaja si aporta (> 1), y no en el granel: un
         * bulto de N unidades no significa nada para algo que se vende por kg.
         *
         * Los PAQUETES fraccionados no lo llevan: este número es el de la caja
         * de la madre y no dice nada de cuántos paquetes entran en un bulto.
         */
        unidadesPorBulto: bultoPorProd.get(p.id) ?? 0,
        iva: p.iva,
        codigoBarras: p.codigoBarras,
        /** Los códigos que tuvo (0241): la caja también encuentra la mercadería vieja con ellos. */
        codigosAnteriores: p.codigosAnteriores,
        precio: filaBase?.netoExacto ?? 0,
        /** El de la etiqueta: lo que paga el cliente. Solo para MOSTRAR. */
        precioFinal: money(filaBase?.finalUnitario ?? 0),
        /* El texto del cartel de góndola (0083). Viaja acá y no en su propio
         * endpoint porque la pantalla que los imprime ya necesita este catálogo
         * entero —los precios por lista salen de él— y pedir lo mismo dos veces
         * sería recorrer el catálogo dos veces para juntar dos textos. */
        etiquetaMarca: p.etiquetaMarca ?? null,
        etiquetaNombre: p.etiquetaNombre ?? null,
        precios: efectivas.map((ef) => ({
          listaId: ef.listaId,
          precio: ef.netoExacto,
          precioFinal: money(ef.finalUnitario),
          unidadesMinimas: ef.unidadesMinimas,
          unidades: ef.unidades,
        })),
        /**
         * Formatos con identidad propia (código de caja o venta por N): al
         * escanear el código de la caja, la caja registradora carga las N
         * unidades de una — y el motor de listas hace el resto.
         */
        formatosVenta: formatosConIdentidad(efectivas),
        stock: money(stockDe.get(clave(p.id, null, sucursalId)) ?? 0),
        stockSucursales: desglose(p.id, null),
      });

      for (const pres of grupo(presDe, p.id)) {
        /*
         * EL PAQUETE SE COTIZA SOLO (0053). Su costo es el del kilo por lo que
         * consume; el precio sale de SUS filas, no de las de la madre. Sin filas
         * no tiene precio y eso NO es cero: viaja `sinFormato` y el POS lo
         * bloquea con el motivo. Un cero se vendería.
         */
        const suyas = efectivasDe(pres.id, costoNetoPresentacion(costoNeto, pres.tamKg, p.merma));
        const pisoPres = suyas.find((ef) => ef.listaId === listaBase?.id) ?? suyas[suyas.length - 1] ?? null;
        items.push({
          key: `s${pres.id}`,
          productoId: p.id,
          presentacionId: pres.id,
          codigo: pres.codigoBarras,
          codigoPropio: p.codigoPropio,
          nombre: p.nombre,
          marcaId: p.marcaId,
          marca: nombreMarca.get(p.marcaId as number) ?? '',
          categoriaId: p.categoriaId,
          categoria: nombreCategoria.get(p.categoriaId as number) ?? '',
          etiquetas: etiquetasDe.get(p.id) ?? [],
          proveedorIds: proveedoresDe.get(p.id) ?? [],
          stockLibre: stockSinControl(cfg, p),   // el paquete sigue a su producto
          detalle: pres.tamKg < 1 ? `${Math.round(pres.tamKg * 1000)} g` : `${pres.tamKg} kg`,
          tipo: p.tipo,
          unidad: 'u',
          fraccionable: false,
          iva: p.iva,
          codigoBarras: pres.codigoBarras,
          precio: pisoPres ? pisoPres.netoExacto : 0,
          precioFinal: pisoPres ? money(pisoPres.finalUnitario) : 0,
          /** Sin formato de venta cargado: el POS lo muestra y explica por qué no se puede vender. */
          sinFormato: suyas.length === 0,
          precios: suyas.map((ef) => ({
            listaId: ef.listaId,
            precio: ef.netoExacto,
            precioFinal: money(ef.finalUnitario),
            unidadesMinimas: ef.unidadesMinimas,
            unidades: ef.unidades,
          })),
          /** La caja de N paquetes tiene su propio código, igual que en el producto. */
          formatosVenta: formatosConIdentidad(suyas),
          stock: money(stockDe.get(clave(p.id, pres.id, sucursalId)) ?? 0),
          stockSucursales: desglose(p.id, pres.id),
        });
      }
    }

    /**
     * Las listas viajan solo con su IDENTIDAD: markup y mínimos son del
     * artículo y ya están en `items[].precios`. Acá van las dos reglas que
     * SÍ son globales — las de marca y la de monto — para que el motor del POS
     * pueda evaluarlas sin recorrer el catálogo.
     */
    return {
      listas: activas.map((l: any) => ({
        listaId: l.id,
        modalidadId: l.modalidadId,
        modalidad: l.modalidad,
        // Para agrupar por modalidad sin adivinar (búsqueda masiva del POS).
        modalidadOrden: l.modalidadOrden ?? 0,
        numero: l.numero,
        nombre: l.nombre,
        etiqueta: l.etiqueta,
        orden: l.orden,
        esBase: l.id === listaBase?.id,
        /* 0260: el mínimo se cuenta por marca + mismo precio (la ESPECIAL X3). */
        combinaMarca: !!l.combinaMarca,
      })),
      /** "12 unidades de Coca-Cola habilitan Mayorista." Desbloquean la MODALIDAD. */
      reglasMarca: (cat.reglasMarca ?? [])
        .filter((r: any) => r.activa && r.unidadesMinimas > 0)
        .map((r: any) => ({
          // El motor compara por id (inmune a acentos y renombres); el nombre
          // viaja solo para que el cartel del POS diga de qué marca habla.
          marcaId: r.marcaId,
          marca: r.marca,
          unidadesMinimas: r.unidadesMinimas,
          modalidadId: r.modalidadId,
          modalidad: r.modalidad,
        })),
      /**
       * Acceso por monto de ticket. Se SUGIERE, nunca se aplica solo: se mide
       * sobre precios y aplicarlo baja el total, así que auto-aplicarlo podría
       * dejar el ticket bajo el umbral y revertirse en un ciclo.
       */
      /**
       * EL PRECIO MAYORISTA (1/10/2026, pedido del dueño): qué modalidad es,
       * con qué medios se paga (vale para TODO renglón de esa modalidad, llegue
       * como llegue) y si el bulto cerrado la sugiere. Todas las puertas se
       * SUGIEREN: por defecto la caja cobra minorista.
       */
      mayorista: cfg.modalidadMontoId
        ? {
            modalidadId: cfg.modalidadMontoId,
            modalidad: cat.modalidades.find((m: any) => m.id === cfg.modalidadMontoId)?.nombre ?? '',
            mediosPago: cfg.mediosPagoMonto ?? [],
            porBulto: cfg.mayoristaPorBulto !== false,
          }
        : null,
      /** 0150: si ESTA sucursal vende mayorista. Los datos de arriba viajan igual (carteles y ofertas los usan); la caja los apaga. */
      vendeMayorista: sucs.find((x: any) => x.id === Number(sucursalId))?.vendeMayorista !== false,
      montoMayorista: cfg.montoMinimoMayorista > 0 && cfg.modalidadMontoId
        ? {
            monto: cfg.montoMinimoMayorista,
            modalidadId: cfg.modalidadMontoId,
            modalidad: cat.modalidades.find((m: any) => m.id === cfg.modalidadMontoId)?.nombre ?? '',
            mediosPago: cfg.mediosPagoMonto ?? [],
          }
        : null,
      /**
       * Ofertas ACTIVAS con alcances y componentes. La vigencia fina (fecha,
       * día, sucursal) la evalúa el motor del POS con su reloj: el catálogo se
       * cachea al abrir la caja y una promo puede arrancar o vencer en medio
       * del turno.
       */
      ofertas: ofs,
      /** Nombres de las etiquetas, para el buscador de alcance del panel. */
      etiquetasCatalogo: etiqCat,
      /** Para el filtro por proveedor de la consulta de existencias. */
      proveedoresCatalogo: provCat,
      items,
    };
  }

  /* ------------------------------ Cálculo ------------------------------ */

  /**
   * EL PORTERO DEL RENGLÓN — corre ANTES de la aritmética, y es el que decide.
   * ==========================================================================
   * Hasta acá `calcularTotales` tomaba `precioUnitario`, `descuento` e `iva` tal
   * como venían del cliente. Con eso, un cajero con la consola del navegador
   * abierta se llevaba la mercadería gratis en un request:
   *
   *   items: [{ productoId: 312, cantidad: 10, precioUnitario: 8000, descuento: 100 }]
   *   pagos: [{ medio: 'efectivo', importe: 0.01 }]
   *
   * neto 0 → total 0 → `validarPagos` compara |0,01 − 0| > 0,01 y pasa. Ticket
   * numerado, diez unidades menos de stock, y el arqueo esperando un centavo. La
   * variante silenciosa era peor: `descuento: 40` con `listaOrigen: 'auto'` daba
   * precio mayorista a un consumidor final y el renglón quedaba registrado como
   * si la regla lo hubiera habilitado.
   *
   * Tres cosas dejan de ser del cliente:
   *
   *  1. EL IVA sale del producto. No es una opinión del punto de venta: es la
   *     alícuota del artículo. Mandaba `iva: -200` y el total daba NEGATIVO, así
   *     que la venta en cuenta corriente le BAJABA la deuda al cliente — y como
   *     Cobranzas solo lista saldos > 0, el comprobante no aparecía en pantalla.
   *  2. EL PRECIO se recalcula contra la fila de `producto_listas` de la lista
   *     con la que dice venderse, con el mismo helper que la ficha del producto.
   *     El que no coincide se rechaza.
   *  3. LA LISTA tiene que estar habilitada por una de las cuatro puertas del
   *     motor (cliente, unidades del producto, regla de marca, monto del ticket),
   *     medidas acá contra el ticket real. Mandar el `listaId` mayorista con su
   *     precio mayorista ya no alcanza: hay que haberlo ganado.
   *
   * El permiso `precio_manual` levanta 2 y 3, y el tope de descuento: es la
   * decisión del dueño de que alguien pueda regatear en el mostrador. Sin él, lo
   * que se cobra es lo que dice el catálogo.
   *
   * `congelados` es la SEXTA puerta y la agregó el mordisco que se llevó este
   * mismo portero: un presupuesto se cotiza hoy y se cobra la semana que viene,
   * así que su precio ya no coincide con el de la lista. Con esto, un renglón
   * que viene de un presupuesto confirmado se cobra al precio con el
   * que se prometió, sin pedir `precio_manual` — que era lo que dejaba al
   * vendedor sin poder cerrar el pedido que la casa ya había firmado.
   */
  /**
   * Los precios que la casa ya prometió por escrito, para que el portero los
   * reconozca. Devuelve un mapa vacío —o sea, ninguna excepción— salvo que la
   * venta declare un presupuesto que exista, sea **de este cliente** y esté
   * **confirmado**. Sin la del cliente, cualquiera invocaría el presupuesto
   * ajeno para llevarse su precio; sin la del estado, valdría un borrador que se
   * escribe solo. El vencimiento NO corta en un confirmado (6/11/2026, decisión
   * del dueño): el cliente dijo que sí dentro del plazo y la mercadería está
   * apartada; lo que evita el precio eterno es que el confirmado se cobra o se
   * cancela (ver `presupuestos/precio-garantizado.ts`).
   *
   * `descuento`: el del BARRIO de un pedido de la tienda (0185) — lo calculó el
   * servidor con las promos del dueño, así que no pasa por el tope a mano de la
   * cajera. Si el pedido trajo CUPÓN (0190), ese % ya lo incluye y `cuponPct`
   * dice qué parte fue el cupón. En un renglón CON oferta el % de la promo lo
   * vuelve a poner el motor de la caja: lo único que viaja es la parte del
   * cupón, si el cupón también corría en ofertas (0199).
   */
  private async congeladosDePresupuesto(
    presupuestoId: number | undefined, clienteId: number, sucursalId?: number | null,
  ) {
    const vacio = new Map<string, Congelado>();
    if (!presupuestoId) return vacio;

    const [pre] = await this.db.select().from(presupuestos)
      .where(eq(presupuestos.id, Number(presupuestoId))).limit(1);
    if (!pre) throw new BadRequestException('El presupuesto que se quiere cerrar no existe.');
    /*
     * SE AVISA ACÁ, en el alta del borrador, y no recién al cobrar.
     *
     * `cerrarPresupuesto` valida lo mismo, pero corre al CONFIRMAR: un ticket
     * armado contra el pedido de otro cliente o de otra sucursal se aceptaba
     * entero y explotaba con el cliente esperando en el mostrador. Las dos
     * validaciones tienen que existir —la de allá es la que protege la
     * transacción— pero esta es la que hace que el error llegue a tiempo.
     */
    if (pre.clienteId !== clienteId) {
      throw new BadRequestException('Ese presupuesto es de otro cliente.');
    }
    if (sucursalId != null && pre.sucursalId !== sucursalId) {
      throw new BadRequestException(
        'Ese presupuesto se cotizó en otra sucursal: tiene la mercadería reservada allá.',
      );
    }
    // El estado NO corta: un pedido todavía no confirmado se puede cerrar igual
    // — lo que no se hereda es su precio congelado. El VENCIMIENTO tampoco le
    // quita el precio a un confirmado (6/11/2026): ver `garantizaPrecio`.
    if (!garantizaPrecio(pre)) return vacio;

    const renglones = await this.db.select().from(presupuestoItems)
      .where(eq(presupuestoItems.presupuestoId, pre.id));
    const web = pre.origen === 'web';
    for (const r of renglones) {
      const parteCupon = web ? Number(r.cuponPct) || 0 : 0;
      const k = `${r.productoId}:${r.presentacionId ?? ''}`;
      /* Lo que cubre el precio: lo cotizado, o lo ARMADO si la casa armó más (el granel pesado
       * de más lo decidió la casa). Dos renglones del mismo artículo se suman. */
      const cubre = Math.max(Number(r.cantidad) || 0, Number(r.cantidadArmada) || 0) + (vacio.get(k)?.cantidad ?? 0);
      vacio.set(k, {
        precioLista: money(r.precioLista),
        listaId: r.listaId ?? null,
        descuento: !web ? 0 : r.ofertaId ? Math.round(1e6 * parteCupon) / 1e4 : Number(r.descuento) || 0,
        cuponId: parteCupon > 0 ? pre.cuponId ?? null : null,
        cuponPct: parteCupon,
        cantidad: cubre,
      });
    }
    return vacio;
  }

  /**
   * DE IDS A DESCUENTOS REALES — el portero de los descuentos con nombre.
   *
   * El cliente HTTP manda ids y nada más. Todo lo que decide cuánto se descuenta
   * sale de la tabla, y todo lo que decide SI SE PUEDE sale de la sesión. Es la
   * misma frontera que ya rige para el precio y la lista, y por el mismo motivo:
   * un porcentaje que viniera del navegador es un descuento que se lo pone el
   * que compra.
   *
   * Cinco candados, en el orden en que fallan más seguido:
   *
   *  1. EXISTE Y ESTÁ ACTIVO. Un descuento dado de baja no se aplica más, y el
   *     mensaje lo dice por nombre para que la cajera sepa cuál sacar.
   *  2. VIGENTE. `vence` guarda el instante FINAL del día elegido, así que
   *     alcanza con compararlo contra ahora: el descuento vale todo su último
   *     día, que es lo que pidió el dueño. Nulo = sin vencimiento.
   *  3. LA SUCURSAL SALE DE LA SESIÓN, no del body. Un descuento de Fontana no
   *     se aplica desde Centro ni mandando `sucursalId` a mano. Nulo = todas.
   *  4. EL PERMISO. Los que piden admin no los puede aplicar una cajera; sin
   *     esto, publicar un 25% sería subirle el tope a todo el mundo.
   *  5. UNO POR LISTA. Dos descuentos de la misma lista competirían por los
   *     mismos renglones y el resultado dependería del orden del array.
   */
  private async resolverDescuentos(
    ids: number[] = [],
    /* Anulable porque la venta lo es. Con `null` no hay sucursal contra la cual
     * validar, así que solo pasan los descuentos de alcance general: un
     * descuento de Fontana no se cuela por un ticket sin sucursal. */
    sucursalId: number | null,
    puedeAdmin: boolean,
    /**
     * Los que YA estaban en el ticket antes de esta edición.
     *
     * El permiso se pide para APLICAR, no para convivir. La escena que esto
     * habilita es la única para la que `requiereAdmin` existe: el encargado se
     * acerca, autoriza el 25% por la demora, y se va; la cajera sigue con el
     * ticket. Sin esta excepción, ese ticket le queda radiactivo — no puede
     * agregar un producto ni guardar, porque cada autoguardado reenvía el
     * descuento y se lo rebota su propio permiso.
     */
    yaAplicados: Set<number> = new Set(),
    sinInternet?: SubidaSinInternet,
  ): Promise<Map<number, DescuentoResuelto>> {
    const porLista = new Map<number, DescuentoResuelto>();
    const unicos = [...new Set((ids ?? []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
    if (!unicos.length) return porLista;

    const filas = await this.db.select().from(descuentos).where(inArray(descuentos.id, unicos));
    const ahora = sinInternet?.momento ?? new Date();

    for (const id of unicos) {
      const d = filas.find((f) => f.id === id);
      if (!d) throw new BadRequestException('Uno de los descuentos aplicados ya no existe. Quitalo y volvé a intentar.');
      if (!sinInternet?.comoSeCobro) this.exigirDescuentoAplicable(d, sucursalId, ahora, puedeAdmin || yaAplicados.has(d.id));
      const ya = porLista.get(d.listaId);
      if (ya) {
        throw new BadRequestException(
          `"${ya.nombre}" y "${d.nombre}" son de la misma lista de precios: solo se puede aplicar uno.`,
        );
      }
      porLista.set(d.listaId, {
        id: d.id, nombre: d.nombre, porcentaje: Number(d.porcentaje) || 0,
        listaId: d.listaId, medios: mediosDeDescuento(d),
      });
    }
    return porLista;
  }

  /** Los candados 1 a 4 de `resolverDescuentos`. */
  private exigirDescuentoAplicable(d: typeof descuentos.$inferSelect, sucursalId: number | null, ahora: Date, autorizado: boolean) {
    if (!d.activo) throw new BadRequestException(`El descuento "${d.nombre}" está desactivado.`);
    if (d.vence && d.vence.getTime() < ahora.getTime()) {
      throw new BadRequestException(`El descuento "${d.nombre}" venció.`);
    }
    if (!valeElDia(d.dias, ahora)) {
      throw new BadRequestException(`El descuento "${d.nombre}" hoy no vale: es solo para ${textoDias(d.dias)}.`);
    }
    if (d.sucursalId != null && d.sucursalId !== sucursalId) {
      throw new BadRequestException(`El descuento "${d.nombre}" no es de esta sucursal.`);
    }
    if (d.requiereAdmin && !autorizado) {
      throw new BadRequestException(`El descuento "${d.nombre}" lo tiene que aplicar un administrador.`);
    }
  }

  /**
   * EL TOPE DE DESCUENTO A MANO de quien está en la caja (0147). 0 = no puede.
   * Lo fija el dueño por usuario en Sistema › Usuarios y roles.
   */
  private async topeDescuentoManual(usuarioId: number | null | undefined) {
    if (!usuarioId) return 0;
    const [u] = await this.db.select({ tope: usuarios.descuentoManualMax }).from(usuarios).where(eq(usuarios.id, usuarioId)).limit(1);
    return Number(u?.tope) || 0;
  }

  private async resolverRenglones(
    itemsDto: VentaItemDto[],
    cliente: { id: number; descuento?: number | null },
    config: any,
    puedePisarPrecio: boolean,
    congelados: Map<string, Congelado> = new Map(),
    descuentosPorLista: Map<number, DescuentoResuelto> = new Map(),
    sucursalId: number | null = null,
    /**
     * El descuento A MANO (0147): el tope de quien está en la caja y lo que el
     * ticket guardado ya traía por renglón (lo autorizó quien podía: seguir
     * trabajando sobre el ticket no lo vuelve a pedir). Sin pasarlo, 0.
     */
    descuentoManual: { tope: number; yaAutorizados?: Map<string, number> } = { tope: 0 },
    sinInternet?: SubidaSinInternet,
  ): Promise<RenglonResuelto[]> {
    const ahora = sinInternet?.momento ?? new Date();
    const comoSeCobro = !!sinInternet?.comoSeCobro;
    const items = itemsDto ?? [];
    if (!items.length) return [];

    const ids = [...new Set(items.map((it) => Number(it.productoId)))];
    /* Las etiquetas del producto son para el ALCANCE de las ofertas: una promo
     * puede apuntar a una etiqueta ('Sin TACC'), y sin esta consulta el alcance
     * por etiqueta rechazaría promos legítimas. */
    const [prods, press, provs, filas, cat, asignadas, etiqs] = await Promise.all([
      this.db.select().from(productos).where(inArray(productos.id, ids)),
      this.db.select().from(presentaciones).where(inArray(presentaciones.productoId, ids)),
      this.db.select().from(productoProveedores).where(inArray(productoProveedores.productoId, ids)),
      this.db.select().from(productoListas).where(inArray(productoListas.productoId, ids)),
      this.listas.catalogo(),
      this.db.select().from(clienteListas).where(eq(clienteListas.clienteId, cliente.id)),
      this.db.select().from(productoEtiquetas).where(inArray(productoEtiquetas.productoId, ids)),
    ]);
    const etiquetasDe = new Map<number, number[]>();
    for (const e of etiqs) {
      const arr = etiquetasDe.get(e.productoId);
      if (arr) arr.push(e.etiquetaId); else etiquetasDe.set(e.productoId, [e.etiquetaId]);
    }

    const prodDe = new Map(prods.map((p) => [p.id, p]));
    const presDe = new Map(press.map((p) => [p.id, p]));
    const redondeo = config.redondeoPrecio;
    const activas = (cat.listas ?? []).filter((l: any) => l.activa);
    const listaDe = new Map<number, any>(activas.map((l: any) => [l.id, l]));
    const baseId = activas.find((l: any) => l.id === config.listaBaseId)?.id
      ?? activas[0]?.id ?? null;
    const delCliente = new Set(asignadas.map((a) => a.listaId));
    const sinMayorista = await this.sinMayoristaEn(sucursalId, config);

    /*
     * Los AGREGADOS del ticket: unidades por producto y por marca. Se cuentan
     * sobre las cantidades y no sobre los precios, igual que en el motor del POS
     * y por la misma razón — si dependieran del precio, aplicar una lista
     * cambiaría la calificación y el resultado dependería del orden de carga.
     */
    const porProducto = new Map<number, number>();
    const porMarca = new Map<number, number>();
    for (const it of items) {
      const c = Number(it.cantidad) || 0;
      if (!(c > 0)) continue;
      const pid = Number(it.productoId);
      porProducto.set(pid, (porProducto.get(pid) ?? 0) + c);
      const marcaId = prodDe.get(pid)?.marcaId;
      if (marcaId) porMarca.set(marcaId, (porMarca.get(marcaId) ?? 0) + c);
    }

    /** Modalidades que las reglas de MARCA le abren a cada marca. */
    const modalidadesDeMarca = new Map<number, Set<number>>();
    for (const r of (cat.reglasMarca ?? []) as any[]) {
      const min = Number(r.unidadesMinimas) || 0;
      if (!r.activa || !(min > 0)) continue;
      if ((porMarca.get(r.marcaId) ?? 0) + 1e-9 < min) continue;
      const s = modalidadesDeMarca.get(r.marcaId) ?? new Set<number>();
      s.add(r.modalidadId);
      modalidadesDeMarca.set(r.marcaId, s);
    }

    /*
     * La puerta del MONTO se mide sobre pesos, y acá se mide con los precios que
     * el ticket declara. Es la dirección generosa a propósito: el motor del POS
     * la sugiere después de aplicar el beneficio (que baja el total), así que
     * medirla sobre el bruto rechazaría ventas legítimas. El medio de pago que
     * esa modalidad exige lo valida `validarMediosMayorista`.
     */
    /*
     * CON PRECIOS DEL SERVIDOR, NO LOS QUE DECLARA EL TICKET (26/9/2026): se
     * sumaba el `precioLista` que mandaba el navegador, así que un pedido por
     * API con un precio inflado "llegaba" al monto y habilitaba la lista
     * mayorista en un ticket de $2.000. Ahora cada renglón vale su precio de
     * PISO (el de mostrador), que es la dirección generosa: nunca por debajo
     * de lo que la caja mostró.
     */
    const netoPisoDe = (it: VentaItemDto) => {
      const prod = prodDe.get(Number(it.productoId));
      if (!prod) return 0;
      const presId = it.presentacionId ?? null;
      const pres = presId ? presDe.get(presId) : null;
      if (presId && (!pres || pres.productoId !== prod.id)) return 0;
      const cf = costosFormato(formatoDeCosto(prod, provs.filter((x) => x.productoId === prod.id)) as any, prod.iva);
      const costo = pres ? costoNetoPresentacion(cf.costoPrecioUnitario, pres.tamKg, prod.merma) : cf.costoPrecioUnitario;
      const suyas = filas
        .filter((f) => f.productoId === prod.id && (f.presentacionId ?? null) === presId && listaDe.has(f.listaId))
        .sort((a, b) => listaDe.get(a.listaId)!.orden - listaDe.get(b.listaId)!.orden);
      if (!suyas.length) return 0;
      const piso = suyas.find((f) => f.listaId === baseId) ?? suyas[suyas.length - 1];
      return precioVentaFila(costo, piso, { iva: prod.iva, redondeo: prod.redondeo ?? redondeo }).netoExacto;
    };
    /*
     * CON IVA (1/10/2026). La configuración dice "se mide sobre el total con
     * IVA" y la caja sugiere sobre ese número, pero acá se sumaba el NETO: un
     * ticket de $110.000 con un mínimo de $100.000 se sugería en la caja y el
     * servidor lo rechazaba (neto $90.909). Ahora los dos miden lo mismo: el
     * total a precio de MOSTRADOR, con IVA.
     */
    const brutoTicket = items.reduce((a, it) => {
      const iva = Number(prodDe.get(Number(it.productoId))?.iva) || 0;
      return a + (Number(it.cantidad) || 0) * netoPisoDe(it) * (1 + iva / 100);
    }, 0);
    const modalidadPorMonto = config.montoMinimoMayorista > 0 && config.modalidadMontoId
      && brutoTicket + 1e-9 >= config.montoMinimoMayorista
      ? config.modalidadMontoId
      : null;

    /*
     * Ofertas activas, para acotar cuánto puede descontar una promo. Se piden
     * SOLO si algún renglón declara un descuento de oferta: este método corre en
     * cada autoguardado del ticket (una vez por tecla, con retardo) y el catálogo
     * de ofertas son tres consultas —ofertas + alcances + componentes— que en el
     * 95% de los tickets no se leen. El resto de la validación no las mira.
     */
    const declaranOferta = items.some((it) => (Number(it.ofertaDescuento) || 0) > 0);
    const ofertasActivas = new Map<number, any>(
      declaranOferta ? ((await this.ofertas.activas()) as any[]).map((o) => [o.id, o]) : [],
    );

    /*
     * LAS LISTAS QUE COMBINAN (0260, la ESPECIAL X3, 15/12/2026): su mínimo se
     * cuenta entre los productos de la MISMA MARCA con el MISMO PRECIO final en
     * esa lista — 2 Coca Original + 1 Zero = 3. La misma cuenta que el motor del
     * POS (`contextoResolucion` → `porGrupo`); por eso el precio va redondeado a
     * centavos, como el `precioFinal` que viaja al POS.
     */
    const claveGrupo = (listaId: number, prodId: number, marcaId: number | null, final: number) =>
      `${listaId}|${marcaId ? `m${marcaId}` : `p${prodId}`}|${Math.round(final * 100) / 100}`;
    const grupoDeItem = new Map<VentaItemDto, Map<number, string>>();
    const porGrupo = new Map<string, number>();
    if (activas.some((l: any) => l.combinaMarca)) {
      for (const it of items) {
        const prod = prodDe.get(Number(it.productoId));
        const c = Number(it.cantidad) || 0;
        if (!prod || !(c > 0)) continue;
        const presId = it.presentacionId ?? null;
        const pres = presId ? presDe.get(presId) : null;
        if (presId && (!pres || pres.productoId !== prod.id)) continue;
        const cf = costosFormato(formatoDeCosto(prod, provs.filter((x) => x.productoId === prod.id)) as any, prod.iva);
        const costo = pres ? costoNetoPresentacion(cf.costoPrecioUnitario, pres.tamKg, prod.merma) : cf.costoPrecioUnitario;
        const claves = new Map<number, string>();
        for (const f of filas) {
          if (f.productoId !== prod.id || (f.presentacionId ?? null) !== presId || !listaDe.get(f.listaId)?.combinaMarca) continue;
          const final = precioVentaFila(costo, f, { iva: prod.iva, redondeo: prod.redondeo ?? redondeo }).finalUnitario;
          const k = claveGrupo(f.listaId, prod.id, prod.marcaId ?? null, final);
          claves.set(f.listaId, k);
          porGrupo.set(k, (porGrupo.get(k) ?? 0) + c);
        }
        grupoDeItem.set(it, claves);
      }
    }

    /* Lo que ya se usó del precio garantizado de cada artículo, renglón por renglón (6/11/2026). */
    const usadoCotizado = new Map<string, number>();
    const resueltos = items.map((it) => {
      const prod = prodDe.get(Number(it.productoId));
      if (!prod) throw new BadRequestException('Uno de los artículos del ticket no existe.');
      const presId = it.presentacionId ?? null;
      const pres = presId ? presDe.get(presId) : null;
      if (presId && (!pres || pres.productoId !== prod.id)) {
        throw new BadRequestException(`El envasado que se está vendiendo no es de ${prod.nombre}.`);
      }
      const etiqueta = `${prod.nombre}${pres ? ` (${pres.tamKg} kg)` : ''}`;
      const cantidad = Number(it.cantidad) || 0;

      /* -- El costo con el que se cotiza, igual que en el catálogo del POS -- */
      const suyos = provs.filter((x) => x.productoId === prod.id);
      const cf = costosFormato(formatoDeCosto(prod, suyos) as any, prod.iva);
      const costo = pres
        ? costoNetoPresentacion(cf.costoPrecioUnitario, pres.tamKg, prod.merma)
        : cf.costoPrecioUnitario;
      /*
       * Y EL COSTO QUE SE CONGELA EN EL RENGLÓN (0072), que es OTRO: el real,
       * con la parte sin factura entera. Se escribe acá —el único momento en
       * que el costo y la venta coinciden en el tiempo— porque el margen de
       * marzo no puede cambiar porque en julio subió el catálogo. El paquete
       * hereda el del kilo por su tamaño, igual que su precio.
       */
      /* El paquete consume sus kilos MÁS la merma del fraccionado (0110). */
      const escala = pres ? escalaPaquete(pres.tamKg, prod.merma) : 1;
      const costoCongelado = cf.costoNetoUnitario * escala;
      const ivaAbsorbidoCongelado = cf.ivaAbsorbidoUnitario * escala;

      /* -- El formato de venta del artículo, ordenado por preferencia -- */
      const suyas = filas
        .filter((f) => f.productoId === prod.id && (f.presentacionId ?? null) === presId && listaDe.has(f.listaId))
        .map((f) => ({ fila: f, lista: listaDe.get(f.listaId)! }))
        .sort((a, b) => a.lista.orden - b.lista.orden);
      if (!suyas.length) {
        throw new BadRequestException(
          `${etiqueta} no tiene formato de venta cargado: no se puede vender hasta que tenga precio.`,
        );
      }

      /*
       * EL PISO. Es la lista base si el artículo la tiene cargada; si no, la
       * última de las suyas — misma caída que el motor del POS, para que un
       * producto sin el piso siga siendo vendible en vez de quedar trabado.
       */
      const piso = suyas.find((s) => s.lista.id === baseId) ?? suyas[suyas.length - 1];

      const elegida = (it.listaId ? suyas.find((s) => s.fila.listaId === it.listaId) : piso) ?? (comoSeCobro ? piso : undefined);
      if (!elegida) {
        throw new BadRequestException(
          `${etiqueta} no se vende con esa lista de precios. Elegí una de las que tiene cargadas.`,
        );
      }

      /*
       * ¿VIENE COTIZADO? El renglón del presupuesto confirmado y vigente que
       * esta venta cierra, si lo hay. Es la puerta que se abre antes que las
       * otras: la casa ya le puso precio por escrito a este artículo.
       */
      const congelado = congelados.get(`${prod.id}:${presId ?? ''}`) ?? null;

      /* -- ¿Se ganó esa lista? Las cuatro puertas, en O -- */
      const esPiso = elegida.fila.listaId === piso.fila.listaId;
      const minimo = Number(elegida.fila.unidadesMinimas) || 0;
      /*
       * El mínimo se mide contra lo que el TICKET lleva de ese producto, no
       * contra este renglón: es la misma cuenta que hace el motor del POS
       * (`agregadosTicket`). Si midiera el renglón, un ticket con el mismo
       * producto en dos renglones tendría el precio habilitado en la pantalla y
       * rechazado por la API — y el cajero se enteraría al cobrar.
       */
      const llevadas = porProducto.get(prod.id) ?? cantidad;
      /* El mínimo de una lista que combina (0260): lo del grupo marca + precio. */
      const claveG = grupoDeItem.get(it)?.get(elegida.fila.listaId);
      const llevadasMinimo = elegida.lista.combinaMarca && claveG ? (porGrupo.get(claveG) ?? llevadas) : llevadas;
      /*
       * EL BULTO CERRADO (1/10/2026, pedido del dueño): llevar la caja entera
       * abre el precio de bulto aunque el ticket no llegue al monto. Dos casos,
       * la misma idea:
       *   · la lista vende "de a N" (caja x12) y el ticket lleva N o más;
       *   · la PRIMERA lista mayorista del artículo, y el ticket lleva un bulto
       *     cerrado del producto (`bultoCerrado`: ficha o caja del proveedor).
       * Los paquetes fraccionados no: su bulto no es el de la madre.
       */
      const bultoLista = Number(elegida.fila.unidades) || 1;
      const primeraMayorista = suyas.find((s) => s.lista.modalidadId === config.modalidadMontoId);
      const bultoProd = !pres && config.mayoristaPorBulto !== false
        && primeraMayorista?.fila.listaId === elegida.fila.listaId
        ? bultoCerrado(prod, suyos) : 0;
      const bultoNecesario = bultoLista > 1 ? bultoLista : bultoProd;
      /* La puerta que abrió la lista, en el orden en que se explica: es lo que
       * queda escrito en el renglón (`listaOrigen`) para poder auditarlo. */
      const puerta: 'base' | 'cliente' | 'auto' | 'marca' | 'bulto' | 'monto' | null = esPiso ? 'base'
        : delCliente.has(elegida.fila.listaId) ? 'cliente'
          : (minimo > 0 && llevadasMinimo + 1e-9 >= minimo) ? 'auto'
            : modalidadesDeMarca.get(prod.marcaId as number)?.has(elegida.lista.modalidadId) ? 'marca'
              /* El «vende por N» de la LISTA vale también para el granel (el paquete
               * de 1 kg «por 5», la bolsa del madre): lo que se excluye del granel
               * es solo el bulto del proveedor de la ficha, que está en kg. Misma
               * regla que el motor del POS (3/10/2026: la caja abría la lista por
               * «bulto cerrado de 5» y acá se rechazaba la venta). */
              : (bultoLista > 1 || prod.tipo !== 'granel') && bultoNecesario > 1 && llevadas + 1e-9 >= bultoNecesario ? 'bulto'
                : (modalidadPorMonto != null && elegida.lista.modalidadId === modalidadPorMonto) ? 'monto'
                  : congelado ? 'auto'
                    : null;
      /* SUCURSAL SIN MAYORISTA (0150): ninguna puerta ni el permiso de pisar
       * precios la abre — ahí todo va a precio minorista. La lista base nunca
       * se rechaza (es el piso del local). */
      if (sinMayorista && !comoSeCobro && !esPiso && elegida.lista.modalidadId === config.modalidadMontoId) {
        throw new BadRequestException(
          `${etiqueta}: ${sinMayorista} no vende mayorista, así que va a precio minorista (la lista ${elegida.lista.nombre} es mayorista).`,
        );
      }
      const habilitada = puerta != null;
      if (!habilitada && !puedePisarPrecio) {
        throw new BadRequestException(
          `${etiqueta}: el ticket no habilita la lista ${elegida.lista.nombre}`
          + `${minimo > 0 ? ` (pide ${minimo} unidades${elegida.lista.combinaMarca ? ' de la marca a ese precio' : ''} y el ticket lleva ${llevadasMinimo})` : ''}`
          + '. Hace falta el permiso para pisar precios.',
        );
      }

      /* -- El precio: el de la fila, salvo que se pise con permiso -- */
      /*
       * EL NETO EXACTO, NO EL DE 2 DECIMALES (25/9/2026, pedido del dueño). La
       * góndola dice $676 y la caja tiene que cobrar $676: con el neto cortado a
       * 2 decimales, al sumarle el IVA daba $675,99. Un precio que llega a menos
       * de un centavo de la lista ES la lista (un catálogo viejo que todavía
       * traía el neto redondeado): se cobra la lista exacta.
       */
      const netoLista = precioVentaFila(costo, elegida.fila, { iva: prod.iva, redondeo: prod.redondeo ?? redondeo }).netoExacto;
      const tipeado = it.precioUnitario != null ? r6(it.precioUnitario) : netoLista;
      const difiere = Math.abs(tipeado - netoLista) > 0.01;
      const pedido = difiere ? tipeado : netoLista;
      /*
       * EL PRECIO COTIZADO NO ES UN PRECIO PISADO.
       *
       * Un presupuesto existe para que el precio no se mueva entre que se cotiza
       * y que se cobra — para eso tiene vencimiento. Sin esta excepción, todo
       * pedido cotizado con una lista que no fuera la base dejaba de poder
       * cerrarse en el POS apenas los precios cambiaban: el vendedor veía
       * "hace falta el permiso para pisar precios" sobre un pedido que la casa
       * ya había prometido por escrito.
       *
       * No es un agujero: el precio tiene que coincidir con el renglón de un
       * presupuesto CONFIRMADO de ESTE cliente, cargado de la base
       * (ver `congeladosDePresupuesto`). No es un número que el cliente HTTP
       * elige — es uno que ya está escrito en un documento.
       */
      /*
       * EL PRECIO GARANTIZADO CUBRE LO COTIZADO, NO MÁS (6/11/2026, decisión del
       * dueño). Si el cliente lleva más de lo que se le cotizó, lo de más va al
       * precio de hoy, en otro renglón (la caja lo parte sola y avisa). Si el
       * precio no cambió, lo de más pasa igual, pero queda con su lista (no como
       * precio de presupuesto); si cambió, sin el permiso de pisar precios se
       * rechaza.
       */
      const claveCot = `${prod.id}:${presId ?? ''}`;
      const cotizaEste = !!congelado && Math.abs(pedido - congelado.precioLista) <= 0.01;
      const usado = cotizaEste ? (usadoCotizado.get(claveCot) ?? 0) + cantidad : 0;
      const excede = cotizaEste && usado > congelado!.cantidad + 1e-6;
      if (excede && difiere && !puedePisarPrecio) {
        const fmt = (n: number) => String(Math.round(n * 1000) / 1000).replace('.', ',');
        throw new BadRequestException(
          `${etiqueta}: el presupuesto cotizó ${fmt(congelado!.cantidad)} a $${congelado!.precioLista.toFixed(2)}; `
          + `lo que pasa de eso va al precio de hoy ($${netoLista.toFixed(2)}) en otro renglón. `
          + 'Actualizá los precios y volvé a cargar la cantidad de más.',
        );
      }
      if (cotizaEste && !excede) usadoCotizado.set(claveCot, usado);
      const honraCotizado = cotizaEste && !excede;
      const pisado = difiere && !honraCotizado;
      /*
       * EL MENSAJE NOMBRA LA CAUSA DE VERDAD (23/9/2026).
       *
       * Quien llega acá NO puede pisar precios, o sea que tampoco pudo tipear
       * ese número: el POS le tiene el campo cerrado. Si el precio que manda
       * difiere del de la lista es porque su catálogo quedó viejo — alguien
       * cambió los precios con su caja abierta. Decirle "hace falta el permiso
       * para pisar precios" lo mandaba a pedir una llave que no arregla nada,
       * con el cliente enfrente.
       *
       * Y se le dice QUÉ HACER, que no es obvio: actualizar los precios no
       * re-valúa lo ya cargado (a propósito — al cliente se le dijo un número),
       * así que ese renglón hay que volver a cargarlo.
       */
      if (pisado && !puedePisarPrecio) {
        throw new BadRequestException(
          `${etiqueta}: la lista ${elegida.lista.nombre} está a $${netoLista.toFixed(2)} `
          + `y el ticket lo trae a $${pedido.toFixed(2)} — los precios cambiaron desde que abriste la caja. `
          + 'Actualizá los precios, borrá ese renglón y volvé a cargarlo. '
          + 'Si el precio lo pusiste a mano, hace falta el permiso para pisarlo.',
        );
      }
      if (pisado && pedido < 0) throw new BadRequestException(`${etiqueta}: el precio no puede ser negativo.`);

      /*
       * -- El descuento: 0..100 por DTO, y el tope A MANO del usuario (0147) --
       * Lo del cliente (su ficha) no es «a mano»: entra siempre. Las ofertas y
       * los descuentos con nombre van aparte y no pasan por acá.
       */
      let desc = Number(it.descuento) || 0;
      const permitido = Math.max(
        descuentoManual.tope, Number(cliente.descuento) || 0,
        descuentoManual.yaAutorizados?.get(`${prod.id}|${presId ?? ''}`) ?? 0,
        congelado?.descuento ?? 0,
      );
      if (desc > permitido + 1e-9 && !puedePisarPrecio) {
        throw new BadRequestException(descuentoManual.tope > 0
          ? `${etiqueta}: el descuento de ${desc}% supera tu tope de ${descuentoManual.tope}% para descuentos a mano.`
          : `${etiqueta}: no tenés habilitado poner descuentos a mano. Las ofertas, el descuento del cliente y los descuentos con nombre sí se aplican.`);
      }

      /*
       * LA OFERTA. El importe que descuenta lo calcula el motor del POS, así que
       * acá no se recalcula: se ACOTA. La promo tiene que existir y estar activa,
       * y si es de las que se expresan en porcentaje, no puede descontar más que
       * ese porcentaje del renglón.
       *
       * PENDIENTE anotado en /info: para `nxm`, `pack`, `precio_fijo` y `combo` el
       * techo sigue siendo el bruto del renglón, porque el importe exacto depende
       * del alcance y de los componentes — eso pide reevaluar las ofertas en el
       * servidor, que es trabajo aparte.
       */
      let ofertaDesc = Math.max(0, Number(it.ofertaDescuento) || 0);
      let ofertaId = it.ofertaId ?? null;
      if (ofertaDesc > 0 && !comoSeCobro) {
        const of = ofertaId ? ofertasActivas.get(ofertaId) : null;
        if (!of) {
          throw new BadRequestException(`${etiqueta}: la oferta que descuenta ese importe no está activa.`);
        }
        if (!ofertaVigenteAhora(of, ahora, sucursalId)) {
          throw new BadRequestException(
            `${etiqueta}: la oferta "${of.nombre}" no está vigente ahora (fuera de fecha, de día o de sucursal).`,
          );
        }
        /*
         * PRIMERO EL ALCANCE, que no se miraba en absoluto: alcanzaba con que
         * existiera UNA promo activa en el sistema para colgarle su descuento a
         * cualquier producto. Con un 3×2 de galletitas vivo, un renglón de aceite
         * de $80.000 se cobraba $1 y quedaba registrado como "promo aplicada".
         */
        if (!ofertaAlcanza(of, {
          productoId: prod.id, presentacionId: presId,
          marcaId: prod.marcaId as number | null, categoriaId: prod.categoriaId as number | null,
          etiquetas: etiquetasDe.get(prod.id) ?? [],
        })) {
          throw new BadRequestException(
            `${etiqueta}: la oferta "${of.nombre}" no incluye este artículo.`,
          );
        }
        /*
         * Y LA LISTA SOBRE LA QUE CORRE (0065), que tampoco se miraba: la
         * restricción vivía únicamente en el motor del navegador, así que un
         * pedido armado a mano le colgaba una promo de mostrador a un renglón
         * cotizado a precio mayorista — que es exactamente el doble beneficio
         * que esa restricción existe para impedir.
         *
         * Vacío = corre en todas. Y se compara contra la lista con la que el
         * renglón quedó cotizado, no contra su origen.
         */
        const listasOferta = String((of as any).listas ?? '').split(',')
          .map((x) => parseInt(x.trim(), 10)).filter((n) => Number.isFinite(n) && n > 0);
        if (listasOferta.length && !listasOferta.includes(elegida.fila.listaId as number)) {
          throw new BadRequestException(
            `${etiqueta}: la oferta "${of.nombre}" no corre sobre la lista ${elegida.lista.etiqueta || elegida.lista.nombre}.`,
          );
        }
        /*
         * Y DESPUÉS EL TECHO, ahora por mecánica y no solo para las de
         * porcentaje. El importe exacto lo sigue calculando el motor del POS
         * (recalcula con cada tecla); acá se acota cuánto puede llegar a ser.
         *
         * `null` es el combo y la de ticket: su ahorro se reparte entre renglones
         * de productos distintos, así que no se puede derivar de este renglón
         * solo. Para esos dos el techo sigue siendo el bruto —queda anotado en
         * Pendientes— pero ya no se les puede pedir prestado el descuento para
         * otro producto, que era la parte grave.
         */
        const techo = techoDeOferta(of, {
          productoId: prod.id, cantidad, precioUnitario: pedido, descuento: desc, iva: prod.iva,
        });
        if (techo != null && ofertaDesc > techo + 0.01) {
          throw new BadRequestException(
            `${etiqueta}: la oferta "${of.nombre}" descuenta hasta $${techo.toFixed(2)} y se está aplicando $${ofertaDesc.toFixed(2)}.`,
          );
        }
      } else if (!(ofertaDesc > 0)) {
        // Sin importe no hay promo: se limpia la etiqueta para que el ticket no
        // diga "3×2" en un renglón que se cobró entero.
        ofertaId = null;
        ofertaDesc = 0;
      }

      /*
       * EL DESCUENTO CON NOMBRE, y va último por dos motivos que no son de estilo.
       *
       * DESPUÉS DEL TOPE: el porcentaje de acá lo autorizó el dueño al crear el
       * descuento, no la cajera al tipearlo, así que no pasa por
       * el tope de descuento a mano del usuario. Si se evaluara antes, "Atención por tardanza 25%"
       * sería rechazado por el tope del 10% y el descuento no serviría para nada.
       * El tope sigue vivo para lo que el vendedor pone a mano, que es lo que
       * esa configuración existe para acotar.
       *
       * DESPUÉS DE LA OFERTA, y solo si no hay: un renglón en 3×2 o con precio
       * fijo ya tiene su beneficio, y sumarle un 20% es pagar dos veces la misma
       * promoción (decisión del dueño, 14/8/2026).
       *
       * Y GANA EL MAYOR, nunca se suman. Dos descuentos del 25% sumados dejan el
       * producto a mitad de precio; encadenados, en 43%. El cliente entiende
       * "te hago el mejor de los dos", y es el único criterio que no puede
       * regalar de más por accidente.
       *
       * `descuentoId` se llena SOLO si ganó: si el 25% del cliente le gana al
       * 20% de "Familiares", ese renglón no es de Familiares, y el reporte de
       * cuánto cuesta cada autorización no tiene que contarlo.
       */
      let descuentoId: number | null = null;
      let descuentoNombre = '';
      /* Lo que el renglón traía por su cuenta, capturado ANTES de que el
       * nombrado lo pise. Es lo único que permite volver atrás sin adivinar. */
      const descuentoBase = desc;
      if (ofertaDesc === 0) {
        const dNom = descuentosPorLista.get(elegida.fila.listaId as number);
        if (dNom && dNom.porcentaje > desc + 1e-9) {
          desc = dNom.porcentaje;
          descuentoId = dNom.id;
          descuentoNombre = dNom.nombre;
        }
      }

      /*
       * EL CUPÓN DE LA TIENDA (0190): el renglón lleva el descuento que prometió
       * el pedido —con la parte del cupón adentro— y ninguna otra cosa le ganó.
       * Con oferta (0199), la promo corre aparte y el % del renglón es solo el
       * cupón. Si la cajera lo cambió, ya no es el del cupón: se cuenta como a mano.
       */
      const conCupon = !!congelado?.cuponId && congelado.cuponPct > 0 && !descuentoId
        && Math.abs(desc - congelado.descuento) < 1e-6;

      return {
        ...it,
        descuentoId,
        descuentoNombre,
        descuentoBase,
        cuponId: conCupon ? congelado!.cuponId : null,
        cuponPct: conCupon ? congelado!.cuponPct : 0,
        cuponDescuento: 0,
        cantidad,
        listaId: elegida.fila.listaId,
        lista: elegida.lista.etiqueta || elegida.lista.nombre || '',
        /*
         * El origen lo dice el SERVIDOR, no es una etiqueta que el cliente elige
         * para que su renglón parezca legal. 'presupuesto' va primero porque es
         * lo contrario de 'manual' aunque los dos se salgan del precio de lista:
         * uno está respaldado por un documento y el otro es alguien tocándolo en
         * el mostrador. Confundirlos volvería inútil esta columna, que existe
         * justamente para poder auditar quién regala precio mayorista.
         */
        /* La puerta exacta (1/10/2026): cliente, cantidad ('auto'), marca,
         * bulto o monto; 'manual' si ninguna la abrió y la habilitó el permiso
         * de pisar precios — antes eso quedaba como 'auto' y parecía ganado.
         * Los medios de pago ya no dependen del origen sino de la modalidad
         * (`validarMediosMayorista`). */
        listaOrigen: honraCotizado ? 'presupuesto' : (pisado ? 'manual' : (puerta ?? 'manual')),
        /*
         * `precioLista` es el de la fila... salvo en el cotizado, donde el precio
         * de referencia ES el que se prometió: si acá quedara el de hoy, el
         * ticket mostraría un "descuento" fantasma por la diferencia entre el
         * precio viejo y el nuevo, y ese número entra en los reportes.
         */
        precioLista: honraCotizado ? congelado!.precioLista : netoLista,
        precioUnitario: pedido,
        descuento: desc,
        ofertaId,
        ofertaDescuento: ofertaDesc,
        iva: prod.iva,
        /* El costo congelado (0072): margen real = neto − costo; el aparente
         * le devuelve el IVA absorbido. El % viaja para agrupar después. */
        costoUnitario: costoCongelado,
        ivaAbsorbidoUnitario: ivaAbsorbidoCongelado,
        porcSinFactura: cf.porcSinFactura,
      } as RenglonResuelto;
    });

    /*
     * Y UN DESCUENTO NO PUEDE QUEDAR COLGADO DE UNA LISTA QUE EL TICKET NO USA.
     *
     * La lista de cada renglón la decide el SERVIDOR (por condición, por monto,
     * por presupuesto), así que el POS puede haber ofrecido el descuento con un
     * ticket que después cambió de lista solo. Sin este chequeo el descuento
     * quedaría "aplicado" sin tocar un peso: la pantalla lo muestra activo, el
     * total no baja, y nadie entiende por qué.
     *
     * Va acá y no antes porque recién ahora se sabe con qué lista quedó cada
     * renglón.
     */
    if (comoSeCobro) return resueltos;
    for (const d of descuentosPorLista.values()) {
      if (!resueltos.some((r) => r.listaId === d.listaId)) {
        throw new BadRequestException(
          `El descuento "${d.nombre}" es de otra lista de precios: ningún renglón de este ticket la usa.`,
        );
      }
    }
    /* El combo se acota recién acá: su techo es del ticket, no del renglón. */
    const nombres = new Map<number, string>(prods.map((p) => [p.id, p.nombre]));
    const faltanNombres = [...new Set([...ofertasActivas.values()]
      .filter((o: any) => o.tipo === 'combo' && resueltos.some((r) => r.ofertaId === o.id))
      .flatMap((o: any) => (o.componentes ?? []).map((c: any) => Number(c.productoId))))]
      .filter((pid) => !nombres.has(pid));
    if (faltanNombres.length) {
      for (const p of await this.db.select({ id: productos.id, nombre: productos.nombre }).from(productos)
        .where(inArray(productos.id, faltanNombres))) nombres.set(p.id, p.nombre);
    }
    const errCombo = errorTechoCombos(resueltos, ofertasActivas, (pid) => nombres.get(pid) ?? `producto ${pid}`);
    if (errCombo) throw new BadRequestException(errCombo);
    const errTicket = errorMontoOfertaTicket(resueltos, ofertasActivas);
    if (errTicket) throw new BadRequestException(errTicket);
    const errCantidad = errorUmbralCantidad(resueltos, ofertasActivas);
    if (errCantidad) throw new BadRequestException(errCantidad);
    return resueltos;
  }

  /**
   * Neto, descuento, IVA y total de ítems + extras. Un único lugar para que el
   * borrador, la edición y la confirmación no puedan descuadrar entre sí.
   *
   * Recibe los renglones YA resueltos por `resolverRenglones`: acá solo hay
   * aritmética, y ningún número de esta función viene del cliente sin pasar por
   * ese portero.
   *
   * SE REDONDEA RENGLÓN POR RENGLÓN, y no una sola vez al final. Son dos cosas:
   *
   *  1. El renglón se GUARDA redondeado (`subtotal: money(neto)`), así que
   *     acumular el neto crudo dejaba una cabecera que no era la suma de sus
   *     propias filas: el ticket impreso no cerraba consigo mismo.
   *  2. El POS suma exactamente así (`totalesTicket` en domain/pos.js redondea
   *     cada renglón). Con cuatro renglones de granel de medio centavo la
   *     diferencia llegaba a $0,02 y `validarPagos` —que tolera un centavo—
   *     rechazaba el cobro con "los pagos suman $X y el total es $Y", con el
   *     cliente enfrente y sin nada para corregir en pantalla.
   */
  private calcularTotales(itemsDto: RenglonResuelto[] = [], extrasDto: VentaExtraDto[] = []) {
    let subtotalNeto = 0;
    let descuentoTotal = 0;
    let ivaTotal = 0;

    const items = itemsDto.map((it) => {
      const cantidad = Number(it.cantidad) || 0;
      if (cantidad <= 0) throw new BadRequestException('Todas las cantidades deben ser mayores a 0.');
      const precioUnitario = Number(it.precioUnitario ?? it.precioLista) || 0;
      const precioListaItem = Number(it.precioLista ?? it.precioUnitario) || 0;
      const desc = Number(it.descuento) || 0;
      const ivaP = it.iva != null ? Number(it.iva) : 21;

      const brutoCrudo = cantidad * precioUnitario;
      const bonificado = brutoCrudo * (1 - desc / 100);
      // La oferta resta un IMPORTE neto después del descuento porcentual; el
      // tope en 0 evita que una promo mal calculada deje un renglón negativo.
      const ofertaDesc = Math.min(Math.max(0, Number(it.ofertaDescuento) || 0), bonificado);
      const netoCrudo = bonificado - ofertaDesc;
      /*
       * Lo que fue cupón (0190), neto: la última capa del %. En un renglón con
       * oferta (0199) la caja cuenta el % primero y la promo después (la achica):
       * así cupón + oferta suman exacto lo que se descontó. En una nota de
       * crédito viene ya prorrateado.
       */
      const cuponDesc = it.cuponPct ? descuentoCuponNeto(bonificado, it.cuponPct) : Number(it.cuponDescuento) || 0;
      const bruto = money(brutoCrudo);
      const neto = money(netoCrudo);
      subtotalNeto += neto;
      descuentoTotal += bruto - neto;
      // El IVA sale del neto SIN redondear y se redondea después, igual que
      // `calcularRenglon` del POS: mismo número en la pantalla y en el papel.
      ivaTotal += money((netoCrudo * ivaP) / 100);

      return {
        productoId: it.productoId,
        presentacionId: it.presentacionId ?? null,
        listaId: it.listaId ?? null,
        lista: (it.lista ?? '').trim(),
        listaOrigen: (it.listaOrigen ?? 'base') as any,
        cantidad,
        precioLista: precioListaItem,
        descuento: desc,
        precioUnitario,
        ofertaId: it.ofertaId ?? null,
        oferta: (it.oferta ?? '').trim(),
        ofertaDescuento: money(ofertaDesc),
        /*
         * ESTA FUNCIÓN ARMA EL RENGLÓN CAMPO POR CAMPO, no con un spread. Es a
         * propósito —nada llega a la tabla sin estar nombrado acá— pero tiene su
         * contracara: una columna nueva que no se agregue en esta lista se
         * pierde EN SILENCIO al guardar. Sin estas dos líneas, el descuento se
         * aplicaría al total y el ticket no diría de dónde salió.
         */
        descuentoId: (it as any).descuentoId ?? null,
        descuentoNombre: ((it as any).descuentoNombre ?? '').trim(),
        /* Y sin ESTA, reabrir el borrador devolvería el porcentaje autorizado
         * como si lo hubiera tipeado el vendedor: el autoguardado siguiente lo
         * rebotaría contra el tope y el ticket quedaría trabado. */
        descuentoBase: (it as any).descuentoBase ?? desc,
        /* El cupón de la tienda (0190): solo informa, la plata ya está en `descuento`. */
        cuponId: it.cuponId ?? null,
        cuponDescuento: money(cuponDesc),
        refItemId: (it as any).refItemId ?? null,
        /* El costo congelado (0072). `?? null`, no `?? 0`: si un camino no lo
         * resolvió, "sin dato" tiene que quedar como NULL — un cero acá es un
         * margen del 100% inventado en los reportes. */
        costoUnitario: (it as any).costoUnitario ?? null,
        ivaAbsorbidoUnitario: (it as any).ivaAbsorbidoUnitario ?? null,
        porcSinFactura: (it as any).porcSinFactura ?? null,
        iva: ivaP,
        subtotal: money(neto),
      };
    });

    const extras = (extrasDto ?? [])
      .filter((e) => Number(e.importe) > 0)
      .map((e) => {
        const importe = money(e.importe);
        const ivaP = e.iva != null ? Number(e.iva) : 21;
        subtotalNeto += importe;
        ivaTotal += (importe * ivaP) / 100;
        return { concepto: (e.concepto || 'Extra').trim(), importe, iva: ivaP };
      });

    subtotalNeto = money(subtotalNeto);
    ivaTotal = money(ivaTotal);
    return {
      items, extras, subtotalNeto,
      descuentoTotal: money(descuentoTotal),
      ivaTotal,
      total: money(subtotalNeto + ivaTotal),
    };
  }

  /* --------------------------- Recargo por cuotas --------------------------- */

  /**
   * EL RECARGO POR FINANCIACIÓN, calculado ENTERO por el servidor (0100).
   *
   * El cliente manda el plan de cuotas y nada más. Ni el porcentaje ni el
   * monto: si mandara el recargo, cualquiera podría cobrar una venta
   * declarando que la mitad es financiación, y ese dinero saldría del margen
   * de los productos sin que ningún reporte lo notara.
   *
   * LA CUENTA, Y POR QUÉ ASÍ. La base es lo que queda para la tarjeta después
   * de los otros medios: si el cliente paga $5.000 en efectivo de una venta de
   * $10.000, el recargo corre sobre los $5.000 que van al posnet y no sobre
   * los $10.000 — cobrarle financiación a la plata que pagó en mano sería
   * cobrarle de más. De ahí sale el importe final de ese pago, y el servidor
   * lo PISA: dejar el que mandó la pantalla abriría un cent de diferencia
   * contra el total, y la caja rebotaría con un mensaje que nadie entiende.
   *
   * UN SOLO PLAN POR VENTA. Dos tarjetas con cuotas distintas dejan la base
   * sin repartir de forma única, y adivinarla es inventar plata. El caso real
   * es uno: el cliente financia con una tarjeta.
   */
  private aplicarRecargoCuotas(
    pagos: VentaPagoDto[], totalMercaderia: number, config: any,
  ): { pagos: VentaPagoDto[]; recargo: number; cuotas: number | null; porcentaje: number } {
    const conPlan = (pagos ?? []).filter((p) => p.cuotas && Number(p.importe) > 0);
    if (!conPlan.length) return { pagos, recargo: 0, cuotas: null, porcentaje: 0 };
    if (conPlan.length > 1) {
      throw new BadRequestException('Una venta lleva un solo plan de cuotas: cobrá el resto con otro medio.');
    }
    const pago = conPlan[0];
    if (pago.medio !== 'tarjeta_credito') {
      throw new BadRequestException('Las cuotas son de la tarjeta de crédito.');
    }
    const porcentaje = porcentajeRecargo(config, pago.cuotas);
    /* Plan sin recargo cargado: es válido y frecuente (1 cuota al 0%). Queda
     * anotado igual —para saber en qué plan se cobró— pero no suma nada. */
    if (porcentaje <= 0) return { pagos, recargo: 0, cuotas: pago.cuotas ?? null, porcentaje: 0 };

    const otros = money((pagos ?? [])
      .filter((p) => p !== pago)
      .reduce((a, p) => a + (Number(p.importe) || 0), 0));
    const base = money(totalMercaderia - otros);
    if (base <= 0) {
      throw new BadRequestException('Los otros medios ya cubren la venta: no queda nada para financiar.');
    }
    const recargo = money((base * porcentaje) / 100);
    return {
      pagos: (pagos ?? []).map((p) => (p === pago
        ? { ...p, importe: money(base + recargo), recargo } as VentaPagoDto
        : p)),
      recargo,
      cuotas: pago.cuotas ?? null,
      porcentaje,
    };
  }

  /* ------------------------------ Validaciones ------------------------------ */

  /** Al contado los pagos cubren el total exacto; en cta. cte. no hay pagos. */
  private validarPagos(condicionPago: string, pagos: VentaPagoDto[], total: number) {
    /* El vuelto se mira ANTES de descartar los renglones en 0: uno con vuelto y
     * sin importe se perdería callado, y ese efectivo ya salió del cajón. */
    const sinVuelto = errorDeVuelto(pagos ?? [], condicionPago, (m) => NOMBRE_MEDIO[m] ?? m);
    if (sinVuelto) throw new BadRequestException(sinVuelto);
    const validos = (pagos ?? []).filter((p) => Number(p.importe) > 0);
    if (condicionPago === 'contado') {
      if (!validos.length) throw new BadRequestException('Indicá con qué se paga la venta.');
      const pagado = money(validos.reduce((a, p) => a + Number(p.importe), 0));
      if (Math.abs(pagado - total) > 0.01) {
        throw new BadRequestException(`Los pagos suman $${pagado.toFixed(2)} y el total es $${total.toFixed(2)}.`);
      }
    } else if (validos.length) {
      throw new BadRequestException('Una venta en cuenta corriente no lleva pagos: se cobra con un recibo.');
    }
    for (const p of validos) {
      if (p.medio === 'transferencia_proveedor' && !p.cuentaDisponibleId) {
        throw new BadRequestException('Elegí a qué cuenta del proveedor va la transferencia.');
      }
      if (p.medio === 'nota_credito' && !p.ncVentaId) {
        throw new BadRequestException('Elegí la nota de crédito del cambio.');
      }
    }
    if (validos.filter((p) => p.medio === 'nota_credito').length > 1) {
      throw new BadRequestException('Un cambio usa una sola nota de crédito.');
    }
    return validos;
  }

  /**
   * Los renglones de pago de la venta, y el puente con Cuentas disponibles
   * (0095): cada 'transferencia_proveedor' deja su pago al proveedor en la
   * MISMA transacción. Corre en los dos caminos de emisión (`crear` y
   * `confirmar`) para que ninguno pueda quedarse con una regla distinta.
   */
  private async insertarPagos(
    tx: any, ventaId: number, pagos: VentaPagoDto[],
    ctx: ContextoCobro & { turnoId: number | null },
  ) {
    if (!pagos.length) return;
    const filas = await tx.insert(ventaPagos).values(pagos.map((p) => ({
      ventaId, medio: p.medio, importe: money(p.importe), referencia: p.referencia ?? '',
      ncVentaId: p.ncVentaId ?? null,
      vuelto: vueltoDe(p),
      /* El plan y su recargo quedan CONGELADOS en el pago (0100): cambiar el %
       * en configuración mañana no puede mover lo que ya se cobró. Es lo que
       * hace que "cuánto me llevó la financiación" se responda sumando, sin
       * volver a calcular nada sobre datos que ya cambiaron. */
      cuotas: p.cuotas ?? null,
      recargo: money((p as any).recargo ?? 0),
    }))).returning({ id: ventaPagos.id });
    /* A la cuenta disponible va lo TRANSFERIDO (0258: importe + vuelto), que es
     * lo que de verdad le llegó. Con vuelto la plata ya está ahí: puede pasarse
     * de lo que le faltaba, como con «ya le transfirió de más». */
    const tercerizados = pagos
      .map((p, i) => ({
        cuentaDisponibleId: p.cuentaDisponibleId!, importe: transferidoDe(p), ventaPagoId: filas[i].id, medio: p.medio,
        deMas: p.deMas === true || vueltoDe(p) > 0,
      }))
      .filter((p) => p.medio === 'transferencia_proveedor');
    if (tercerizados.length) await this.ctasDisp.registrarDeVenta(tx, tercerizados, ctx);
    await this.sacarVueltos(tx, pagos.map((p, i) => ({ ventaPagoId: filas[i].id, importe: money(p.importe), vuelto: vueltoDe(p) })), ctx);
  }

  /**
   * EL VUELTO DE UNA TRANSFERENCIA SALE DEL CAJÓN (0258). Un egreso del turno
   * por cada renglón con vuelto, atado a su renglón: el arqueo, el cierre, la
   * conciliación de cajas y «¿Dónde está mi plata?» ya cuentan los egresos, así
   * que nadie tiene que acordarse de restarlo aparte. Muere con la venta (ver
   * `anular`). Con el turno candado y abierto: ese efectivo salió de un cajón y
   * tiene que estar en su arqueo.
   */
  private async sacarVueltos(
    tx: any, filas: { ventaPagoId: number; importe: number; vuelto: number }[], ctx: ContextoCobro & { turnoId: number | null },
  ) {
    const conVuelto = filas.filter((f) => f.vuelto > 0);
    if (!conVuelto.length) return;
    if (!ctx.turnoId) {
      throw new BadRequestException(
        'El vuelto en efectivo sale del cajón, y esta venta no está en ningún turno de caja abierto. '
        + 'Abrí la caja para cobrarla con vuelto, o cargá la transferencia solo por lo que paga la venta.',
      );
    }
    const [sesion] = await tx.select().from(cajaSesiones).where(eq(cajaSesiones.id, ctx.turnoId)).limit(1).for('update');
    if (!sesion || sesion.estado !== 'abierta') {
      throw new BadRequestException('El turno de caja se cerró: el vuelto en efectivo no tiene de qué cajón salir. Abrí el turno nuevo y volvé a cobrar.');
    }
    await tx.insert(cajaMovimientos).values(conVuelto.map((f) => ({
      cajaSesionId: ctx.turnoId!, tipo: 'egreso' as const, importe: f.vuelto,
      motivo: motivoVuelto(ctx.documento, ctx.clienteNombre, f.importe, f.vuelto),
      usuarioId: ctx.usuarioId ?? null, ventaPagoId: f.ventaPagoId,
    })));
  }

  /* ---------------------- Facturación electrónica ---------------------- */

  /**
   * LOS RENGLONES DE LA VENTA COMO LOS QUIERE ARCA: neto y alícuota.
   *
   * Los `extras` (envío, packaging) entran igual que la mercadería — son parte
   * del comprobante y cada uno tiene su propia alícuota. Dejarlos afuera haría
   * que las bases no sumen el neto y ARCA rechace todo.
   */
  private renglonesFiscales(items: any[], extras: any[]) {
    return [
      ...(items ?? []).map((it) => ({ neto: Number(it.subtotal) || 0, iva: Number(it.iva) ?? 21 })),
      ...(extras ?? []).map((e) => ({ neto: Number(e.importe) || 0, iva: Number(e.iva) ?? 21 })),
    ].filter((r) => Math.abs(r.neto) > 0.0001);
  }

  /**
   * RESUELVE EL COMPROBANTE FISCAL, con el fallback de ARCA caído (0073/0075).
   *
   * Si lo pedido no es factura, pasa de largo. Si es factura, pide el CAE:
   *   - ARCA contesta → sale la factura con su letra, su CAE y **el número que
   *     dio ARCA** (ver abajo).
   *   - ARCA no contesta, o rechaza → **la venta NO se cae**: sale como ticket
   *     provisorio con `facturarPendiente` y el motivo guardado. El cliente se
   *     lleva su mercadería y el papel fiscal se emite después.
   *   - ARCA apagado → factura interna sin CAE, numeración local, como hasta
   *     hoy. Es la etapa previa y no cambia nada.
   *
   * **EL NÚMERO Y EL PUNTO DE VENTA VIENEN DE ARCA.** No es un detalle: la
   * numeración fiscal la lleva ARCA y un contador local no puede competir con
   * ella. Y el punto de venta de web services es OTRO que el de los tickets
   * internos (tienen numeraciones independientes), así que el comprobante
   * fiscal se guarda con el suyo.
   *
   * Corre ANTES de la transacción de stock, a propósito: un web service lento
   * adentro de una transacción abierta es veneno para toda la caja.
   */
  /**
   * EL PUNTO DE VENTA FISCAL DEL LOCAL QUE VENDE (0077).
   *
   * ARCA declara los puntos de venta contra un DOMICILIO, y cada uno lleva su
   * numeración correlativa independiente. Por eso es de la sucursal y no de la
   * empresa: la factura de Belgrano 728 sale por el punto de venta declarado
   * en Belgrano 728, y su correlativo no tiene nada que ver con el de la
   * Distribuidora.
   *
   * FACTURA POR SUCURSAL (0124, 30/9/2026). Una sucursal factura
   * electrónicamente SOLO si tiene su punto de venta Y la marca
   * `facturaElectronica`. Antes, una sin punto de venta propio caía al de la
   * variable de entorno: con ARCA prendido, una venta de un Express salía como
   * factura REAL por el punto de venta de la Distribuidora, con otro
   * domicilio. Ya no hay caída: sin lo suyo, esa sucursal trabaja como antes
   * de ARCA (ver `configFiscal`).
   */
  private async fiscalSucursal(sucursalId?: number | null): Promise<{ ptoVta: number | null; habilitada: boolean; nombre: string }> {
    if (!sucursalId) return { ptoVta: null, habilitada: false, nombre: 'sin sucursal' };
    const [s] = await this.db.select({ pv: sucursales.puntoVenta, fe: sucursales.facturaElectronica, nombre: sucursales.nombre })
      .from(sucursales).where(eq(sucursales.id, sucursalId)).limit(1);
    const ptoVta = Number(String(s?.pv ?? '').replace(/\D/g, '')) || null;
    return { ptoVta, habilitada: !!s?.fe && !!ptoVta, nombre: s?.nombre ?? 'sucursal' };
  }

  /**
   * La configuración de ventas VISTA DESDE ESA SUCURSAL: ARCA cuenta como
   * prendido solo si el interruptor general está prendido Y la sucursal
   * factura. Todo lo demás (tipo por defecto, medios que exigen factura, la
   * emisión) sigue leyendo `arcaHabilitado` como siempre, así que una sucursal
   * sin factura electrónica se comporta exactamente como el sistema antes de
   * ARCA: comprobante interno, numeración propia, sin CAE.
   */
  private configFiscal(config: any, suc: { habilitada: boolean }) {
    return { ...config, arcaHabilitado: !!config.arcaHabilitado && suc.habilitada };
  }

  /**
   * FACTURA A UN CUIT DESDE LA CAJA (0125, pedido del dueño). Arma el comprador
   * congelado de la factura y dice si ese CUIT ya es cliente.
   *
   * Reglas (decididas con el dueño):
   *   · Solo facturando, al contado, con el ticket a Consumidor Final y en una
   *     sucursal que factura con ARCA.
   *   · La condición de IVA la pone ARCA (padrón, con lo guardado 7 días): la
   *     pantalla solo manda el CUIT. Eso decide si sale A o B.
   *   · Si ARCA no responde, los datos cargados a mano valen —también los de
   *     un cajero— y la factura queda marcada `manual` para revisarla.
   *   · Si el CUIT ya es cliente, la venta queda a su nombre, sin recalcular
   *     los precios del ticket.
   */
  private async resolverFacturaCuit(
    dto: ConfirmarVentaDto, cliente: any, config: any, condicionPago: string,
    suc: { habilitada: boolean; nombre: string },
  ): Promise<{ receptor: ReceptorVenta; clienteExistente: any | null }> {
    const f = dto.facturaCuit!;
    if (dto.tipo !== 'factura') throw new BadRequestException('«Factura a CUIT» es para facturar (F8), no para liquidar.');
    if (condicionPago !== 'contado') throw new BadRequestException('«Factura a CUIT» es al contado. Para cuenta corriente, el comprador tiene que ser cliente.');
    if (!cliente?.esConsumidorFinal) {
      throw new BadRequestException(`El ticket ya está a nombre de ${cliente?.nombre ?? 'un cliente'}: se factura a él. «Factura a CUIT» es para ventas a Consumidor Final.`);
    }
    if (!config.arcaHabilitado || !suc.habilitada) {
      throw new BadRequestException(`${suc.nombre} todavía no factura con ARCA: no se puede facturar a un CUIT desde esta caja.`);
    }
    const cuit = soloDigitos(f.cuit);
    if (!cuitValido(cuit)) throw new BadRequestException('Ese CUIT no es válido: revisá los 11 números.');

    let receptor: ReceptorVenta;
    try {
      /* Con datos a mano NO se vuelve a esperar a ARCA (la caja ya esperó y no
       * contestó): vale lo guardado si lo hay, y si no, lo cargado. */
      if (f.manual) {
        const [g] = await this.db.select({ datos: padronCuit.datos }).from(padronCuit).where(eq(padronCuit.cuit, cuit)).limit(1);
        if (g?.datos) {
          const d = g.datos as any;
          receptor = { nombre: d.nombre, tipoDoc: 'cuit', numeroDoc: cuit, condicionIva: d.condicionIva, direccion: d.direccion ?? '', localidad: d.localidad ?? '', manual: false };
        } else {
          const nombre = f.manual.nombre.trim();
          if (!nombre) throw new BadRequestException('Cargá el nombre o la razón social del comprador.');
          receptor = {
            nombre, tipoDoc: 'cuit', numeroDoc: cuit, condicionIva: f.manual.condicionIva,
            direccion: (f.manual.direccion ?? '').trim(), localidad: (f.manual.localidad ?? '').trim(), manual: true,
          };
        }
      } else {
        const d = await consultarCuit(this.db, cuit);
        receptor = { nombre: d.nombre, tipoDoc: 'cuit', numeroDoc: cuit, condicionIva: d.condicionIva, direccion: d.direccion, localidad: d.localidad, manual: false };
      }
    } catch (e) {
      if (e instanceof ErrorPadron) {
        throw new BadRequestException(e.reintentable
          ? `${e.message} Cargá los datos a mano para facturar igual.`
          : e.message);
      }
      throw e;
    }

    const [existente] = await this.db.select().from(clientes)
      .where(and(eq(clientes.numeroDoc, cuit), eq(clientes.esConsumidorFinal, false), eq(clientes.activo, true)))
      .limit(1);
    return { receptor, clienteExistente: existente ?? null };
  }

  /** El comprador de la factura: el congelado si se facturó a un CUIT (0125), si no el cliente. */
  private compradorDe(cliente: any, receptor: ReceptorVenta | null | undefined) {
    if (!receptor) return cliente;
    return {
      ...cliente, nombre: receptor.nombre, tipoDoc: receptor.tipoDoc, numeroDoc: receptor.numeroDoc,
      condicionIva: receptor.condicionIva, direccion: receptor.direccion, localidad: receptor.localidad, esConsumidorFinal: false,
    };
  }

  private async resolverFiscal(
    quiereFactura: boolean,
    cliente: any,
    config: any,
    venta: { total: number; neto: number; iva: number; items: any[]; extras: any[]; fecha?: Date },
    opciones: {
      reservado?: { cbteNro: number; cbteTipo: number } | null;
      reservar?: (nro: number, tipo: number) => Promise<void>;
      /** El punto de venta del local que emite (0077). Ver `fiscalSucursal`. */
      ptoVta?: number | null;
    } = {},
  ) {
    const vacio = {
      tipo: null as string | null,
      cae: '', caeVencimiento: null as Date | null, fecha: null as Date | null,
      cbteNro: null as number | null, puntoVenta: null as string | null,
      facturarPendiente: false, facturarMotivo: '',
      /* Por qué quedó pendiente (0109): 'caido' = ARCA no respondió, se
       * reintenta igual; 'rechazo' = un dato que ARCA no acepta; 'config' =
       * la facturación no está lista. Solo 'caido' dice "servicio caído". */
      facturarCausa: '' as '' | 'caido' | 'rechazo' | 'config',
      facturarCbteNro: null as number | null, facturarCbteTipo: null as number | null,
    };
    if (!quiereFactura) return vacio;

    const letra = letraFacturaPara(cliente, config);

    /*
     * DOS COSAS DISTINTAS, Y HACEN FALTA LAS DOS:
     *
     *   `arcaHabilitado`   la INTENCIÓN — el dueño quiere facturar
     *                      electrónicamente. Vive en la configuración y se
     *                      prende desde una pantalla.
     *   `arca.disponible()` la CAPACIDAD — hay certificado, CUIT y punto de
     *                      venta cargados. Vive en el entorno del servidor.
     *
     * Apagado el interruptor, el comprobante sale con la numeración local y
     * sin CAE: es la etapa previa y no cambia nada de lo que ya funcionaba.
     */
    if (!config.arcaHabilitado) return { ...vacio, tipo: letra };

    /* Red de seguridad (0124): con ARCA prendido para esta sucursal SIEMPRE hay
     * punto de venta propio (`fiscalSucursal`). Si igual faltara, no se cae al
     * de la variable de entorno —sería facturar con el domicilio de otro local—. */
    if (!opciones.ptoVta) {
      throw new BadRequestException('Esta sucursal no tiene punto de venta de ARCA propio: no se puede facturar electrónicamente desde acá.');
    }

    /*
     * EL COMPRADOR SIN IDENTIFICAR, POR ENCIMA DEL TOPE (28/9/2026). ARCA
     * rechaza esa Factura B, y rechazada no es "caída": el provisorio que
     * quedaba no se podía facturar después sin cambiar el cliente. Acá se frena
     * ANTES de cobrar y de tocar stock (este paso corre antes de la
     * transacción en los tres caminos: caja, venta directa y reintento), con
     * el ticket intacto para elegir el cliente y volver a cobrar.
     */
    const tope = Number(config.topeSinIdentificar) || 0;
    const letraFiscal = letra === 'factura_a' ? 'A' : letra === 'factura_c' ? 'C' : 'B';
    if (faltaIdentificar(letraFiscal, cliente, venta.total, tope)) {
      throw new BadRequestException(
        `Esta venta de $${Number(venta.total).toLocaleString('es-AR', { minimumFractionDigits: 2 })} supera el tope de `
        + `$${tope.toLocaleString('es-AR')} para facturar sin identificar al comprador: ARCA la rechazaría. `
        + 'Elegí el cliente (o cargalo) con su DNI o CUIT y volvé a cobrar.',
      );
    }

    /*
     * Prendido pero sin poder: NO se emite una factura sin CAE haciéndose la
     * distraída. Sale el ticket provisorio y el motivo dice exactamente qué
     * falta (`motivoNoDisponible` recorre las cinco causas). Es además el modo
     * ENSAYO: prender el interruptor sin certificado ejercita el circuito de
     * caída completo, que es como se probó.
     */
    if (!this.arca.disponible()) {
      return {
        ...vacio, tipo: 'ticket', facturarPendiente: true, facturarCausa: 'config' as const,
        facturarMotivo: this.arca.motivo() ?? 'La facturación electrónica no está configurada.',
      };
    }

    const r = await this.arca.emitir({
      tipo: letra,
      receptor: {
        tipoDoc: cliente.tipoDoc,
        numeroDoc: cliente.numeroDoc,
        condicionIva: cliente.condicionIva,
        esConsumidorFinal: !!cliente.esConsumidorFinal,
      },
      renglones: this.renglonesFiscales(venta.items, venta.extras),
      neto: venta.neto,
      iva: venta.iva,
      total: venta.total,
      ptoVta: opciones.ptoVta ?? null,
      fecha: venta.fecha,
      topeSinIdentificar: tope,
      reservado: opciones.reservado ?? null,
      reservar: opciones.reservar,
    });

    if (r.ok) {
      return {
        ...vacio,
        tipo: letra,
        cae: r.cae,
        caeVencimiento: r.caeVencimiento,
        fecha: r.fecha ?? null,
        cbteNro: r.cbteNro,
        puntoVenta: r.puntoVenta,
      };
    }
    return {
      ...vacio,
      tipo: 'ticket',
      facturarPendiente: true,
      facturarMotivo: r.motivo,
      facturarCausa: (r.reintentable === false ? 'rechazo' : 'caido') as 'rechazo' | 'caido',
    };
  }

  /**
   * MEDIOS QUE EXIGEN FACTURA (19/8/2026, pedido del dueño). Si un peso del
   * cobro entra por un medio tildado en la configuración, la venta no puede
   * salir como ticket interno: se factura o se cambia el medio. Corre sobre el
   * TIPO PEDIDO, no el emitido — si el cajero pidió factura y ARCA cayó, el
   * ticket provisorio pendiente de facturar cumple el espíritu de la regla
   * (la intención de facturar quedó registrada y el papel sale después).
   * Mira solo los pagos con importe: una transferencia en $0 no obliga a nada.
   *
   * El POS bloquea "Liquidar" con el motivo a la vista; esto es el candado del
   * lado que manda, para el ticket armado por API o un POS desactualizado.
   */
  validarMediosFacturar(tipo: string, pagos: VentaPagoDto[], config: any) {
    if (tipo !== 'ticket') return;                                   // factura/NC/ND: nada que exigir
    const exigen: string[] = config.mediosFacturar ?? [];
    if (!exigen.length) return;
    /* El QR de Mercado Pago viaja como «qr» con la referencia «MP …», pero en
     * la configuración es su propio medio (`qr_mp`, 5/10/2026): se puede exigir
     * factura para él sin exigirla para el QR del posnet, y al revés. */
    const medioDe = (p: any) => (p.medio === 'qr' && /^MP /.test(String(p.referencia ?? '')) ? 'qr_mp' : p.medio);
    const usado = (pagos ?? []).find((p) => Number(p.importe) > 0 && exigen.includes(medioDe(p)));
    if (usado) {
      const nombre = medioDe(usado) === 'qr_mp' ? 'QR de Mercado Pago' : usado.medio.replace(/_/g, ' ');
      throw new BadRequestException(
        `El medio "${nombre}" exige factura: esta venta no puede salir como ticket. `
        + 'Facturala (F8) o cobrala con otro medio.',
      );
    }
  }

  /** La misma regla, para quien no tiene la configuración a mano (el cobro por QR la mira ANTES de mandar el monto). */
  async exigirFacturaSegunMedios(tipo: string, pagos: VentaPagoDto[]) {
    this.validarMediosFacturar(tipo, pagos, await this.cfg.get('ventas'));
  }

  /**
   * LA REGLA DEL MAYORISTA: con qué medios se paga lo que va a precio
   * mayorista. `null` = sin restricción (sin medios configurados o sin
   * modalidad mayorista). `listas` = las listas de esa modalidad.
   */
  /**
   * LA SUCURSAL QUE NO VENDE MAYORISTA (0150, pedido del dueño): su nombre si
   * ahí no se vende mayorista, o null. Sin modalidad mayorista configurada no
   * hay nada que cuidar.
   */
  private async sinMayoristaEn(sucursalId: number | null | undefined, config: any): Promise<string | null> {
    if (sucursalId == null || !config?.modalidadMontoId) return null;
    const [s] = await this.db.select({ nombre: sucursales.nombre, vende: sucursales.vendeMayorista })
      .from(sucursales).where(eq(sucursales.id, sucursalId)).limit(1);
    return s && !s.vende ? s.nombre : null;
  }

  async reglaMayorista(config?: any): Promise<{ permitidos: string[]; legibles: string; listas: Set<number> } | null> {
    const cfg = config ?? await this.cfg.get('ventas');
    const permitidos: string[] = cfg.mediosPagoMonto ?? [];
    if (!permitidos.length || !cfg.modalidadMontoId) return null;
    const listas = new Set((await this.db.select({ id: listasVenta.id }).from(listasVenta)
      .where(eq(listasVenta.modalidadId, cfg.modalidadMontoId))).map((l) => l.id));
    return { permitidos, legibles: permitidos.map((m) => NOMBRE_MEDIO[m] ?? m).join(' o '), listas };
  }

  /**
   * LA PARTE MAYORISTA DE UN TICKET, con IVA: la suma de sus renglones
   * cotizados con una lista mayorista, con la MISMA cuenta renglón por renglón
   * que `calcularTotales` (neto redondeado + el IVA del neto sin redondear,
   * redondeado). Si se calculara distinto, un ticket todo mayorista podía
   * quedar unos centavos por encima de su propio total y no cerrar nunca. El
   * resto —renglones minoristas, envíos, recargo de la tarjeta— es la parte que
   * se puede pagar con cualquier medio.
   */
  private parteMayorista(items: any[], listas: Set<number>) {
    let monto = 0; let renglones = 0;
    for (const it of items ?? []) {
      if (it.listaId == null || !listas.has(it.listaId)) continue;
      monto += this.totalDelRenglon(it);
      renglones += 1;
    }
    return { monto: money(monto), renglones };
  }

  /** Lo que paga un renglón, con IVA: la misma cuenta que `calcularTotales` (neto redondeado + IVA redondeado). */
  private totalDelRenglon(it: any) {
    const cantidad = Number(it.cantidad) || 0;
    const precio = Number(it.precioUnitario ?? it.precioLista) || 0;
    const bonificado = cantidad * precio * (1 - (Number(it.descuento) || 0) / 100);
    const netoCrudo = bonificado - Math.min(Math.max(0, Number(it.ofertaDescuento) || 0), bonificado);
    const ivaP = it.iva != null ? Number(it.iva) : 21;
    return money(netoCrudo) + money((netoCrudo * ivaP) / 100);
  }

  /**
   * EL PRECIO MAYORISTA SE PAGA CON LOS MEDIOS DEL MAYORISTA (1/10/2026, pedido
   * del dueño: "siempre es en efectivo y transferencia").
   *
   * La regla es de la MODALIDAD: todo renglón cotizado con una lista mayorista
   * —por bulto, marca, monto, cliente, presupuesto o elegida a mano— cuenta.
   * Y se mide por PARTES, en la misma operación (pedido del dueño: "lo que es
   * mayorista cómo se tiene que pagar y lo que suma minorista con sus formas
   * de pago"): lo pagado con los medios del mayorista tiene que cubrir AL MENOS
   * la parte mayorista del ticket; el resto —la parte minorista, envíos,
   * recargo de la tarjeta— se paga con cualquier medio. Un ticket todo
   * mayorista se paga entero con esos medios, como antes.
   *
   * A CUENTA CORRIENTE SÍ (1/10/2026, pedido del dueño): la venta mayorista se
   * puede fiar, y la regla de medios se aplica al COBRARLA — ver
   * `facturasMayoristas` y la cobranza.
   *
   * Es pública porque el cobro con QR de Mercado Pago la corre ANTES de mandar
   * el monto al QR: rechazarla después de que el cliente pagó dejaría la plata
   * cobrada y la venta sin cerrar.
   */
  async validarMediosMayorista(
    items: any[], condicionPago: string, pagos: { medio: string; importe: number | string }[], config?: any,
  ): Promise<boolean> {
    const regla = await this.reglaMayorista(config);
    if (!regla) return false;                                         // sin restricción
    const parte = this.parteMayorista(items, regla.listas);
    if (!parte.renglones) return false;                               // nada que proteger
    // A cuenta corriente no hay pagos: la regla se aplica al COBRAR la factura,
    // que queda marcada (`ventas.mayorista`) con lo que devuelve esta función.
    if (condicionPago !== 'contado') return true;
    const pagado = money((pagos ?? []).filter((p) => Number(p.importe) > 0).reduce((a, p) => a + Number(p.importe), 0));
    const conSusMedios = money((pagos ?? [])
      .filter((p) => Number(p.importe) > 0 && regla.permitidos.includes(p.medio))
      .reduce((a, p) => a + Number(p.importe), 0));
    /* Lo exigido nunca supera lo que se paga: pagar TODO con efectivo siempre
     * cumple, aunque el redondeo de la parte diera un centavo de más. */
    const exigido = Math.min(parte.monto, pagado);
    if (conSusMedios + 0.01 < exigido) {
      const otros = money(pagado - parte.monto);
      throw new BadRequestException(
        `La parte a precio mayorista ($${parte.monto.toFixed(2)}, ${parte.renglones} artículo${parte.renglones === 1 ? '' : 's'}) se paga con ${regla.legibles}, `
        + `y con esos medios hay $${conSusMedios.toFixed(2)}. Con otros medios se puede cobrar hasta $${Math.max(0, otros).toFixed(2)} (la parte minorista). `
        + 'Ajustá los pagos o volvé a precio minorista.',
      );
    }
    return true;
  }

  /**
   * LAS FACTURAS MAYORISTAS (1/10/2026): de estas ventas, cuáles se cobran solo
   * con los medios del mayorista. Una factura así se cobra ENTERA con esos
   * medios (decisión del dueño: un pago no se parte por renglón). Lee la marca
   * congelada al confirmar; vacío si hoy no hay restricción configurada.
   */
  async facturasMayoristas(ventaIds: number[], config?: any): Promise<Set<number>> {
    const ids = [...new Set(ventaIds.filter((x) => x != null))];
    if (!ids.length) return new Set();
    if (!(await this.reglaMayorista(config))) return new Set();
    // La marca CONGELADA al confirmar (0128), no la configuración de hoy.
    const filas = await this.db.select({ id: ventas.id }).from(ventas)
      .where(and(inArray(ventas.id, ids), eq(ventas.mayorista, true)));
    return new Set(filas.map((f) => f.id));
  }

  /**
   * LAS OFERTAS QUE EXIGEN MEDIO DE PAGO. Se validan al confirmar, que es
   * cuando el medio existe.
   *
   *   · LA DE TICKET («10% pagando en efectivo»): el descuento es sobre todo el
   *     ticket, así que TODO se paga con esos medios (como los descuentos con
   *     nombre).
   *   · LA DE ARTÍCULOS («3×2 solo en efectivo», 3/12/2026, pedido del dueño):
   *     lo que está en oferta se paga con esos medios; el resto del ticket, con
   *     cualquiera. Es la regla por partes del precio mayorista, y se mide
   *     junto con ella (`faltaPorMedios`): la misma plata no cubre dos partes.
   *
   * Ninguna va a cuenta corriente: al confirmar no hay pago que mirar.
   */
  private async validarMediosPagoOfertas(items: any[], condicionPago: string, pagos: VentaPagoDto[], config?: any) {
    const usadas = (items ?? []).filter((it: any) => it.ofertaId && (Number(it.ofertaDescuento) || 0) > 0);
    const ids = [...new Set(usadas.map((it: any) => it.ofertaId))] as number[];
    const exigentes = await this.ofertas.conMedios(ids);
    if (!exigentes.length) return;
    for (const o of exigentes) {
      const legibles = mediosLegibles(o.medios);
      if (condicionPago !== 'contado') {
        throw new BadRequestException(
          `La oferta «${o.nombre}» solo vale pagando al contado con ${legibles}: no va a cuenta corriente. `
          + 'Cobrala al contado o sacá la oferta del ticket.',
        );
      }
      if (o.tipo !== 'ticket') continue;
      const otro = pagoFueraDeLista(o.medios, pagos);
      if (otro) {
        throw new BadRequestException(
          `La oferta «${o.nombre}» exige que TODO el ticket se pague con ${legibles}, `
          + `y se está usando ${mediosLegibles([otro.medio])}. Sacá la oferta o cobrá todo con ${legibles}.`,
        );
      }
    }
    const porArticulo = new Map(exigentes.filter((o) => o.tipo !== 'ticket').map((o) => [o.id, o]));
    if (!porArticulo.size) return;
    /* Las partes: cada renglón en oferta con sus medios; si además es mayorista,
     * con los medios que sirven para las dos cosas. Los mayoristas sin oferta
     * también entran: comparten la plata. */
    const regla = await this.reglaMayorista(config);
    const partes: { medios: string[]; monto: number; nombre: string }[] = [];
    for (const it of items ?? []) {
      const o = it.ofertaId && (Number(it.ofertaDescuento) || 0) > 0 ? porArticulo.get(it.ofertaId) : null;
      const may = !!regla && it.listaId != null && regla.listas.has(it.listaId);
      if (!o && !may) continue;
      let medios: string[] = o ? o.medios : regla!.permitidos;
      if (o && may) medios = medios.filter((m) => regla!.permitidos.includes(m));
      const nombre = o ? `la oferta «${o.nombre}»` : 'la parte mayorista';
      if (!medios.length) {
        throw new BadRequestException(
          `${o!.nombre} se paga con ${mediosLegibles(o!.medios)} y el precio mayorista solo con ${regla!.legibles}: no hay un medio que sirva para las dos. `
          + 'Sacá la oferta o volvé a precio minorista.',
        );
      }
      partes.push({ medios, monto: this.totalDelRenglon(it), nombre });
    }
    const falta = faltaPorMedios(partes, pagos);
    if (falta) {
      const quienes = falta.nombres.join(' y ');
      throw new BadRequestException(
        `${quienes.charAt(0).toUpperCase()}${quienes.slice(1)} se paga${falta.nombres.length > 1 ? 'n' : ''} con ${mediosLegibles(falta.medios)}: `
        + `$${falta.exigido.toFixed(2)}, y con ${falta.medios.length > 1 ? 'esos medios' : 'ese medio'} hay $${falta.cargado.toFixed(2)}. `
        + 'Cargá esa parte así, o sacá la oferta si el cliente paga con otro medio.',
      );
    }
  }

  /**
   * ANTES DE MANDAR EL MONTO AL QR DE MERCADO PAGO: los mismos candados de medio
   * que corren al confirmar (ofertas, cupones y descuentos con nombre). Si
   * fallaran después de que el cliente pagó, la plata quedaría cobrada y la
   * venta sin cerrar.
   */
  async validarMediosAntesDelQr(items: any[], pagos: { medio: string; importe: number | string }[], config?: any) {
    await this.validarMediosPagoOfertas(items, 'contado', pagos as any, config);
    await this.validarMediosPagoCupones(items, 'contado', pagos as any);
    await this.validarDescuentosAlCobrar(items, 'contado', pagos as any);
  }

  /**
   * EL MEDIO DE PAGO DEL CUPÓN (0190): un cupón de la tienda puede valer solo
   * pagando en efectivo o por transferencia. El pedido lo dijo al pedir; acá,
   * al cobrar, se exige de verdad: al contado y todo con esos medios.
   */
  private async validarMediosPagoCupones(items: any[], condicionPago: string, pagos: VentaPagoDto[]) {
    const ids = [...new Set(items.map((it: any) => it.cuponId).filter(Boolean))] as number[];
    if (!ids.length) return;
    const exigentes = await this.db.select({ codigo: cupones.codigo, mediosPago: cupones.mediosPago })
      .from(cupones).where(inArray(cupones.id, ids));
    for (const c of exigentes) {
      const permitidos = c.mediosPago.split(',').map((m) => m.trim()).filter(Boolean);
      if (!permitidos.length) continue;
      const legibles = permitidos.join(' o ');
      if (condicionPago !== 'contado') {
        throw new BadRequestException(`El cupón ${c.codigo} del pedido solo vale pagando al contado con ${legibles}.`);
      }
      const invalido = (pagos ?? []).filter((p) => Number(p.importe) > 0).map((p) => p.medio).find((m) => !permitidos.includes(m));
      if (invalido) {
        throw new BadRequestException(
          `El cupón ${c.codigo} del pedido solo vale pagando con ${legibles}, y se está usando «${invalido}». `
          + 'Cobrá con ese medio o sacá el descuento del pedido.',
        );
      }
    }
  }

  /**
   * EL CANDADO DEL MEDIO DE PAGO — decisión del dueño, 14/8/2026.
   *
   * Un descuento puede exigir una forma de pago ("15% pagando en efectivo"). El
   * problema es el ORDEN de las pantallas: el descuento se aplica en el ticket y
   * el medio se elige después, al cobrar. Así que el candado tiene que estar
   * acá, en la confirmación, que es lo último que pasa.
   *
   * Y la regla es ÍNTEGRO, no "que haya algo de ese medio". Sin eso, el POS
   * —que permite pagar con varios medios a la vez— convierte el descuento en
   * algo que se compra: una transferencia de $1 y el resto en efectivo se lleva
   * el 25% sobre toda la venta. Se pide que NINGÚN pago sea de otro medio, que
   * con los importes ya validados contra el total equivale a que el medio
   * exigido lo cubra entero. Varios renglones del mismo medio están bien: son
   * dos billetes, no dos formas de pago.
   *
   * La cuenta corriente no puede cumplirlo: al confirmar no hay ningún pago
   * todavía —la plata entra después, con el recibo— así que no hay nada que
   * verificar. Se rechaza en vez de dejarlo pasar sin control.
   */
  private validarMediosPagoDescuentos(
    items: any[],
    condicionPago: string,
    pagos: VentaPagoDto[],
    /* Iterable y no el Map por lista: el alta lo tiene armado, pero la
     * CONFIRMACIÓN —que es por donde cobra la caja— parte de renglones ya
     * guardados y los lee de la base. Los dos caminos tienen que pasar por
     * este mismo candado. */
    aplicables: Iterable<{ id: number; nombre: string; medios: string[] }>,
  ) {
    // Solo los que de verdad GANARON en algún renglón: uno que quedó tapado por
    // el descuento del cliente no bajó un peso, y no tiene por qué condicionar
    // con qué se paga.
    const aplicados = new Set(items.map((it: any) => it.descuentoId).filter(Boolean) as number[]);
    if (!aplicados.size) return;

    for (const d of aplicables) {
      if (!d.medios.length || !aplicados.has(d.id)) continue;
      // 0208: puede ser una lista («efectivo o transferencia»); repartir entre ellos cumple.
      const con = mediosLegibles(d.medios);
      if (condicionPago !== 'contado') {
        throw new BadRequestException(
          `El descuento "${d.nombre}" solo vale pagando al contado con ${con}. `
          + 'Quitalo o cambiá la condición de pago.',
        );
      }
      const otro = pagoFueraDeLista(d.medios, pagos);
      if (otro) {
        throw new BadRequestException(
          `El descuento "${d.nombre}" exige que TODA la venta se pague con ${con}, `
          + `y se está usando "${mediosLegibles([otro.medio])}". Sacá el descuento o cobrá todo con ${con}.`,
        );
      }
    }
  }

  /**
   * LO QUE SE REVISA DE LOS DESCUENTOS CON NOMBRE AL COBRAR UN BORRADOR.
   *
   * Las seis validaciones de `resolverDescuentos` ya corrieron al guardar. Acá
   * se miran las dos cosas que solo se pueden saber ahora:
   *
   *   · EL MEDIO DE PAGO, que se elige recién en el modal de cobro.
   *   · LA VIGENCIA, porque un ticket puede quedar abierto horas. Sin esto, un
   *     ticket armado a las 23:50 y cobrado a las 00:10 se lleva el descuento de
   *     ayer con el porcentaje ya congelado en el renglón.
   *
   * El mensaje del vencido dice qué hacer, y el POS acompaña: en su desplegable
   * ese descuento ya figura vencido, así que quitarlo es un clic y el
   * autoguardado devuelve los renglones a su precio.
   */
  private async validarDescuentosAlCobrar(items: any[], condicionPago: string, pagos: VentaPagoDto[], ahora = new Date()) {
    const ids = [...new Set(items.map((it: any) => it.descuentoId).filter(Boolean) as number[])];
    if (!ids.length) return;
    const filas = await this.db.select().from(descuentos).where(inArray(descuentos.id, ids));
    for (const d of filas) {
      if (d.vence && d.vence.getTime() < ahora.getTime()) {
        throw new BadRequestException(
          `El descuento "${d.nombre}" venció y este ticket todavía lo tiene aplicado. `
          + 'Quitalo del ticket y volvé a cobrar.',
        );
      }
      /* El ticket armado el martes a las 23:50 y cobrado el miércoles, o al revés. */
      if (!valeElDia(d.dias, ahora)) {
        throw new BadRequestException(
          `El descuento "${d.nombre}" es solo para ${textoDias(d.dias)} y este ticket todavía lo tiene aplicado. `
          + 'Quitalo del ticket y volvé a cobrar.',
        );
      }
    }
    this.validarMediosPagoDescuentos(items, condicionPago, pagos, filas.map((d) => ({ id: d.id, nombre: d.nombre, medios: mediosDeDescuento(d) })));
  }

  /**
   * EL EFECTIVO QUE ENTRÓ POR COBRANZAS A ESTA VENTA (cuenta corriente). De
   * cada recibo imputado a la venta, se cuenta como efectivo lo imputado hasta
   * lo que ese recibo cobró en efectivo — si el recibo fue por transferencia,
   * esa plata no está en ningún cajón.
   */
  private async efectivoDeCobranzas(ventaId: number) {
    const filas = await this.db.select({
      cobranzaId: cobranzaImputaciones.cobranzaId,
      imputado: sql<number>`sum(${cobranzaImputaciones.importe})`,
      efectivo: sql<number>`(select coalesce(sum(cp.importe), 0) from cobranza_pagos cp where cp.cobranza_id = ${cobranzaImputaciones.cobranzaId} and cp.medio = 'efectivo')`,
    }).from(cobranzaImputaciones)
      .innerJoin(cobranzas, eq(cobranzas.id, cobranzaImputaciones.cobranzaId))
      .where(and(eq(cobranzaImputaciones.ventaId, ventaId), eq(cobranzas.estado, 'confirmada')))
      .groupBy(cobranzaImputaciones.cobranzaId);
    return money(filas.reduce((a: number, f: any) => a + Math.min(Number(f.imputado) || 0, Number(f.efectivo) || 0), 0));
  }

  /**
   * EL EFECTIVO QUE TODAVÍA PUEDE SALIR DEL CAJÓN POR UNA VENTA: lo que entró en
   * efectivo (en el mostrador y por cobranzas) menos lo ya devuelto en efectivo
   * —notas con egreso del turno y sobrantes de cambios (0236)—. Del cajón solo
   * sale lo que entró ahí: lo cobrado con tarjeta, transferencia o QR vuelve por
   * el mismo medio. `tx`: la transacción que relee con candado.
   */
  private async efectivoDevolvible(ventaId: number, tx: any = this.db) {
    const [pagado] = await tx.select({ t: sql<number>`coalesce(sum(${ventaPagos.importe}), 0)` }).from(ventaPagos)
      .where(and(eq(ventaPagos.ventaId, ventaId), eq(ventaPagos.medio, 'efectivo')));
    const [devuelto] = await tx.select({
      t: sql<number>`coalesce(sum((case when ${ventas.cajaSesionId} is not null then ${ventas.total} else 0 end) + ${ventas.cambioEfectivo}), 0)`,
    }).from(ventas).where(and(eq(ventas.refVentaId, ventaId), ne(ventas.estado, 'anulada')));
    const entro = money((Number(pagado?.t) || 0) + await this.efectivoDeCobranzas(ventaId));
    return { entro, disponible: money(entro - (Number(devuelto?.t) || 0)) };
  }

  /**
   * LAS OFERTAS, RELEÍDAS AL COBRAR (26/9/2026) — el gemelo de los descuentos
   * de arriba. Entre el último autoguardado y el cobro pueden pasar horas: la
   * promo pudo vencer (el ticket de las 23:50 cobrado a las 00:10), apagarse o
   * borrarse. Lo que vale es lo de AHORA; la caja recalcula sola al tocar el
   * ticket, así que el mensaje dice exactamente eso.
   */
  private async validarOfertasAlCobrar(items: any[], sucursalId: number | null, ahora = new Date()) {
    const usadas = items.filter((it: any) => it.ofertaId && (Number(it.ofertaDescuento) || 0) > 0);
    if (!usadas.length) return;
    const vivas = new Map<number, any>(((await this.ofertas.activas()) as any[]).map((o) => [o.id, o]));
    for (const it of usadas) {
      const o = vivas.get(it.ofertaId);
      if (!o || !ofertaVigenteAhora(o, ahora, sucursalId)) {
        throw new BadRequestException(
          `La oferta "${it.oferta || o?.nombre || 'aplicada'}" ya no está vigente y este ticket todavía la tiene. `
          + 'Tocá cualquier renglón para que la caja recalcule, y volvé a cobrar.',
        );
      }
    }
  }

  private async validarCredito(cliente: any, config: any, condicionPago: string, total: number) {
    if (condicionPago !== 'cuenta_corriente') return;
    if (!config.ctaCteHabilitada) throw new BadRequestException('La venta en cuenta corriente está deshabilitada en la configuración.');
    if (!cliente.ctaCteHabilitada) throw new BadRequestException(`${cliente.nombre} no tiene cuenta corriente habilitada.`);
    if (config.ctaCteBloquearSuperado && cliente.limiteCredito > 0) {
      const { saldo } = await this.cuenta(cliente.id);
      if (saldo + total > cliente.limiteCredito + 1e-9) {
        throw new BadRequestException(
          `Supera el límite de crédito. Saldo $${saldo.toFixed(2)} + $${total.toFixed(2)} > límite $${cliente.limiteCredito.toFixed(2)}.`,
        );
      }
    }
  }

  /**
   * Turno de caja. Se exige solo al CONTADO: es la venta que mueve dinero
   * físico y por lo tanto la que hay que arquear. Una venta en cuenta corriente
   * no toca el cajón (el efectivo entra después, con el recibo), así que no
   * debería frenarse por no haber abierto caja — igual se cuelga del turno
   * abierto si lo hay, para que aparezca en el arqueo.
   */
  private async resolverTurno(cajaSesionId: number | undefined, sucursalId: number, condicionPago: string, config: any, sinInternet = false) {
    /* Lo vendido sin internet entra aunque la caja ya esté pasada de su día de cierre: no se
     * podría cerrar bien sin esa plata, y sin cerrarla no se podría subir. */
    // El id que manda el punto de venta es solo una PISTA: pudo quedar viejo
    // (se cerró la caja en otra pantalla, se resembró la base). Si no sirve, se
    // resuelve por sucursal en vez de hacer fracasar el cobro con un
    // "turno inexistente" que el cajero no puede interpretar.
    if (cajaSesionId) {
      const sugerido = await this.caja.getOpcional(cajaSesionId);
      if (sugerido && sugerido.estado === 'abierta' && sugerido.sucursalId === sucursalId) {
        if (!sinInternet) this.caja.exigirEnPlazo(sugerido);
        return sugerido;
      }
    }
    return this.caja.exigirTurno(sucursalId, condicionPago === 'contado' && !!config.cajaObligatoria, !sinInternet);
  }

  /**
   * Correlativo siguiente para ese tipo y punto de venta.
   *
   * CON TURNO, NO A LA CARRERA (25/9/2026). "El máximo + 1" leído a la vez por
   * dos cobros daba el MISMO número: el segundo reventaba contra
   * `uq_ventas_numero` y la cajera veía "Internal server error". Pasaba de
   * verdad porque el punto de venta de los tickets es uno solo para todas las
   * sucursales: dos locales cobrando en el mismo segundo — 4 de 10 en la
   * prueba. (Dentro de una sucursal ya no chocaban: el candado del turno de
   * caja los ponía en fila.)
   *
   * El candado consultivo es por SERIE (tipo + punto de venta) y dura hasta el
   * fin de la transacción: el segundo cobro espera los milisegundos que tarda
   * el primero en terminar y recién ahí lee el máximo, que ya incluye al
   * primero. Series distintas no se esperan entre sí. Todos los caminos lo
   * piden DESPUÉS de los candados de venta y turno (nunca antes), y quien
   * espera acá no tiene tomada ninguna fila de stock: no pueden abrazarse.
   */
  private async siguienteNumero(tx: any, tipo: string, puntoVenta: string) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ventas_numero:${tipo}:${puntoVenta}`}))`);
    const [r] = await tx
      .select({ max: sql<number>`coalesce(max(${ventas.numero}), 0)` })
      .from(ventas)
      .where(and(eq(ventas.tipo, tipo as any), eq(ventas.puntoVenta, puntoVenta)));
    return (Number(r?.max) || 0) + 1;
  }

  /* ------------------------------ Escritura ------------------------------ */

  /**
   * "SOLO PARA FRACCIONAR": el granel marcado así no se vende suelto — existe
   * únicamente para convertirse en paquetes (la Pimienta de Jamaica llega 1 kg
   * y se fracciona entera). El POS ya no lo ofrece suelto; este es el candado
   * de verdad, porque lo que se acepta no puede depender de lo que se ofrece.
   * Sus presentaciones se venden normal (llevan presentacionId).
   */
  /**
   * LAS REGLAS DEL RENGLÓN DE MOSTRADOR, juntas: solo-para-fraccionar,
   * vendible (no archivado ni de Coffit) y entero lo que va por unidad. Las usa
   * también el RETIRO sin costo (0146), que sale del mismo mostrador.
   */
  async validarRenglonesMostrador(items: Array<{ productoId: number; presentacionId?: number | null; cantidad: number | string }>) {
    await this.validarSoloFraccionar(items);
    await this.validarEstadoVendible(items);
    await this.validarCantidadesEnteras(items);
  }

  private async validarSoloFraccionar(items: Array<{ productoId: number; presentacionId?: number | null }>) {
    const sueltos = [...new Set((items ?? []).filter((it) => !it.presentacionId).map((it) => it.productoId))];
    if (!sueltos.length) return;
    const [prohibido] = await this.db.select({ nombre: productos.nombre }).from(productos)
      .where(and(inArray(productos.id, sueltos), eq(productos.soloFraccionar, true))).limit(1);
    if (prohibido) {
      throw new BadRequestException(
        `${prohibido.nombre} no se vende suelto: es solo para fraccionar. Vendé sus paquetes.`,
      );
    }
  }

  /**
   * LO QUE SE VENDE POR UNIDAD, SE VENDE ENTERO (25/9/2026, decisión del dueño:
   * "un producto por unidad no se puede vender por decimales").
   *
   * Solo el GRANEL SUELTO (sin presentación) va por peso y admite decimales. Un
   * producto entero y el paquete de un fraccionado son unidades: 0,5 de un
   * paquete de sal es media bolsa que no existe, y dejaba el stock con
   * decimales en un producto que se cuenta de a uno. La pantalla ya ofrece el
   * paso de a 1, pero el paso es una sugerencia del navegador, no un candado.
   */
  private async validarCantidadesEnteras(items: Array<{ productoId: number; presentacionId?: number | null; cantidad: number | string }>) {
    const conDecimales = (items ?? []).filter((it) => {
      const c = Number(it.cantidad) || 0;
      return Math.abs(c - Math.round(c)) > 1e-9;
    });
    if (!conDecimales.length) return;
    const ids = [...new Set(conDecimales.map((it) => Number(it.productoId)))];
    const filas = await this.db.select({ id: productos.id, nombre: productos.nombre, tipo: productos.tipo })
      .from(productos).where(inArray(productos.id, ids));
    const prod = new Map(filas.map((p) => [p.id, p]));
    for (const it of conDecimales) {
      const p = prod.get(Number(it.productoId));
      const porPeso = p?.tipo === 'granel' && !it.presentacionId;
      if (!porPeso) {
        throw new BadRequestException(
          `${p?.nombre ?? 'Ese producto'} se vende por unidad: la cantidad tiene que ser entera (llegó ${String(it.cantidad).replace('.', ',')}).`,
        );
      }
    }
  }

  /**
   * ARCHIVADO no se vende. El DISCONTINUADO sí: dejó de comprarse pero lo que
   * queda en góndola se termina de vender — es la razón de que sean dos estados
   * y no un interruptor. El candado va acá y no solo en el catálogo del POS,
   * porque el catálogo se cachea al abrir la caja: un producto archivado en el
   * medio del turno seguiría estando en la pantalla del cajero.
   *
   * El USO EXCLUSIVO DE COFFIT (0089) es el mismo candado con otro motivo:
   * mercadería que la distribuidora guarda para Coffit y no va al mostrador.
   * Sale solo por el envío de Almacén › Coffit, que no pasa por acá.
   */
  private async validarEstadoVendible(items: Array<{ productoId: number }>) {
    const ids = [...new Set((items ?? []).map((it) => it.productoId))];
    if (!ids.length) return;
    const filas = await this.db
      .select({ nombre: productos.nombre, estado: productos.estado })
      .from(productos).where(inArray(productos.id, ids));
    const archivado = filas.find((f) => f.estado === 'archivado');
    if (archivado) {
      throw new BadRequestException(
        `${archivado.nombre} está archivado: ya no se vende. Si volvió a entrar, reactivalo en Compras › Productos.`,
      );
    }
    await exigirNoExclusivoCoffit(this.db, ids, 'vender');
  }

  /**
   * `opciones` es lo que el CONTROLLER resolvió de la sesión, y no puede venir
   * del body: la sucursal donde se vende y si esta persona puede pisar precios.
   */
  async create(dto: CreateVentaDto, opciones: OpcionesVenta = {}) {
    const config = await this.cfg.get('ventas');
    const cliente = dto.clienteId ? await this.cli.get(dto.clienteId) : await this.cli.consumidorFinal();
    if (!cliente.activo) throw new BadRequestException('El cliente está desactivado.');
    /* EL RELEVO (0088): si hay un operador puesto en el POS, la venta nace
     * firmada por él — validado contra la marca `relevoCaja`, no de palabra. */
    const autor = await resolverOperador(this.db, dto.operadorId, dto.usuarioId);

    const esBorrador = dto.estado === 'borrador';
    if (!esBorrador) exigirNoEsRetiro(cliente);
    if (!esBorrador && !dto.items?.length) throw new BadRequestException('Agregá al menos un ítem.');

    // También en el borrador: un ticket que nunca va a poder confirmarse no
    // tiene por qué poder armarse.
    await this.validarRenglonesMostrador(dto.items ?? []);

    // La sucursal se resuelve ANTES del portero: el presupuesto que el ticket
    // dice cerrar se valida contra ella.
    const sucursalId = opciones.sucursalSesion ?? cliente.sucursalId ?? null;
    if (!sucursalId) throw new BadRequestException('Indicá la sucursal de la venta.');

    /* El portero corre TAMBIÉN en el borrador: el precio del renglón se guarda
     * al armarlo, y `confirmar` cobra lo que está guardado sin recalcular. Si
     * solo se validara al confirmar, el precio inventado ya estaría adentro. */
    const congelados = await this.congeladosDePresupuesto(dto.presupuestoId, cliente.id, sucursalId);
    /*
     * La sucursal sale de la resuelta arriba (sesión), y el permiso para los
     * descuentos que piden admin es `precio_manual`: el mismo que ya levanta el
     * tope de descuento. Quien puede tipear 25% a mano no gana nada nuevo
     * eligiéndolo de una lista, y al revés —dejarlo tipear pero no elegir— sería
     * una incoherencia que además empuja a hacerlo por el camino sin rastro.
     */
    const descuentosPorLista = await this.resolverDescuentos(
      dto.descuentos, sucursalId, !!opciones.puedePisarPrecio,
    );
    const items = await this.resolverRenglones(
      dto.items ?? [], cliente, config, !!opciones.puedePisarPrecio, congelados, descuentosPorLista, sucursalId,
      { tope: await this.topeDescuentoManual(autor) },
    );
    const malos = cargosNoPermitidos(dto.extras ?? [], !!opciones.puedeCargoExtra);
    if (malos.length) throw new BadRequestException(mensajeCargoNoPermitido(malos));
    const tot = this.calcularTotales(items, dto.extras ?? []);
    const condicionPago = dto.condicionPago ?? 'contado';
    /*
     * TOTAL POSITIVO. Con el IVA del producto ya no puede dar negativo, pero un
     * ticket de $0 igual no es una venta: es mercadería que sale sin cobrarse.
     * Una devolución se hace con nota de crédito, no con un total en cero.
     */
    if (!esBorrador && !(tot.total > 0)) {
      throw new BadRequestException('El total de la venta tiene que ser mayor a 0.');
    }

    // ARCA visto desde ESTA sucursal (0124): sin factura electrónica propia, el tipo por defecto es ticket.
    const suc = await this.fiscalSucursal(sucursalId);
    const tipo = dto.tipo ?? (tipoVentaPara(cliente, this.configFiscal(config, suc)) as (typeof TIPOS)[number]);
    const puntoVenta = String(config.puntoVenta || '0001');
    /*
     * LA FECHA es AHORA, salvo para un jefe. Un cajero podía emitir un ticket
     * fechado dos meses atrás y colgarlo del turno abierto de hoy: quedaba fuera
     * de cualquier corte por fecha y adentro del arqueo de hoy. Y una fecha
     * inválida (`"chau"`) llegaba como `Invalid Date` al insert y salía un 500.
     */
    const fecha = fechaDeDocumento(dto.fecha, !!opciones.esJefe);

    /* -- Borrador: queda abierto, sin número, sin stock, sin caja -- */
    if (esBorrador) {
      const [v] = await this.db.insert(ventas).values({
        claveLocal: opciones.sinInternet?.claveLocal ?? null,
        tipo, puntoVenta, numero: null, fecha, clienteId: cliente.id, sucursalId,
        usuarioId: autor, cajaSesionId: null,
        estado: 'borrador', condicionPago, vencimientoPago: null,
        presupuestoId: dto.presupuestoId ?? null,
        listaPrecio: dto.listaPrecio ?? '',
        subtotalNeto: tot.subtotalNeto, descuentoTotal: tot.descuentoTotal,
        ivaTotal: tot.ivaTotal, total: tot.total,
        observaciones: dto.observaciones ?? '',
      }).returning();

      if (tot.items.length) await this.db.insert(ventaItems).values(tot.items.map((it) => ({ ...it, ventaId: v.id })));
      if (tot.extras.length) await this.db.insert(ventaExtras).values(tot.extras.map((e) => ({ ...e, ventaId: v.id })));
      return this.get(v.id);
    }

    /* -- Confirmada de una: el camino de la API y del seed -- */
    /* Las cuotas CON RECARGO se cobran solo por la caja (26/9/2026): este
     * camino no suma el recargo, así que la financiación se perdía entera. */
    if ((dto.pagos ?? []).some((p) => p.cuotas && porcentajeRecargo(config, p.cuotas) > 0)) {
      throw new BadRequestException(
        'Una venta en cuotas con recargo se cobra desde la caja (armá el ticket y cobralo): así se suma la financiación.',
      );
    }
    /* El cambio (0236) también: la nota se toma con candado y el sobrante se
     * devuelve al cobrar, y eso vive en `confirmar`. */
    if ((dto.pagos ?? []).some((p) => p.medio === 'nota_credito')) {
      throw new BadRequestException('Un cambio con nota de crédito se cobra desde la caja: armá el ticket y cobralo.');
    }
    const pagos = this.validarPagos(condicionPago, dto.pagos ?? [], tot.total);
    // Sobre el tipo PEDIDO: si se pidió factura y ARCA cae, el ticket
    // provisorio pendiente cumple la regla (la intención quedó registrada).
    this.validarMediosFacturar(tipo, pagos, config);
    const esMayorista = await this.validarMediosMayorista(tot.items, condicionPago, pagos, config);
    await this.validarMediosPagoOfertas(tot.items, condicionPago, pagos, config);
    await this.validarMediosPagoCupones(tot.items, condicionPago, pagos);
    this.validarMediosPagoDescuentos(tot.items, condicionPago, pagos, descuentosPorLista.values());
    await this.validarCredito(cliente, config, condicionPago, tot.total);
    const turno = await this.resolverTurno(dto.cajaSesionId, sucursalId, condicionPago, config);

    /* ARCA, ANTES de la transacción (0073): si se pidió factura y el servicio
     * no contesta, la venta sale como ticket provisorio pendiente — no se cae.
     *
     * Este camino (venta confirmada de una) es el de la API y el seed, NO el
     * de la caja: acá no hay fila previa donde reservar el número, así que la
     * red contra la respuesta perdida es la consulta inmediata que hace
     * `ArcaService`. El camino del mostrador —`confirmar()`— sí reserva. */
    const fiscal = await this.resolverFiscal(String(tipo).startsWith('factura'), cliente, this.configFiscal(config, suc), {
      total: tot.total, neto: tot.subtotalNeto, iva: tot.ivaTotal,
      items: tot.items, extras: tot.extras, fecha,
    }, { ptoVta: suc.ptoVta });
    const tipoFinal = (fiscal.tipo ?? tipo) as (typeof TIPOS)[number];
    const puntoVentaFinal = fiscal.puntoVenta ?? puntoVenta;

    const vencimientoPago = condicionPago === 'cuenta_corriente' && cliente.diasPlazo > 0
      ? new Date(fecha.getTime() + cliente.diasPlazo * 86400000)
      : null;

    const id = await this.db.transaction(async (tx) => {
      // Con CAE el número lo dio ARCA; sin CAE sigue el correlativo local.
      const numero = fiscal.cbteNro ?? await this.siguienteNumero(tx, tipoFinal, puntoVentaFinal);
      const [v] = await tx.insert(ventas).values({
        tipo: tipoFinal, puntoVenta: puntoVentaFinal, numero, fecha, clienteId: cliente.id, sucursalId,
        usuarioId: autor, cajaSesionId: turno?.id ?? null,
        estado: 'confirmada', condicionPago, vencimientoPago, mayorista: esMayorista,
        presupuestoId: dto.presupuestoId ?? null,
        listaPrecio: dto.listaPrecio ?? '',
        subtotalNeto: tot.subtotalNeto, descuentoTotal: tot.descuentoTotal,
        ivaTotal: tot.ivaTotal, total: tot.total,
        cae: fiscal.cae, caeVencimiento: fiscal.caeVencimiento,
        facturarPendiente: fiscal.facturarPendiente, facturarMotivo: fiscal.facturarMotivo,
        facturarPorCaida: fiscal.facturarCausa !== 'rechazo' && fiscal.facturarCausa !== 'config',
        observaciones: dto.observaciones ?? '',
      }).returning();

      await tx.insert(ventaItems).values(tot.items.map((it) => ({ ...it, ventaId: v.id })));
      if (tot.extras.length) await tx.insert(ventaExtras).values(tot.extras.map((e) => ({ ...e, ventaId: v.id })));
      await this.insertarPagos(tx, v.id, pagos, {
        sucursalId, usuarioId: autor ?? dto.usuarioId,
        documento: `Venta ${puntoVentaFinal}-${String(numero).padStart(8, '0')}`, clienteNombre: cliente.nombre,
        totalOperacion: tot.total, turnoId: turno?.id ?? null,
      });

      if (dto.presupuestoId) {
        await this.cerrarPresupuesto(tx, Number(dto.presupuestoId), v.id, sucursalId, cliente.id, autor ?? dto.usuarioId);
      }

      await this.inv.egresarStockItems(tx, {
        sucursalId,
        usuarioId: autor ?? dto.usuarioId,
        permitirNegativo: !!config.permitirStockNegativo,
        /* 0096: con quién atar la incidencia si algún renglón se va a negativo.
         * Sin esto la venta pasa igual, pero sin rastro — que es el punto. */
        ventaId: v.id,
        descripcion: `Venta ${puntoVenta}-${String(numero).padStart(8, '0')} · ${cliente.nombre}`,
        items: tot.items,
      });
      return v.id;
    });

    return this.get(id);
  }

  /**
   * Venta que CIERRA un presupuesto (dentro de la transacción de la venta):
   * reclama el estado — dos cierres simultáneos → uno gana — y LIBERA la
   * reserva ANTES del egreso, así la mercadería apartada vuelve a disponible
   * y sale por la venta, aunque el cajero haya agregado o sacado renglones
   * respecto de lo cotizado.
   */
  private async cerrarPresupuesto(
    tx: any, presupuestoId: number, ventaId: number, sucursalId: number,
    clienteId: number, usuarioId?: number | null,
  ) {
    const [pre] = await tx.select().from(presupuestos).where(eq(presupuestos.id, presupuestoId)).limit(1);
    if (!pre) throw new BadRequestException('El presupuesto ya no existe.');
    if (pre.estado !== 'confirmado') throw new BadRequestException('Solo se cierra un presupuesto confirmado — actualizá la pantalla.');
    /*
     * EL PRESUPUESTO TIENE QUE SER DE ESTE CLIENTE Y DE ESTA SUCURSAL.
     *
     * No se verificaba ninguna de las dos, y `presupuestoId` viaja en el body:
     * un ticket de $1 a Consumidor Final con `presupuestoId: 57` cerraba el
     * pedido de $480.000 de otro — desaparecía de la bandeja de armado, quedaba
     * apuntando a esa venta de un peso, y los 300 kg reservados volvían a
     * disponible para que los comprara cualquiera.
     *
     * La de sucursal era peor todavía, porque fallaba en SILENCIO: la reserva se
     * liberaba con la sucursal de la VENTA, así que un pedido reservado en
     * Fontana y cerrado desde otra caja liberaba stock donde no había nada
     * comprometido —`move()` devuelve `false` y nadie mira el retorno— y la
     * mercadería de Fontana quedaba apartada para siempre, sin ningún documento
     * abierto que explicara por qué.
     */
    if (pre.clienteId !== clienteId) {
      throw new BadRequestException('Ese presupuesto es de otro cliente.');
    }
    if (pre.sucursalId !== sucursalId) {
      throw new BadRequestException(
        'Ese presupuesto se cotizó en otra sucursal: tiene la mercadería reservada allá. '
        + 'Cerralo desde esa caja.',
      );
    }
    const gano = await tx.update(presupuestos)
      .set({ estado: 'cerrado', ventaId })
      .where(and(eq(presupuestos.id, pre.id), eq(presupuestos.estado, 'confirmado')))
      .returning({ id: presupuestos.id });
    if (!gano.length) throw new BadRequestException('El presupuesto cambió de estado — actualizá la pantalla.');
    if (pre.reservado) {
      const preItems = await tx.select().from(presupuestoItems)
        .where(eq(presupuestoItems.presupuestoId, pre.id));
      /* Los paquetes por armar se fraccionan al cargar lo armado (0206): sin eso la
       * venta saldría con paquetes que el sistema no tiene. */
      if (preItems.some((it: any) => it.porArmar > 0 && it.cantidadArmada == null)) {
        throw new BadRequestException(`${pre.codigo} tiene paquetes por fraccionar: cargá lo armado antes de cerrarlo.`);
      }
      // Con la sucursal DEL PRESUPUESTO: es donde está lo comprometido.
      await this.inv.reservarItems(tx, {
        sucursalId: pre.sucursalId, usuarioId: usuarioId ?? null, liberar: true,
        descripcion: `${pre.codigo}: cerrado en venta`,
        items: preItems,
      });
    }
  }

  /** Solo un borrador se edita: una venta emitida se anula o se corrige por NC. */
  private async exigirBorrador(id: number) {
    const v = await this.get(id);
    if (v.estado !== 'borrador') {
      throw new BadRequestException('La venta ya está emitida: no se puede modificar.');
    }
    return v;
  }

  /**
   * EL BORRADOR TAL COMO ESTÁ GUARDADO, sin armar la ficha completa.
   *
   * `actualizar` corre en cada autoguardado del ticket (una vez por tecla,
   * con retardo) y arrancaba con `exigirBorrador`, que arma la ficha entera —
   * nombres de productos, cliente fiscal, sucursal, cajero, las notas de
   * crédito que tuviera y cuánto queda por acreditar: doce consultas— para
   * usar de todo eso cinco campos de la fila y los descuentos que ya traían
   * los renglones. Acá se lee solo eso, con la misma regla (borrador o nada).
   * La ficha completa se arma UNA vez, al devolver.
   */
  private async borradorGuardado(id: number) {
    const [v] = await this.db.select().from(ventas).where(eq(ventas.id, id)).limit(1);
    if (!v) throw new NotFoundException('Venta inexistente.');
    if (v.estado !== 'borrador') {
      throw new BadRequestException('La venta ya está emitida: no se puede modificar.');
    }
    /* Lo que el ticket guardado ya trae por renglón: el descuento con nombre y el
     * puesto a mano (0147), que se respetan al seguir editándolo. */
    const items = await this.db.select({
      descuentoId: ventaItems.descuentoId, productoId: ventaItems.productoId, presentacionId: ventaItems.presentacionId,
      descuento: ventaItems.descuento, descuentoBase: ventaItems.descuentoBase,
    }).from(ventaItems).where(eq(ventaItems.ventaId, id));
    /* Los cargos que ya tiene: el permiso `cargo_extra` se pide para AGREGAR uno libre, no para seguir con el ticket. */
    const extras = await this.db.select({ concepto: ventaExtras.concepto, importe: ventaExtras.importe, iva: ventaExtras.iva })
      .from(ventaExtras).where(eq(ventaExtras.ventaId, id));
    return { ...v, items, extras };
  }

  /**
   * LA FILA DE LA VENTA, TOMADA CON CANDADO DENTRO DE UNA TRANSACCIÓN.
   *
   * Los tres caminos que emiten un comprobante —`confirmar`, `facturarAhora` y
   * `notaCredito`— leían el estado que los habilita FUERA de la transacción y
   * escribían adentro. Entre esas dos cosas pasan segundos: la llamada a ARCA
   * puede tardar 15, y el POS puede recibir dos pedidos (dos pestañas, la
   * cajera que reintenta porque se le cortó internet, las dos cajas del local).
   * Los dos leían el mismo estado, los dos pasaban la validación y los dos
   * escribían: stock descontado dos veces, una venta pisando a la otra, o una
   * nota de crédito por el 200% de la factura.
   *
   * `for('update')` hace que el segundo ESPERE acá hasta que el primero
   * termine, y recién entonces lea. Por eso lo que importa no es tomar el
   * candado sino **volver a validar después de tomarlo**: el estado que se leyó
   * antes de la transacción ya no vale, y esa relectura es la que rechaza al
   * segundo. Tomar el candado y confiar en la lectura vieja no arregla nada.
   *
   * Es el mismo patrón que ya usaba el turno de caja (`cerrar` y `movimiento`
   * en `caja.module.ts`), traído al módulo donde se emiten los comprobantes.
   */
  private async bloquearVenta(tx: any, id: number) {
    const [v] = await tx.select().from(ventas)
      .where(eq(ventas.id, id)).limit(1).for('update');
    if (!v) throw new NotFoundException('Esa venta no existe.');
    return v;
  }

  /**
   * Reemplaza el contenido del borrador. El punto de venta lo llama con el
   * ticket completo (no con un delta): así el estado del servidor siempre es
   * exactamente lo que el cajero ve en pantalla.
   */
  async actualizar(id: number, dto: CreateVentaDto, opciones: OpcionesVenta = {}) {
    const actual = await this.borradorGuardado(id);
    if (opciones.soloSuSucursal && actual.sucursalId !== opciones.soloSuSucursal) {
      throw new ForbiddenException('Ese ticket es de otra sucursal.');
    }
    await this.sinCobroQrVivo(id, opciones);
    // El relevo (0088): quien está en la registradora firma el borrador que toca.
    const autor = await resolverOperador(this.db, dto.operadorId, dto.usuarioId);
    const config = await this.cfg.get('ventas');
    const cliente = dto.clienteId ? await this.cli.get(dto.clienteId) : await this.cli.get(actual.clienteId);
    await this.validarCantidadesEnteras(dto.items ?? []);
    /* Mismo portero que en el alta: el borrador se edita en cada tecla del POS y
     * es de donde `confirmar` toma los precios sin volver a calcularlos. El
     * presupuesto sale del BORRADOR GUARDADO y no del DTO: el cajero sigue
     * editando el ticket, y el documento que lo respalda no se cambia tecleando. */
    const congelados = await this.congeladosDePresupuesto(actual.presupuestoId ?? undefined, cliente.id, actual.sucursalId);
    /* La sucursal es la de la VENTA que se edita, no la de la sesión: un jefe
     * corrigiendo desde Centro un ticket de Fontana no puede colarle un
     * descuento de Centro. */
    const descuentosPorLista = await this.resolverDescuentos(
      dto.descuentos, actual.sucursalId, !!opciones.puedePisarPrecio,
      /* Los que el ticket YA traía: el permiso se pide para aplicar, no para
       * seguir trabajando sobre un ticket que un admin autorizó recién. */
      new Set((actual.items ?? []).map((it: any) => it.descuentoId).filter(Boolean) as number[]),
      opciones.sinInternet,
    );
    const items = await this.resolverRenglones(
      dto.items ?? [], cliente, config, !!opciones.puedePisarPrecio, congelados, descuentosPorLista, actual.sucursalId,
      {
        tope: await this.topeDescuentoManual(autor),
        yaAutorizados: new Map((actual.items ?? []).map((it: any) => [`${it.productoId}|${it.presentacionId ?? ''}`, Number(it.descuentoBase ?? it.descuento) || 0])),
      },
      opciones.sinInternet,
    );
    /* El permiso es para AGREGAR un cargo libre: los que el ticket ya tenía guardados siguen. */
    const malos = cargosNoPermitidos(dto.extras ?? [], !!opciones.puedeCargoExtra, actual.extras ?? []);
    if (malos.length) throw new BadRequestException(mensajeCargoNoPermitido(malos));
    const tot = this.calcularTotales(items, dto.extras ?? []);

    await this.db.transaction(async (tx) => {
      await tx.update(ventas).set({
        clienteId: cliente.id,
        usuarioId: autor ?? actual.usuarioId,
        condicionPago: dto.condicionPago ?? actual.condicionPago,
        listaPrecio: dto.listaPrecio ?? '',
        observaciones: dto.observaciones ?? actual.observaciones,
        subtotalNeto: tot.subtotalNeto, descuentoTotal: tot.descuentoTotal,
        ivaTotal: tot.ivaTotal, total: tot.total,
      }).where(eq(ventas.id, id));

      await tx.delete(ventaItems).where(eq(ventaItems.ventaId, id));
      await tx.delete(ventaExtras).where(eq(ventaExtras.ventaId, id));
      if (tot.items.length) await tx.insert(ventaItems).values(tot.items.map((it) => ({ ...it, ventaId: id })));
      if (tot.extras.length) await tx.insert(ventaExtras).values(tot.extras.map((e) => ({ ...e, ventaId: id })));
    });

    return this.get(id);
  }

  /**
   * Cierra el borrador: recién acá se asigna número, se descuenta stock y se
   * registran los pagos. Los ítems son los que ya están guardados, para que lo
   * que se confirma sea exactamente lo último que se guardó.
   */
  async confirmar(id: number, dto: ConfirmarVentaDto, opciones: OpcionesVenta = {}) {
    return this.unaEmisionPorVenta(id, () => this.confirmarSinCandado(id, dto, opciones));
  }

  /**
   * UNA EMISIÓN POR VENTA A LA VEZ (26/9/2026).
   *
   * El CAE se le pide a ARCA ANTES de la transacción (no se puede tener la
   * caja trabada 15 segundos esperando un web service), y el candado de la
   * fila recién se toma después. En ese hueco, un segundo pedido por la MISMA
   * venta —la cajera que reintenta porque la pantalla no contestó, o "Facturar
   * todas" apretado dos veces— pedía OTRO CAE: dos facturas en ARCA para una
   * venta, y la segunda sin nada que la represente acá.
   *
   * Con esto el segundo pedido ESPERA a que termine el primero y recién ahí lee
   * la venta: la encuentra cobrada (o facturada) y contesta eso, sin llamar a
   * ARCA. Vive en memoria porque la API corre en un solo proceso; el candado
   * de la base sigue abajo para todo lo demás.
   */
  private emisiones = new Map<number | string, Promise<unknown>>();
  private async unaEmisionPorVenta<T>(id: number | string, fn: () => Promise<T>): Promise<T> {
    while (this.emisiones.has(id)) {
      try { await this.emisiones.get(id); } catch { /* el error es del otro pedido */ }
    }
    const p = fn();
    this.emisiones.set(id, p);
    try {
      return await p;
    } finally {
      if (this.emisiones.get(id) === p) this.emisiones.delete(id);
    }
  }

  private async confirmarSinCandado(id: number, dto: ConfirmarVentaDto, opciones: OpcionesVenta = {}) {
    /*
     * No usa `exigirBorrador` porque su mensaje —"La venta ya está emitida: no
     * se puede modificar"— es el correcto para editar un ticket y el PEOR
     * posible acá. El caso real: se cortó la conexión, el POS esperó, no supo
     * si la venta salió y le dijo a la cajera que la cobre de nuevo; la venta
     * había salido igual unos segundos después. Ella aprieta F10 otra vez y lo
     * que necesita leer no es "no se puede modificar" sino QUÉ HACER.
     */
    const borrador = await this.get(id);
    if (borrador.estado !== 'borrador') {
      throw new BadRequestException(
        'Este ticket ya se cobró y la venta existe. Si la pantalla quedó abierta porque se cortó la conexión, '
        + 'buscala en Ventas y no la vuelvas a cobrar: cobrarla de nuevo la duplicaría.',
      );
    }
    if (opciones.soloSuSucursal && borrador.sucursalId !== opciones.soloSuSucursal) {
      throw new ForbiddenException('Ese ticket es de otra sucursal.');
    }
    await this.sinCobroQrVivo(id, opciones);
    if (!borrador.items.length) throw new BadRequestException('El ticket está vacío.');
    // El borrador pudo nacer antes de que el producto se marcara "solo para
    // fraccionar" o se archivara: se re-valida acá, que es donde el stock sale.
    const subida = opciones.sinInternet;
    if (!subida?.comoSeCobro) await this.validarRenglonesMostrador(borrador.items);

    const config = await this.cfg.get('ventas');
    let cliente: any = await this.cli.get(borrador.clienteId);
    exigirNoEsRetiro(cliente);
    const condicionPago = dto.condicionPago ?? borrador.condicionPago;
    const sucursalId = borrador.sucursalId!;
    // ARCA visto desde ESTA sucursal (0124).
    const suc = await this.fiscalSucursal(sucursalId);

    /*
     * FACTURA A UN CUIT (0125): el ticket está a Consumidor Final y se factura
     * a un CUIT. `cliente` pasa a ser el comprador para la factura (con los
     * datos de ARCA); si ese CUIT ya es cliente, la venta queda a su nombre
     * —sin recalcular precios: se cobra lo que marca el ticket—.
     */
    let receptor: ReceptorVenta | null = null;
    let clienteIdFinal = borrador.clienteId;
    if (dto.facturaCuit) {
      const r = await this.resolverFacturaCuit(dto, cliente, config, condicionPago, suc);
      receptor = r.receptor;
      if (r.clienteExistente) { cliente = r.clienteExistente; clienteIdFinal = r.clienteExistente.id; }
      cliente = this.compradorDe(cliente, receptor);
    }
    /* EL RELEVO (0088): quien está en la caja firma el cobro y el movimiento
     * de stock. La venta sigue siendo de quien la armó (0060). */
    const cobrador = await resolverOperador(this.db, dto.operadorId, dto.usuarioId);

    /*
     * SE COBRA EL TOTAL EXACTO (se sacó el redondeo del cobro el 8/9, por
     * pedido del dueño).
     *
     * Entre el 27/8 y esa fecha, el POS podía llevar el total al próximo número
     * redondo ("$39.893 se cobra $39.900") y acá se materializaba como un extra
     * llamado "Redondeo" con IVA 0. El ticket lo listaba como un renglón más,
     * que es lo que molestaba: el papel decía "Redondeo" y el cliente no tenía
     * cómo saber qué era.
     *
     * Lo único que queda es la LIMPIEZA, y queda por un caso concreto: un cobro
     * de aquella época que falló a mitad de camino (turno cerrado, conexión
     * cortada) pudo dejar el extra pegado a un borrador que todavía está sin
     * emitir. Si ese borrador se confirma hoy, cobraría de más por un cargo que
     * ya nadie puede explicar. Se borra antes de seguir.
     *
     * Las ventas YA EMITIDAS no se tocan: su extra es parte del comprobante que
     * el cliente se llevó, y sacarlo dejaría un total que no cierra con su
     * propio detalle. Por eso el ticket sigue sabiendo imprimir extras.
     */
    const redondeosViejos = (borrador.extras ?? []).filter(
      (e: any) => e.concepto === 'Redondeo' && !(Number(e.iva) > 0),
    );
    if (redondeosViejos.length) {
      const quitar = money(redondeosViejos.reduce((a: number, e: any) => a + (Number(e.importe) || 0), 0));
      await this.db.transaction(async (tx) => {
        await tx.delete(ventaExtras)
          .where(inArray(ventaExtras.id, redondeosViejos.map((e: any) => e.id)));
        await tx.update(ventas).set({
          subtotalNeto: money(borrador.subtotalNeto - quitar),
          total: money(borrador.total - quitar),
        }).where(eq(ventas.id, id));
      });
      // La copia en memoria sigue el mismo camino: pagos, crédito y ARCA se
      // validan contra el total ya sin el redondeo.
      borrador.extras = borrador.extras.filter((e: any) => !redondeosViejos.includes(e)) as any;
      borrador.subtotalNeto = money(borrador.subtotalNeto - quitar);
      borrador.total = money(borrador.total - quitar);
    }

    /*
     * EL RECARGO POR CUOTAS: SE CALCULA ACÁ, SE GUARDA RECIÉN AL COBRAR (25/9/2026).
     *
     * El plan de cuotas se elige al cobrar, y el recargo SUBE EL TOTAL: va como
     * cargo propio (`venta_extras`) para que el cliente vea cuánto le costó
     * financiar y los reportes lo separen del margen de la mercadería.
     *
     * Hasta esta fecha se guardaba en su propia transacción ANTES de validar el
     * cobro. Si algo fallaba después —caja cerrada, número de ticket ocupado, un
     * dato del pago—, el recargo quedaba pegado al borrador: el reintento lo
     * volvía a sumar sobre el total ya recargado (un 44% en vez del 20%) y el
     * cliente que cambiaba a efectivo pagaba la financiación igual. Ahora:
     *
     *   1. Un recargo que haya quedado de un intento anterior NO cuenta: la base
     *      es la mercadería, recalculada como la guarda el borrador.
     *   2. El recargo de ESTE cobro se suma en memoria: pagos, crédito y ARCA se
     *      validan contra el total que el cliente de verdad va a pagar.
     *   3. Se escribe en la MISMA transacción que confirma la venta: si el cobro
     *      falla, no queda nada — ni el nuevo ni el viejo.
     */
    const recargosViejos = (borrador.extras ?? []).filter((e: any) => esRecargoCuotas(e.concepto));
    if (recargosViejos.length) {
      const limpio = this.calcularTotales(
        borrador.items as any,
        (borrador.extras ?? []).filter((e: any) => !esRecargoCuotas(e.concepto)) as any,
      );
      borrador.extras = borrador.extras.filter((e: any) => !esRecargoCuotas(e.concepto)) as any;
      borrador.subtotalNeto = limpio.subtotalNeto;
      borrador.descuentoTotal = limpio.descuentoTotal;
      borrador.ivaTotal = limpio.ivaTotal;
      borrador.total = limpio.total;
    }
    const fin = this.aplicarRecargoCuotas(dto.pagos ?? [], borrador.total, config);
    const recargosNuevos: { concepto: string; importe: number; iva: number }[] = [];
    if (fin.recargo > 0) {
      /*
       * EL RECARGO TRIBUTA CON EL IVA DE LO QUE FINANCIA (26/9/2026).
       *
       * La financiación de una venta gravada tributa igual que la venta, y
       * estaba fija al 21%: en un ticket de semillas al 10,5% la factura A
       * declaraba mal el IVA del recargo. Ahora se reparte en proporción a lo
       * que cada alícuota pesa en el ticket (a precio final) y sale un cargo
       * por alícuota. El total no cambia ni un centavo —el último tramo se
       * lleva el redondeo—: es el mismo número que vio el cliente.
       */
      const porIva = new Map<number, number>();
      const sumar = (neto: number, iva: number) => porIva.set(iva, (porIva.get(iva) ?? 0) + neto * (1 + iva / 100));
      for (const it of borrador.items as any[]) sumar(Number(it.subtotal) || 0, Number(it.iva) || 0);
      for (const e of (borrador.extras ?? []) as any[]) sumar(Number(e.importe) || 0, Number(e.iva ?? 21) || 0);
      const tramos = [...porIva].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
      const pesoTotal = tramos.reduce((a, [, v]) => a + v, 0);
      const concepto = `Recargo ${fin.cuotas} cuota${fin.cuotas === 1 ? '' : 's'} (${fin.porcentaje}%)`;
      let resto = fin.recargo;
      tramos.forEach(([iva, peso], i) => {
        const parte = i === tramos.length - 1 ? money(resto) : money(fin.recargo * (peso / pesoTotal));
        resto = money(resto - parte);
        if (!(parte > 0)) return;
        const neto = money(parte / (1 + iva / 100));
        recargosNuevos.push({ concepto: tramos.length > 1 ? `${concepto} · IVA ${String(iva).replace('.', ',')}%` : concepto, importe: neto, iva });
        borrador.subtotalNeto = money(borrador.subtotalNeto + neto);
        borrador.ivaTotal = money(borrador.ivaTotal + money(parte - neto));
      });
      if (!tramos.length) {
        const neto = money(fin.recargo / 1.21);
        recargosNuevos.push({ concepto, importe: neto, iva: 21 });
        borrador.subtotalNeto = money(borrador.subtotalNeto + neto);
        borrador.ivaTotal = money(borrador.ivaTotal + money(fin.recargo - neto));
      }
      borrador.extras = [...(borrador.extras ?? []), ...recargosNuevos] as any;
      borrador.total = money(borrador.total + fin.recargo);
    }

    const pagos = this.validarPagos(condicionPago, fin.pagos, borrador.total);
    const pagoCambio = pagos.find((p) => p.medio === 'nota_credito');
    /* El interruptor (0150) pudo apagarse con el ticket abierto: confirmar no
     * vuelve a resolver los renglones, así que se mira acá. */
    const sinMayorista = await this.sinMayoristaEn(borrador.sucursalId, config);
    if (sinMayorista && !subida?.comoSeCobro) {
      const mayoristas = new Set((await this.db.select({ id: listasVenta.id }).from(listasVenta)
        .where(eq(listasVenta.modalidadId, config.modalidadMontoId))).map((l) => l.id));
      if ((borrador.items as any[]).some((it) => it.listaId != null && it.listaId !== config.listaBaseId && mayoristas.has(it.listaId))) {
        throw new BadRequestException(
          `${sinMayorista} no vende mayorista y este ticket tiene renglones a precio mayorista: pasalos a minorista y cobrá de nuevo.`,
        );
      }
    }
    const esMayorista = await this.validarMediosMayorista(borrador.items, condicionPago, pagos, config);
    await this.validarMediosPagoOfertas(borrador.items, condicionPago, pagos, config);
    await this.validarMediosPagoCupones(borrador.items, condicionPago, pagos);
    /*
     * LOS DESCUENTOS CON NOMBRE, RELEÍDOS DE LA BASE.
     *
     * Este es EL camino de la caja: el POS guarda el borrador y después cobra
     * por acá. El candado del medio de pago tiene que correr en los dos lados —
     * si viviera solo en el alta, la regla que pidió el dueño ("si exige un
     * medio, se bloquea ese medio y se avisa") no se aplicaría nunca donde de
     * verdad se cobra.
     *
     * Y se releen en vez de creerle al renglón porque entre el último
     * autoguardado y el cobro pueden pasar horas: el descuento pudo vencer, o el
     * dueño pudo agregarle una forma de pago. Lo que vale es lo de ahora.
     */
    if (!subida?.comoSeCobro) {
      await this.validarDescuentosAlCobrar(borrador.items, condicionPago, pagos, subida?.momento);
      await this.validarOfertasAlCobrar(borrador.items, sucursalId, subida?.momento);
    }
    await this.validarCredito(cliente, config, condicionPago, borrador.total);
    const turno = await this.resolverTurno(dto.cajaSesionId, sucursalId, condicionPago, config, !!subida);

    const fecha = subida?.momento ?? new Date();
    const vencimientoPago = condicionPago === 'cuenta_corriente' && cliente.diasPlazo > 0
      ? new Date(fecha.getTime() + cliente.diasPlazo * 86400000)
      : null;

    // Liquidar o facturar. Cada tipo lleva su propio correlativo (el índice
    // único es por tipo + punto de venta), que es como debe ser fiscalmente.
    const pedido = dto.tipo === 'factura'
      ? (letraFacturaPara(cliente, config) as any)
      : dto.tipo === 'ticket' ? 'ticket' : borrador.tipo;
    // Sobre el tipo PEDIDO: un medio marcado "exige factura" no puede salir en
    // ticket a propósito — pero si se pidió factura y ARCA cae, el provisorio
    // pendiente cumple la regla. Este es EL camino de la caja.
    this.validarMediosFacturar(pedido, pagos, config);

    /* ARCA, ANTES de la transacción (0073): pedir el CAE con la caja esperando
     * es inevitable; hacerlo con la transacción de stock abierta, no. Si el
     * servicio no contesta, la venta sale igual como ticket provisorio.
     *
     * ESTE ES EL CAMINO DEL MOSTRADOR, y el único donde hay una fila previa
     * (el borrador): por eso acá SÍ se reserva el número antes de pedir el
     * CAE. Si el proceso muere con el pedido en vuelo, el rastro queda y el
     * reintento consulta ese número en vez de emitir una segunda factura. */
    /* Si un cobro anterior de este ticket llegó a reservar un número y se cayó
     * DESPUÉS de pedir el CAE (turno cerrado, stock, la red), ese comprobante
     * puede existir en ARCA: se consulta y se adopta en vez de emitir otro. */
    const [reserva] = await this.db.select({ nro: ventas.facturarCbteNro, tipo: ventas.facturarCbteTipo })
      .from(ventas).where(eq(ventas.id, id)).limit(1);
    /* Un número reservado en ARCA por un intento anterior y la sucursal que
     * mientras tanto dejó de facturar: cobrarlo como comprobante interno podría
     * dejar una factura real en ARCA sin su venta. Se frena y se explica. */
    if (reserva?.nro && config.arcaHabilitado && !suc.habilitada) {
      throw new BadRequestException(
        `Este ticket quedó con una factura a medio emitir en ARCA y ${suc.nombre} ya no factura electrónicamente. `
        + 'Volvé a habilitarla en Sistema › Sucursales para terminarla, o consultá antes de cobrarlo de otra forma.',
      );
    }
    const fiscal = await this.resolverFiscal(String(pedido).startsWith('factura'), cliente, this.configFiscal(config, suc), {
      total: borrador.total, neto: borrador.subtotalNeto, iva: borrador.ivaTotal,
      /* El comprobante fiscal lleva la fecha en que se emite (ARCA no acepta una anterior a la última). */
      items: borrador.items, extras: borrador.extras, fecha: new Date(),
    }, {
      ptoVta: suc.ptoVta,
      reservado: reserva?.nro && reserva?.tipo ? { cbteNro: reserva.nro, cbteTipo: reserva.tipo } : null,
      reservar: async (nro, cbteTipo) => {
        await this.db.update(ventas)
          .set({ facturarCbteNro: nro, facturarCbteTipo: cbteTipo })
          .where(eq(ventas.id, id));
      },
    });
    const tipo = (fiscal.tipo ?? pedido) as any;
    const puntoVentaFinal = fiscal.puntoVenta ?? borrador.puntoVenta;

    await this.db.transaction(async (tx) => {
      /*
       * EL CANDADO, Y LA RELECTURA QUE LO HACE VALER (ver `bloquearVenta`).
       *
       * `exigirBorrador` corrió allá arriba, antes de pedirle el CAE a ARCA:
       * entre esa lectura y esta línea pueden haber pasado 15 segundos. Si
       * entró un segundo pedido por el mismo ticket —la cajera que reintenta
       * porque se le cortó internet es el caso REAL, no el doble clic— acá
       * espera a que el primero termine y descubre que ya no es borrador.
       *
       * Sin esto los dos seguían de largo: los dos descontaban stock (la
       * mercadería salía dos veces por una sola venta), los dos insertaban los
       * pagos y el segundo pisaba el número y el CAE del primero.
       */
      const fresca = await this.bloquearVenta(tx, id);
      if (fresca.estado !== 'borrador') {
        throw new BadRequestException(
          'Este ticket ya se cerró mientras se estaba cobrando: alguien lo confirmó desde otra pantalla '
          + '(o se reintentó el cobro). Buscalo en Ventas antes de rehacerlo — la venta ya existe.',
        );
      }
      /* La nota del cambio (0236), con candado ANTES que el turno: el mismo
       * orden que `devolverCambio` (nota, turno), para no trabarse entre sí. */
      const ncCambio = pagoCambio ? await this.bloquearVenta(tx, pagoCambio.ncVentaId!) : null;

      /*
       * Y EL TURNO DE CAJA, con el mismo candado y por el mismo motivo.
       *
       * `resolverTurno` corrió allá arriba, ANTES de pedirle el CAE a ARCA. Si
       * en ese hueco alguien cerró la caja, la venta se colgaba de un turno YA
       * CERRADO: su plata entraba a un arqueo que ya se había calculado y
       * firmado sin ella, o sea que **quedaba fuera de todo arqueo** y nadie se
       * enteraba nunca. Es exactamente el agujero que `caja.module.ts` cerró
       * para los movimientos manuales y las cobranzas — el comentario de
       * `cerrar` nombra "las dos puertas que insertan movimientos", y las
       * ventas no eran ninguna de las dos.
       *
       * Con UN SOLO CAJÓN COMPARTIDO por dos cajeras (decisión del dueño del
       * 21/8) esto dejó de ser raro: una cierra el turno mientras la otra está
       * cobrando.
       *
       * Se rechaza en vez de dejarla pasar, que es lo MISMO que ya hace
       * `notaCredito` unas líneas más abajo ante este caso. La plata de una
       * venta tiene que estar en el arqueo de alguien.
       *
       * EL ORDEN DE LOS CANDADOS —primero la venta, después el turno— es el
       * mismo que usa `notaCredito`. Dos caminos que toman los mismos dos
       * candados en orden distinto se traban entre sí.
       */
      if (turno) {
        const [sesion] = await tx.select().from(cajaSesiones)
          .where(eq(cajaSesiones.id, turno.id)).limit(1).for('update');
        if (!sesion || sesion.estado !== 'abierta') {
          throw new BadRequestException(
            'El turno de caja se cerró mientras se cobraba este ticket. Abrí el turno nuevo y volvé a cobrarlo: '
            + 'si entrara ahora, su plata quedaría fuera del arqueo que se acaba de firmar.',
          );
        }
      }
      /* El recargo (ver arriba), recién ahora y en esta transacción: el viejo
       * que hubiera quedado se va, el de este cobro entra, y el total de la fila
       * pasa a ser el validado. Si algo de acá abajo falla, no queda ninguno. */
      if (recargosViejos.length) {
        await tx.delete(ventaExtras).where(inArray(ventaExtras.id, recargosViejos.map((e: any) => e.id)));
      }
      if (recargosNuevos.length) await tx.insert(ventaExtras).values(recargosNuevos.map((r) => ({ ventaId: id, ...r })));

      // Con CAE el número lo dio ARCA; sin CAE sigue el correlativo local.
      const numero = fiscal.cbteNro ?? await this.siguienteNumero(tx, tipo, puntoVentaFinal);
      await tx.update(ventas).set({
        tipo, numero, fecha, estado: 'confirmada', condicionPago, vencimientoPago, mayorista: esMayorista,
        subtotalNeto: borrador.subtotalNeto,
        descuentoTotal: borrador.descuentoTotal,
        ivaTotal: borrador.ivaTotal,
        total: borrador.total,
        puntoVenta: puntoVentaFinal,
        cae: fiscal.cae, caeVencimiento: fiscal.caeVencimiento, facturaFecha: fiscal.fecha,
        facturarPendiente: fiscal.facturarPendiente, facturarMotivo: fiscal.facturarMotivo,
        facturarPorCaida: fiscal.facturarCausa !== 'rechazo' && fiscal.facturarCausa !== 'config',
        /* La reserva se limpia al cerrar bien: si quedó pendiente, el número
         * SOBREVIVE para que el reintento pueda consultarlo. */
        facturarCbteNro: fiscal.facturarPendiente ? undefined : null,
        facturarCbteTipo: fiscal.facturarPendiente ? undefined : null,
        cajaSesionId: turno?.id ?? null,
        // Factura a un CUIT (0125): el comprador congelado, y el cliente si ese CUIT ya lo era.
        ...(receptor ? { receptor, clienteId: clienteIdFinal } : {}),
        /*
         * LA VENTA ES DE QUIEN LA ARMÓ, y quien la cobró va aparte (0060).
         *
         * Esta línea decía `dto.usuarioId ?? borrador.usuarioId`, o sea que la
         * intención estaba escrita: respetar al vendedor del borrador. Pero el
         * `AutorInterceptor` pone `body.usuarioId` con el de la sesión en TODAS
         * las escrituras, así que `dto.usuarioId` nunca es `undefined` y el `??`
         * nunca caía del otro lado. Marta armaba el ticket toda la mañana, Juan
         * apretaba F2 para cobrarlo porque Marta fue al baño, y la venta quedaba
         * a nombre de Juan: en el listado, en los reportes por vendedor y en el
         * movimiento de stock. Con comisiones por vendedor, es plata.
         */
        usuarioId: borrador.usuarioId ?? cobrador ?? null,
        cobradoPor: cobrador ?? null,
        observaciones: dto.observaciones ?? borrador.observaciones,
      }).where(eq(ventas.id, id));

      if (ncCambio) {
        await this.aplicarCambio(tx, ncCambio, pagoCambio!, {
          sucursalId, total: borrador.total, sobrante: dto.sobranteCambio,
          turnoId: turno?.id ?? null, usuarioId: cobrador ?? borrador.usuarioId ?? null,
        });
      }
      await this.insertarPagos(tx, id, pagos, {
        sucursalId, usuarioId: cobrador ?? borrador.usuarioId,
        documento: `Venta ${puntoVentaFinal}-${String(numero).padStart(8, '0')}`, clienteNombre: cliente.nombre,
        totalOperacion: borrador.total, turnoId: turno?.id ?? null,
      });

      // El borrador nació de un presupuesto: este cobro lo cierra.
      if (borrador.presupuestoId) {
        await this.cerrarPresupuesto(tx, borrador.presupuestoId, id, sucursalId, cliente.id, cobrador ?? borrador.usuarioId);
      }

      await this.inv.egresarStockItems(tx, {
        sucursalId,
        // Acá sí va QUIEN COBRÓ: es el que ejecutó el movimiento de stock.
        usuarioId: cobrador ?? borrador.usuarioId,
        // Lo vendido sin internet ya salió por la puerta: si no alcanza, queda la incidencia.
        permitirNegativo: !!config.permitirStockNegativo || !!subida,
        ventaId: id,
        descripcion: `Venta ${borrador.puntoVenta}-${String(numero).padStart(8, '0')} · ${cliente.nombre}`,
        items: borrador.items,
      });
    });

    return this.get(id);
  }

  /**
   * SUBIR UNA VENTA HECHA SIN INTERNET (0273).
   *
   * La caja la guardó en la PC con una `clave` propia y la manda cuando vuelve la
   * conexión. También entra por acá la venta cuya respuesta se perdió (se mandó a
   * cobrar y se cortó): la caja no sabe si salió, y no hace falta que lo sepa.
   *
   * NUNCA SE DUPLICA. Se busca primero por la clave y después por el ticket donde se
   * armó: si ya está cobrada, se devuelve esa. El armado y el cobro son los de
   * siempre (`actualizar` + confirmar), con el candado de emisión tomado, así un
   * cobro que todavía estuviera en curso termina antes de mirar.
   *
   * NO SE PIERDE POR UN PRECIO. Se registra con las reglas normales a la hora en que
   * se vendió; si hoy ya no dan, se registra como se cobró y el motivo queda en
   * `sinInternet` para que administración lo revise.
   */
  async registrarSinInternet(dto: VentaSinInternetDto, sesion: Sesion, opciones: OpcionesVenta) {
    if (opciones.sucursalSesion !== dto.sucursalId) {
      throw new ForbiddenException('Esta venta se hizo en otra sucursal: entrá con un usuario de esa sucursal para subirla.');
    }
    const vendida = momentoDeVenta(dto.haceSegundos);
    const momento = vendida ?? new Date();
    const base: OpcionesVenta = { ...opciones, sinInternet: { claveLocal: dto.clave, momento, comoSeCobro: false } };
    const ticket = { ...dto.ticket, usuarioId: dto.vendedorId, sucursalId: dto.sucursalId };
    const cobro = { ...dto.cobro, usuarioId: dto.vendedorId };
    return this.unaEmisionPorVenta(`clave:${dto.clave}`, async () => {
      const id = await this.ticketDeLaVentaSinInternet(dto, ticket, base);
      return this.unaEmisionPorVenta(id, async () => {
        const marcar = async (venta: Awaited<ReturnType<typeof this.get>>, revisar: string[]) => {
          const sinInternet = textoSinInternet({ momento, subida: new Date(), offline: !!dto.offline, revisar });
          if (!sinInternet) return venta;
          await this.db.update(ventas).set({ sinInternet }).where(eq(ventas.id, id));
          return { ...venta, sinInternet };
        };
        const antes = await this.get(id);
        if (antes.estado !== 'borrador') return antes.sinInternet ? antes : marcar(antes, []);

        const revisar: string[] = vendida ? [] : ['la PC tenía mal la fecha: quedó con la hora en que se subió.'];
        const registrar = async (o: OpcionesVenta) => {
          await this.actualizar(id, ticket, o);
          return this.confirmarSinCandado(id, cobro, o);
        };
        let venta: Awaited<ReturnType<typeof registrar>>;
        try {
          venta = await registrar(base);
        } catch (e) {
          if (!(e instanceof BadRequestException)) throw e;
          venta = await registrar({
            ...base, puedePisarPrecio: true, puedeCargoExtra: true, sinInternet: { ...base.sinInternet!, comoSeCobro: true },
          });
          /* Solo la causa: el resto del mensaje le dice al cajero cómo corregir el ticket, y ya está cobrado. */
          revisar.push(`se registró como se cobró (${e.message.split(/ — |\. /)[0]}).`);
        }
        if (cobro.cajaSesionId && venta.cajaSesionId && venta.cajaSesionId !== cobro.cajaSesionId) {
          revisar.push(`se vendió en la caja #${cobro.cajaSesionId}, que ya estaba cerrada: su plata entró en la #${venta.cajaSesionId}.`);
        }
        if (dto.vendedorId !== sesion.usuarioId) revisar.push(`la subió ${sesion.nombre}.`);
        const efectivo = money(venta.pagos.filter((p) => p.medio === 'efectivo').reduce((a, p) => a + p.importe, 0));
        revisar.push(...await contadoAntesDeSubir(this.db, { id, momento, sucursalId: dto.sucursalId, cajaSesionId: venta.cajaSesionId, efectivo }));
        return marcar(venta, revisar);
      });
    });
  }

  /** El ticket del servidor que le toca a una venta sin internet: el de su clave, el que tenía abierto, o uno nuevo. */
  private async ticketDeLaVentaSinInternet(dto: VentaSinInternetDto, ticket: CreateVentaDto, opciones: OpcionesVenta): Promise<number> {
    const [suya] = await this.db.select({ id: ventas.id }).from(ventas).where(eq(ventas.claveLocal, dto.clave)).limit(1);
    if (suya) return suya.id;
    if (dto.ventaId) {
      const [v] = await this.db.select({ id: ventas.id, estado: ventas.estado, total: ventas.total, claveLocal: ventas.claveLocal })
        .from(ventas).where(and(eq(ventas.id, dto.ventaId), eq(ventas.sucursalId, dto.sucursalId))).limit(1);
      /* Ya cobrado por el mismo importe: es esta venta, y la respuesta se había perdido. Por otro importe
       * es otra (dos PC con el mismo ticket abierto): se registra aparte antes que perderla. */
      const esLaMisma = !!v && (v.estado === 'borrador' || Math.abs(Number(v.total) - dto.total) <= 0.01);
      if (esLaMisma && !v.claveLocal) {
        await this.db.update(ventas).set({ claveLocal: dto.clave }).where(eq(ventas.id, v.id));
        return v.id;
      }
    }
    const nuevo = await this.create({ ...ticket, items: [], extras: [], descuentos: [], estado: 'borrador' }, opciones);
    return nuevo.id;
  }

  /**
   * FACTURA UNA VENTA QUE QUEDÓ PENDIENTE (0073) — el botón "Facturar" de la
   * pestaña Sin facturar.
   *
   * El ticket provisorio ya movió el stock, cobró la plata y cerró el turno:
   * acá NO se toca nada de eso. Lo único que pasa es la emisión del papel
   * fiscal: se pide el CAE de nuevo y, si ARCA contesta, la venta PASA A SER
   * la factura — letra según el cliente de hoy, número nuevo de la serie de
   * facturas (el correlativo fiscal no puede tener agujeros), y el rastro del
   * provisorio queda escrito en las observaciones. Si ARCA sigue caído, el
   * error dice por qué y la venta sigue en la pestaña — reintentar no rompe
   * nada, se puede apretar mil veces.
   */
  /**
   * «¿AGREGARLO COMO CLIENTE?» DESPUÉS DE FACTURAR A UN CUIT (0125).
   *
   * Crea el cliente con los datos con que se facturó (los de ARCA, o los
   * cargados a mano) y le pasa la venta —y sus notas, si ya las tuviera—, así
   * aparece en sus compras. Si ese CUIT ya es cliente no se duplica: se usa el
   * que está. Los precios y la factura no cambian: el comprador congelado sigue
   * siendo el mismo.
   */
  async agregarCompradorComoCliente(id: number, opciones: OpcionesVenta = {}) {
    const [v] = await this.db.select().from(ventas).where(eq(ventas.id, id)).limit(1);
    if (!v) throw new NotFoundException('Esa venta no existe.');
    if (opciones.soloSuSucursal && v.sucursalId !== opciones.soloSuSucursal) {
      throw new ForbiddenException('Esa venta es de otra sucursal.');
    }
    const r = v.receptor;
    if (!r) throw new BadRequestException('Esta venta no se facturó a un CUIT: no hay comprador para agregar.');
    const actual = await this.cli.get(v.clienteId);
    if (!actual.esConsumidorFinal) return { cliente: actual, creado: false };

    const [ya] = await this.db.select().from(clientes)
      .where(and(eq(clientes.numeroDoc, r.numeroDoc), eq(clientes.esConsumidorFinal, false))).limit(1);
    const cliente = ya ?? await this.cli.create({
      nombre: r.nombre, tipoDoc: 'cuit', numeroDoc: r.numeroDoc,
      condicionIva: r.condicionIva === 'no_categorizado' ? 'consumidor_final' : r.condicionIva,
      direccion: r.direccion, localidad: r.localidad,
    } as any, false);
    await this.db.update(ventas).set({ clienteId: cliente.id })
      .where(or(eq(ventas.id, v.id), eq(ventas.refVentaId, v.id)));
    return { cliente, creado: !ya };
  }

  async facturarAhora(id: number, opciones: OpcionesVenta = {}) {
    return this.unaEmisionPorVenta(id, () => this.facturarAhoraSinCandado(id, opciones));
  }

  private async facturarAhoraSinCandado(id: number, opciones: OpcionesVenta = {}) {
    const [v] = await this.db.select().from(ventas).where(eq(ventas.id, id)).limit(1);
    if (!v) throw new NotFoundException('Esa venta no existe.');
    if (opciones.soloSuSucursal && v.sucursalId !== opciones.soloSuSucursal) {
      throw new ForbiddenException('Esa venta es de otra sucursal.');
    }
    if (v.estado !== 'confirmada') {
      throw new BadRequestException('Solo se factura una venta confirmada (esta está anulada o en borrador).');
    }
    if (!v.facturarPendiente) {
      throw new BadRequestException('Esta venta no está pendiente de facturar.');
    }
    /*
     * UNA NOTA DE CRÉDITO NO SE "FACTURA".
     *
     * Este botón resuelve el comprobante con `resolverFiscal`, que calcula la
     * LETRA DE UNA FACTURA a partir de las condiciones de IVA. Apretado sobre
     * una nota de crédito que quedó sin CAE, la convertía en una **Factura B
     * con CAE real ante ARCA**: plata cobrada donde tenía que ir plata
     * devuelta, y un comprobante fiscal que no se borra. Encima la fila
     * conserva su `refVentaId`, y `acreditado()` filtra por eso sin mirar el
     * tipo — así que la venta original seguía contando el importe como
     * acreditado mientras aparecía una factura nueva sumando. Cuenta corriente,
     * arqueo y débito fiscal quedaban mal los tres a la vez.
     *
     * Es la misma familia que el candado de abajo (`if (!fiscal.cae)`), que
     * nació igual: el reintento convertía el ticket provisorio en una factura
     * sin CAE. Ese ya está; este faltaba.
     *
     * Las notas sin CAE quedan pendientes y HOY NO TIENEN CAMINO DE REINTENTO
     * — anotado en /info. Emitirlas de nuevo no es apretar un botón: hay que
     * decidir antes qué pasa con la que quedó a medio emitir.
     */
    if (esNotaCredito(v.tipo)) {
      throw new BadRequestException(
        'Esto es una nota de crédito, no una venta: no se factura. '
        + 'Quedó sin CAE y su reintento todavía no está construido.',
      );
    }

    const config = await this.cfg.get('ventas');
    /* FACTURA POR SUCURSAL (0124): la venta se factura con el punto de venta
     * de SU sucursal, y solo si esa sucursal factura electrónicamente. Si no,
     * no hay con qué: queda como ticket hasta que la sucursal se habilite. */
    const suc = await this.fiscalSucursal(v.sucursalId);
    if (!suc.habilitada) {
      throw new BadRequestException(
        `${suc.nombre} todavía no factura electrónicamente (${suc.ptoVta ? 'la facturación está apagada en Sistema › Sucursales' : 'no tiene su punto de venta de ARCA cargado'}). `
        + 'La venta queda como ticket; se puede facturar desde acá cuando la sucursal esté habilitada.',
      );
    }
    // Facturada a un CUIT (0125): se reintenta al MISMO comprador, no a «Consumidor Final».
    const cliente = this.compradorDe(await this.cli.get(v.clienteId), v.receptor);
    const completa = await this.get(id);

    const fiscal = await this.resolverFiscal(true, cliente, config, {
      total: v.total, neto: v.subtotalNeto, iva: v.ivaTotal,
      items: completa.items, extras: completa.extras,
      /* La fecha del comprobante es la de HOY, no la de la venta: ARCA solo
       * acepta ±5 días para Concepto 1, y un provisorio de la semana pasada ya
       * quedó fuera de esa ventana. La fecha real de la operación no se pierde
       * — sigue en `fecha`, y el rastro queda en observaciones. */
      fecha: new Date(),
    }, {
      ptoVta: suc.ptoVta,
      /* LA RECUPERACIÓN: si quedó un número reservado de un intento anterior,
       * se consulta ANTES de emitir. Si ese comprobante ya salió con nuestros
       * importes, se adopta su CAE en vez de emitir una segunda factura. */
      reservado: v.facturarCbteNro && v.facturarCbteTipo
        ? { cbteNro: v.facturarCbteNro, cbteTipo: v.facturarCbteTipo }
        : null,
      reservar: async (nro, cbteTipo) => {
        await this.db.update(ventas)
          .set({ facturarCbteNro: nro, facturarCbteTipo: cbteTipo })
          .where(eq(ventas.id, id));
      },
    });

    if (fiscal.facturarPendiente) {
      // Se guarda el motivo NUEVO: el de hace una hora puede no ser el de ahora.
      await this.db.update(ventas)
        .set({ facturarMotivo: fiscal.facturarMotivo, facturarPorCaida: fiscal.facturarCausa === 'caido' })
        .where(eq(ventas.id, id));
      /* La CAUSA viaja en la respuesta (0109): "Facturar todas" corta la tanda
       * si ARCA sigue caído o no está configurado —las demás van a fallar
       * igual— y sigue de largo si fue un rechazo de ESTA venta. */
      throw new BadRequestException({
        statusCode: 400, error: 'Bad Request',
        message: `No se pudo facturar: ${fiscal.facturarMotivo}`,
        causa: fiscal.facturarCausa || 'caido',
      });
    }
    /*
     * SIN CAE NO HAY FACTURA, Y ACÁ NO HAY EXCEPCIÓN QUE VALGA.
     *
     * Este candado decía `if (!fiscal.tipo || fiscal.tipo === 'ticket')`, que
     * no cubría el caso real: con el interruptor de ARCA **apagado**,
     * `resolverFiscal` devuelve la LETRA (es la etapa previa, donde el
     * comprobante sale con numeración local y sin CAE) — o sea que no es
     * 'ticket' y el candado no saltaba.
     *
     * Lo que pasaba entonces: apretar "Facturar" sobre un ticket provisorio
     * con ARCA apagado lo convertía en `factura_b` sin CAE, le borraba el
     * `facturarPendiente` y lo sacaba de la lista de Sin facturar. Los tres
     * papeles dejaban de coincidir a la vez: el cliente con un ticket que dice
     * "provisorio", el sistema diciendo Factura B 0001-00000001, y ARCA sin
     * nada. Y la venta ya no aparecía en ningún lado para arreglarla.
     *
     * La regla es simple: este endpoint existe para conseguir el CAE que faltó.
     * Si no vuelve con uno, la venta se queda pendiente, que es donde tiene que
     * estar.
     */
    if (!fiscal.cae) {
      throw new BadRequestException({
        statusCode: 400, error: 'Bad Request', causa: 'config',
        message: 'La facturación electrónica está apagada: no hay con qué emitir el comprobante fiscal. '
          + 'Prendela en Ventas › Configuración y revisá el panel de diagnóstico.',
      });
    }

    const provisorio = `${v.puntoVenta}-${String(v.numero ?? 0).padStart(8, '0')}`;
    const puntoVentaFinal = fiscal.puntoVenta ?? v.puntoVenta;
    await this.db.transaction(async (tx) => {
      /*
       * CANDADO Y RELECTURA (ver `bloquearVenta`). Este botón se puede apretar
       * mil veces a propósito, y el comentario de arriba dice que reintentar no
       * rompe nada — pero eso valía para reintentos EN FILA, no en paralelo.
       * Dos clics mientras ARCA tarda 15 segundos pasaban los dos el chequeo de
       * `facturarPendiente` de allá arriba, y el segundo escribía encima: la
       * venta terminaba con el número y el CAE del segundo comprobante y el
       * primero quedaba emitido ante ARCA sin nada que lo represente acá.
       */
      const fresca = await this.bloquearVenta(tx, id);
      if (fresca.estado !== 'confirmada' || !fresca.facturarPendiente) {
        throw new BadRequestException(
          'Esta venta ya se facturó recién desde otra pantalla (o se anuló). Recargá el listado: '
          + 'el comprobante fiscal ya está emitido y volver a emitirlo sería duplicarlo.',
        );
      }
      const numero = fiscal.cbteNro ?? await this.siguienteNumero(tx, fiscal.tipo!, puntoVentaFinal);
      await tx.update(ventas).set({
        tipo: fiscal.tipo as any, numero, puntoVenta: puntoVentaFinal,
        cae: fiscal.cae, caeVencimiento: fiscal.caeVencimiento, facturaFecha: fiscal.fecha,
        facturarPendiente: false, facturarMotivo: '', facturarPorCaida: true,
        facturarCbteNro: null, facturarCbteTipo: null,
        /* El rastro del provisorio: sin esto, el ticket de papel que se llevó
         * el cliente apunta a un comprobante que ya no existe con ese número. */
        observaciones: `${v.observaciones ? `${v.observaciones}\n` : ''}`
          + `[Facturada: era el ticket provisorio ${provisorio} — ${v.facturarMotivo || 'ARCA no disponible'}]`,
      }).where(eq(ventas.id, id));
    });
    return this.get(id);
  }

  /* ---------------------- Notas de crédito (0076) ---------------------- */

  /**
   * EMITE UNA NOTA DE CRÉDITO de una venta — total o parcial.
   *
   * Es la ÚNICA forma de corregir un comprobante ya emitido: la factura existe
   * para ARCA y no se borra. La nota de crédito es otro comprobante, con su
   * propia letra y numeración, que declara "de aquella factura, esto vuelve".
   *
   * TOTAL Y PARCIAL SON EL MISMO CIRCUITO. Devolver todo es devolver todos los
   * renglones completos — no hay dos caminos que mantener, y por lo tanto no
   * hay uno de los dos que se olvide de hacer algo.
   *
   * CUATRO EFECTOS, y los cuatro pasan o no pasa ninguno (una sola transacción):
   *
   *  1. **El comprobante**: una venta nueva, tipo `nota_credito_X` con la letra
   *     de la original, apuntándola con `refVentaId`.
   *  2. **El stock vuelve** — solo lo devuelto, y solo si `devuelveMercaderia`.
   *     Una NC por un error de precio no mueve un gramo de mercadería.
   *  3. **La cuenta corriente baja**: `cuenta()` resta las notas de crédito.
   *  4. **La plata**, según `devolucion` (0236): un egreso del turno abierto,
   *     anotada «por el mismo medio» (fuera de la caja), o un CAMBIO: la nota
   *     queda como crédito para la venta que se arma en el momento (cambio.ts).
   *
   * LO QUE NO SE PUEDE DEVOLVER DOS VECES: se suma lo ya acreditado por notas
   * anteriores y se descuenta del tope. Sin eso, tres notas de crédito del 50%
   * devolverían el 150% de la venta.
   */
  async notaCredito(
    ventaId: number,
    dto: NotaCreditoDto,
    opciones: OpcionesVenta = {},
  ) {
    const original = await this.get(ventaId);
    /*
     * LA DEVOLUCIÓN DE UN TICKET ES ESTE MISMO CIRCUITO.
     *
     * Antes el ticket quedaba afuera ("no lleva nota de crédito, anulala") y
     * anular es TODO O NADA: el cliente que compró cinco cosas y devolvía una
     * obligaba a anular la venta entera y recargarla sin ese renglón — se
     * perdía el número original, y si el turno ya había cerrado ni siquiera
     * eso se podía. Y "me llevo tres, devuelvo uno" es el caso normal de un
     * mostrador, no la excepción.
     *
     * En vez de un circuito nuevo, el ticket entra por ESTE, que ya sabe todo
     * lo difícil: qué renglones quedan por devolver, que no se devuelva dos
     * veces, que no salga más plata de la que entró, el stock que vuelve, la
     * deuda que baja, los candados contra el doble clic. La única diferencia
     * es que no se declara a ARCA y el comprobante se llama
     * `nota_credito_ticket`. Un segundo circuito "parecido" es la forma
     * segura de que uno de los dos se olvide de algo con plata en el medio.
     *
     * DOS PUERTAS, cada una con su llave y su tipo: `desdeTicket` viene del
     * endpoint y se cruza con el tipo real de la venta. Un cajero con
     * `devoluciones` no puede colar por acá una nota de crédito fiscal, y un
     * administrador no puede registrarle "una devolución" a una factura, que
     * ante ARCA sería un ajuste sin declarar.
     */
    const esTicket = original.tipo === 'ticket';
    const doc = esTicket ? 'la devolución' : 'la nota de crédito';
    if (original.estado !== 'confirmada') {
      throw new BadRequestException(`Solo se registra ${doc} sobre una venta confirmada.`);
    }
    if (esNotaCredito(original.tipo)) {
      throw new BadRequestException('No se le puede hacer una nota de crédito a otra nota de crédito.');
    }
    if (esTicket && !opciones.desdeTicket) {
      throw new BadRequestException(
        'Esta venta es un ticket interno, no un comprobante fiscal: no lleva nota de crédito. '
        + 'Registrale una DEVOLUCIÓN (total o parcial), o anulala si la venta no va.',
      );
    }
    if (!esTicket && opciones.desdeTicket) {
      throw new BadRequestException(
        'Esta venta es una factura: se corrige con una NOTA DE CRÉDITO, que la emite administración.',
      );
    }
    /* Un ticket que espera su factura (ARCA caído al cobrar) todavía va a ser
     * un comprobante fiscal: si se le registra una devolución interna ahora y
     * después se factura, el ajuste quedaría sin declarar. Primero se factura
     * y ahí sí, nota de crédito; o se anula si la venta no va. */
    if (esTicket && original.facturarPendiente) {
      throw new BadRequestException(
        'Este ticket está pendiente de facturar: facturalo primero y después emití la nota de crédito, '
        + 'o anulalo si la venta no va.',
      );
    }
    if (opciones.soloSuSucursal && original.sucursalId !== opciones.soloSuSucursal) {
      throw new ForbiddenException('Esa venta es de otra sucursal.');
    }
    const motivo = (dto.motivo ?? '').trim();
    if (!motivo) throw new BadRequestException(`Indicá por qué se registra ${doc}.`);
    /* Cómo se le devuelve la plata (0236). Sin el campo, el tilde de antes. */
    const devolucion: Devolucion = dto.devolucion ?? (dto.devolverEfectivo ? 'efectivo' : 'medio');
    if (devolucion === 'cambio' && original.condicionPago !== 'contado') {
      throw new BadRequestException(
        'Esta venta fue a cuenta corriente: la nota ya le baja la deuda al cliente. El cambio es para ventas al contado.',
      );
    }
    /* Elegido a propósito (el tilde viejo sin marcar sigue como antes). */
    if (dto.devolucion === 'medio' && original.condicionPago === 'contado'
      && soloEfectivo((original.pagos ?? []).map((p: any) => p.medio))) {
      throw new BadRequestException(
        'Esta venta se cobró toda en efectivo: no hay otro medio por donde devolver. '
        + 'Devolvé en efectivo del cajón, o elegí «se lleva otra mercadería» si es un cambio.',
      );
    }

    /* -- Lo ya acreditado por notas anteriores, renglón por renglón -- */
    const previo = await this.acreditado(ventaId);
    const devueltoRenglon = this.devueltoPorRenglon(original.items, previo.renglonesNotas);
    const acreditadoTotal = previo.total;

    /* -- Los renglones que se devuelven -- */
    const pedidos = new Map<number, number>();
    for (const l of dto.items ?? []) pedidos.set(Number(l.itemId), Number(l.cantidad) || 0);

    /* SIN `items` = LA NOTA POR TODO LO QUE QUEDA, no por lo que decía la
     * factura. Si ya volvió una unidad, "toda la venta" son las tres que
     * siguen en poder del cliente: pedir las cuatro sería acreditar de más y
     * la propia validación de abajo lo rechazaría. */
    const elegidos = !!dto.items?.length;

    const renglones: RenglonResuelto[] = [];
    for (const it of original.items) {
      const yaVuelto = money(devueltoRenglon.get(it.id) ?? 0);
      const disponible = money(Number(it.cantidad) - yaVuelto);
      const cant = elegidos ? (pedidos.get(it.id) ?? 0) : disponible;
      if (!(cant > 0)) continue;
      if (cant > disponible + 1e-9) {
        throw new BadRequestException(
          `De "${it.nombre}" la venta lleva ${it.cantidad} y ya se acreditaron ${yaVuelto}: `
          + `no se pueden devolver ${cant}, quedan ${disponible}.`,
        );
      }
      renglones.push({
        ...it,
        /* De qué renglón viene (26/9/2026): con eso la próxima devolución
         * sabe exactamente cuánto queda de CADA renglón. */
        refItemId: it.id,
        cantidad: cant,
        /* El precio y el IVA son LOS DE LA VENTA ORIGINAL, no los de hoy: la
         * nota de crédito devuelve exactamente lo que se cobró. Si el producto
         * subió la semana pasada, eso no es problema del cliente. */
        precioUnitario: it.precioUnitario,
        precioLista: it.precioLista,
        descuento: it.descuento,
        ofertaDescuento: money((Number(it.ofertaDescuento) || 0) * (cant / Number(it.cantidad))),
        cuponPct: 0,
        cuponDescuento: money((Number(it.cuponDescuento) || 0) * (cant / Number(it.cantidad))),
        iva: it.iva,
      } as RenglonResuelto);
    }
    if (!renglones.length) {
      throw new BadRequestException(
        elegidos
          ? 'No hay nada para devolver: elegí al menos un renglón.'
          : 'De esta venta ya se devolvió todo: no queda nada para acreditar.',
      );
    }
    /* Lo que se tipea para devolver, por unidad, va entero. "Todo lo que queda"
     * no se revisa: una venta vieja con decimales tiene que poder devolverse. */
    if (elegidos) await this.validarCantidadesEnteras(renglones as any);

    /* Los extras (envío, packaging) solo viajan en la nota TOTAL: devolver
     * medio envío no significa nada, y prorratearlo sería inventar un número.
     * Y solo si no viajaron ya en una nota anterior. */
    const llevaExtras = !elegidos && !previo.extras;
    const tot = this.calcularTotales(renglones, llevaExtras ? (original.extras ?? []) : []);

    const tope = money(original.total - acreditadoTotal);
    if (tot.total > tope + 0.01) {
      throw new BadRequestException(
        `${esTicket ? 'La devolución' : 'La nota de crédito'} da ${money(tot.total)} y de esta venta quedan ${tope} por acreditar `
        + `(total ${original.total}, ya acreditado ${money(acreditadoTotal)}).`,
      );
    }

    /* -- El comprobante fiscal, ANTES de la transacción (igual que la venta) -- */
    const config = await this.cfg.get('ventas');
    // Facturada a un CUIT (0125): la nota va al MISMO comprador que la factura que ajusta.
    const cliente = this.compradorDe(await this.cli.get(original.clienteId), original.receptor);
    const letra = letraDe(original.tipo);
    const tipoNc = esTicket ? 'nota_credito_ticket' : `nota_credito_${(letra ?? 'b').toLowerCase()}`;

    const fiscal = await this.resolverFiscalNota(
      tipoNc, cliente, config, original,
      { total: tot.total, neto: tot.subtotalNeto, iva: tot.ivaTotal, items: tot.items, extras: tot.extras },
    );

    const fecha = new Date();
    const sucursalId = original.sucursalId!;
    const puntoVentaFinal = fiscal.puntoVenta ?? original.puntoVenta;

    /* -- El turno, solo si se va a devolver efectivo -- */
    let turnoId: number | null = null;
    if (devolucion === 'efectivo') {
      const turno = await this.caja.actual(sucursalId);
      if (!turno) {
        throw new BadRequestException(
          'No hay un turno de caja abierto en esta sucursal: no se puede devolver el efectivo. '
          + (esTicket
            ? 'Abrí la caja, o registrá la devolución sin plata y entregala aparte.'
            : 'Abrí la caja, o emití la nota de crédito sin devolución y entregá la plata aparte.'),
        );
      }
      turnoId = turno.id;

      /*
       * NO SE DEVUELVE MÁS PLATA DE LA QUE ENTRÓ POR ESTA VENTA.
       *
       * Sin este tope, `devolverEfectivo` sacaba del cajón el total de la nota
       * SIN MIRAR NUNCA si la venta se había cobrado. El caso que lo vuelve
       * grave no es el error de tipeo, es el circuito completo: una venta en
       * cuenta corriente que el cliente nunca pagó, una nota de crédito con
       * devolución en efectivo, y sale la plata. **El arqueo cierra perfecto**
       * —el egreso quedó registrado— y la deuda del cliente se borra con la
       * nota, así que no queda nadie a quien reclamarle. Auditoría del
       * 21/8/2026.
       *
       * LO COBRADO SON DOS COSAS Y HAY QUE SUMAR LAS DOS: los `venta_pagos`
       * (lo que se pagó en el mostrador al cerrar el ticket) y las cobranzas
       * imputadas (lo que se cobró después, si fue a cuenta corriente). Mirar
       * solo `cobrado` —que son únicamente las cobranzas— habría bloqueado la
       * devolución de CUALQUIER venta de contado, que es el caso normal del
       * mostrador: ahí `cobrado` es 0 y la plata está en `venta_pagos`.
       *
       * Y se descuenta lo que ya devolvieron notas anteriores, que llevan su
       * turno de caja anotado justamente porque sacaron plata.
       */
      /*
       * Y DEL CAJÓN SOLO SALE LO QUE ENTRÓ EN EFECTIVO (26/9/2026). El tope
       * sumaba TODOS los medios: una venta pagada con débito se "devolvía" con
       * billetes del cajón —plata que nunca entró ahí— y el arqueo lo daba por
       * bueno porque el egreso quedaba registrado. Lo pagado con tarjeta,
       * transferencia o QR se devuelve por el mismo medio (la anulación en el
       * posnet, la transferencia de vuelta), fuera de la caja.
       */
      const pagadoOtrosMedios = money((original.pagos ?? [])
        .filter((p: any) => p.medio !== 'efectivo')
        .reduce((a: number, p: any) => a + (Number(p.importe) || 0), 0));
      /* Lo que entró en efectivo y lo ya devuelto, revalidado dentro de la
       * transacción: lo devuelto puede moverse, y esa es la parte que se relee
       * con candado. */
      const { entro, disponible } = await this.efectivoDevolvible(ventaId);
      if (tot.total > disponible + 0.009) {
        const otros = pagadoOtrosMedios > 0.009
          ? ` El resto se cobró con ${[...new Set((original.pagos ?? []).filter((p: any) => p.medio !== 'efectivo').map((p: any) => NOMBRE_MEDIO[p.medio] ?? p.medio))].join(' y ')} `
            + `(${money(pagadoOtrosMedios)}): eso se devuelve por el mismo medio, no del cajón.`
          : '';
        throw new BadRequestException(
          `No se puede devolver ${money(tot.total)} en efectivo: de esta venta entraron ${entro} en efectivo `
          + `y ya se devolvieron ${money(entro - disponible)}, así que quedan ${money(Math.max(disponible, 0))}.${otros} `
          + (esTicket
            ? 'Registrá la devolución SIN plata: la deuda del cliente se ajusta igual.'
            : 'Emití la nota de crédito SIN devolución: la deuda del cliente se ajusta igual.'),
        );
      }
    }

    const id = await this.db.transaction(async (tx) => {
      /*
       * CANDADO SOBRE LA VENTA ORIGINAL, Y LAS TRES CUENTAS REHECHAS ADENTRO.
       *
       * Acá el candado no va sobre la fila que se escribe (la nota es nueva)
       * sino sobre la que se está **consumiendo**: la factura tiene un saldo
       * acreditable finito, y ese saldo es un recurso compartido entre todas
       * sus notas. Dos pedidos simultáneos leían los dos "no se acreditó nada
       * todavía" y los dos pasaban el tope: **dos notas del 100% para una sola
       * factura**, o sea el 200% devuelto, con su stock reingresado dos veces y
       * la plata saliendo dos veces del cajón.
       *
       * Las validaciones de allá arriba se quedan igual: son las que dan el
       * mensaje bueno en el 99,9% de los casos, con la pantalla todavía abierta
       * y sin haber pedido nada a ARCA. Estas son las que cierran la ventana.
       */
      const orig = await this.bloquearVenta(tx, ventaId);
      if (orig.estado !== 'confirmada') {
        throw new BadRequestException('La venta se anuló mientras se emitía esta nota de crédito.');
      }

      const ahora = await this.acreditado(ventaId, tx);

      // (1) El tope en plata.
      const topeReal = money(orig.total - ahora.total);
      if (tot.total > topeReal + 0.01) {
        throw new BadRequestException(
          `Se emitió otra nota de crédito de esta venta hace un instante: quedaban ${tope} `
          + `y ahora quedan ${money(Math.max(topeReal, 0))}. Revisá la venta y volvé a emitirla por lo que falte.`,
        );
      }

      // (2) El tope por renglón: el total puede dar y la mercadería no.
      const devueltoAhora = this.devueltoPorRenglon(original.items, ahora.renglonesNotas);
      for (const r of tot.items) {
        const orig = original.items.find((it: any) => it.id === (r as any).refItemId);
        const queda = money((Number(orig?.cantidad) || 0) - (devueltoAhora.get((r as any).refItemId) ?? 0));
        if (Number(r.cantidad) > queda + 1e-9) {
          throw new BadRequestException(
            `De "${(r as any).nombre}" ya no quedan ${r.cantidad} para devolver (quedan ${Math.max(queda, 0)}): `
            + 'otra nota de crédito de esta venta se emitió recién.',
          );
        }
      }

      // (3) La plata: lo devuelto por notas anteriores, releído con candado.
      if (turnoId) {
        const real = await this.efectivoDevolvible(ventaId, tx);
        if (tot.total > real.disponible + 0.009) {
          throw new BadRequestException(
            `Otra devolución de esta venta salió del cajón hace un instante: de los ${money(real.entro)} `
            + `que habían entrado quedan ${money(Math.max(real.disponible, 0))}. `
            + 'Emití la nota SIN devolución: la deuda del cliente se ajusta igual.',
          );
        }
      }

      const numero = fiscal.cbteNro ?? await this.siguienteNumero(tx, tipoNc, puntoVentaFinal);
      const [nc] = await tx.insert(ventas).values({
        tipo: tipoNc as any, puntoVenta: puntoVentaFinal, numero, fecha,
        clienteId: original.clienteId, sucursalId,
        // La nota hereda el comprador congelado de la factura (0125): se reimprime igual.
        receptor: original.receptor ?? null,
        usuarioId: dto.usuarioId ?? null,
        cajaSesionId: turnoId,
        estado: 'confirmada',
        condicionPago: original.condicionPago,
        refVentaId: ventaId,
        cambio: devolucion === 'cambio',
        listaPrecio: original.listaPrecio,
        subtotalNeto: tot.subtotalNeto, descuentoTotal: tot.descuentoTotal,
        ivaTotal: tot.ivaTotal, total: tot.total,
        cae: fiscal.cae, caeVencimiento: fiscal.caeVencimiento,
        facturarPendiente: fiscal.facturarPendiente, facturarMotivo: fiscal.facturarMotivo,
        facturarCbteNro: fiscal.facturarPendiente ? fiscal.facturarCbteNro : null,
        facturarCbteTipo: fiscal.facturarPendiente ? fiscal.facturarCbteTipo : null,
        observaciones: `${motivo}\n[${esTicket ? 'Devolución' : 'Nota de crédito'} de ${etiquetaVenta(original)}]`,
      }).returning();

      await tx.insert(ventaItems).values(tot.items.map((it) => ({ ...it, ventaId: nc.id })));
      if (tot.extras.length) await tx.insert(ventaExtras).values(tot.extras.map((e) => ({ ...e, ventaId: nc.id })));

      /* LA MERCADERÍA VUELVE — solo si volvió de verdad. Una nota de crédito
       * por un error de precio no mueve stock. */
      if (dto.devuelveMercaderia !== false) {
        await this.inv.reingresarStockItems(tx, {
          sucursalId,
          usuarioId: dto.usuarioId,
          descripcion: `${esTicket ? 'Devolución' : 'NC'} ${puntoVentaFinal}-${String(numero).padStart(8, '0')} de ${etiquetaVenta(original)}: ${motivo}`,
          items: tot.items,
        });
      }

      /* LA PLATA, si se pide. Se inserta acá y no vía `CajaService.movimiento`
       * porque ese método abre su propia transacción: la nota de crédito y su
       * egreso tienen que pasar juntos o no pasar. Mismo candado que allá — el
       * turno se toma `for update` para no colarse en un cierre en curso. */
      if (turnoId) {
        const [sesion] = await tx.select().from(cajaSesiones)
          .where(eq(cajaSesiones.id, turnoId)).limit(1).for('update');
        if (!sesion || sesion.estado !== 'abierta') {
          throw new BadRequestException('El turno de caja se cerró mientras se emitía la nota de crédito.');
        }
        await tx.insert(cajaMovimientos).values({
          cajaSesionId: turnoId,
          tipo: 'egreso',
          importe: money(tot.total),
          motivo: `Devolución ${esTicket ? '' : 'NC '}${puntoVentaFinal}-${String(numero).padStart(8, '0')} · ${cliente.nombre}`,
          usuarioId: dto.usuarioId ?? null,
        });
      }
      return nc.id;
    });

    return this.get(id);
  }

  /* ------------------------- El cambio (0236) ------------------------- */

  /**
   * LOS CAMBIOS SIN TERMINAR DE UN LOCAL, para el punto de venta: cuánto le
   * queda a cada nota y cuánto de eso puede salir en efectivo del cajón (el
   * mismo tope que la nota de crédito: lo que la venta original cobró en
   * efectivo, menos lo ya devuelto).
   */
  async cambiosPendientes(sucursalId: number) {
    const filas = await cambiosConSaldo(this.db, { sucursalId });
    return Promise.all(filas.map(async (c) => {
      /* De quién es y si la venta original fue una transferencia a la cuenta de un
       * proveedor (21/12/2026, caso RECALDE / PECANES): el cajero no le cobra otra
       * transferencia al mismo cliente, porque el proveedor quedaría con dos pagos. */
      const [orig] = await this.db.select({ clienteId: ventas.clienteId, clienteNombre: clientes.nombre })
        .from(ventas).leftJoin(clientes, eq(clientes.id, ventas.clienteId)).where(eq(ventas.id, c.refVentaId)).limit(1);
      const terc = await this.db.select({ referencia: ventaPagos.referencia }).from(ventaPagos)
        .where(and(eq(ventaPagos.ventaId, c.refVentaId), eq(ventaPagos.medio, 'transferencia_proveedor')));
      const nombresProv = [...new Set(terc.map((t) => String(t.referencia ?? '').split(' · ')[0].trim()).filter(Boolean))];
      return {
        id: c.id, etiqueta: etiquetaVenta(c), fecha: c.fecha, total: c.total, saldo: c.saldo,
        efectivoDisponible: Math.max(0, (await this.efectivoDevolvible(c.refVentaId)).disponible),
        mismoMedio: c.otroMedio,
        clienteId: orig?.clienteId ?? null, clienteNombre: orig?.clienteNombre ?? '',
        transferidoA: terc.length ? (nombresProv.join(', ') || 'un proveedor') : null,
      };
    }));
  }

  /**
   * DEVOLVER LO QUE LE QUEDA A UN CAMBIO: el cliente al final no se llevó nada,
   * o se anuló la venta del cambio. En efectivo del turno abierto del local o
   * anotado por el mismo medio con que se cobró la venta original.
   */
  async devolverCambio(ncId: number, como: ComoDevolver, usuarioId: number | null, opciones: OpcionesVenta = {}) {
    const [fila] = await this.db.select({ sucursalId: ventas.sucursalId }).from(ventas).where(eq(ventas.id, ncId)).limit(1);
    if (!fila) throw new NotFoundException('Esa nota de crédito no existe.');
    if (opciones.soloSuSucursal && fila.sucursalId !== opciones.soloSuSucursal) {
      throw new ForbiddenException('Esa nota de crédito es de otra sucursal.');
    }
    const turno = como === 'efectivo' && fila.sucursalId ? await this.caja.actual(fila.sucursalId) : null;
    await this.db.transaction(async (tx) => {
      const nc = await this.bloquearVenta(tx, ncId);
      const [c] = await cambiosConSaldo(tx, { ncId });
      if (!nc.cambio || !c) {
        throw new BadRequestException('Esta nota de crédito no tiene un cambio pendiente: ya se usó en una venta o ya se devolvió.');
      }
      await this.devolverSaldoCambio(tx, c, c.saldo, como, turno?.id ?? null, usuarioId);
    });
    return this.get(ncId);
  }

  /**
   * EL CAMBIO AL COBRAR: la venta paga con la nota de crédito de la devolución.
   * Corre en la transacción del cobro, con la nota ya tomada con candado. El
   * crédito es para este momento, así que lo que sobra se devuelve en el acto.
   * Deja en la referencia del pago qué nota lo pagó: así lo dicen el ticket y
   * el detalle de la venta.
   */
  private async aplicarCambio(
    tx: any, nc: any, pago: VentaPagoDto,
    ctx: { sucursalId: number; total: number; sobrante?: ComoDevolver; turnoId: number | null; usuarioId: number | null },
  ) {
    const nombre = etiquetaVenta(nc);
    if (!nc.cambio || nc.estado !== 'confirmada') {
      throw new BadRequestException(`${nombre} no es de un cambio: no paga ventas.`);
    }
    if (nc.sucursalId !== ctx.sucursalId) {
      throw new BadRequestException(`${nombre} es de otro local: el cambio se cobra donde se hizo la devolución.`);
    }
    const [c] = await cambiosConSaldo(tx, { ncId: nc.id });
    const saldo = c?.saldo ?? 0;
    const importe = money(pago.importe);
    if (importe > saldo + 0.009) {
      throw new BadRequestException(saldo > 0.009
        ? `A ${nombre} le quedan $${saldo}: no alcanza para $${importe}.`
        : `${nombre} ya se usó en otra venta o ya se devolvió.`);
    }
    const sobra = money(saldo - importe);
    if (sobra > 0.009) {
      if (Math.abs(importe - ctx.total) > 0.009) {
        throw new BadRequestException('La nota de crédito alcanza para todo el ticket: se cobra entero con ella, sin otro medio.');
      }
      if (!ctx.sobrante) {
        throw new BadRequestException(`Sobran $${sobra} de la nota de crédito: elegí si se devuelven en efectivo o por el mismo medio.`);
      }
      await this.devolverSaldoCambio(tx, c, sobra, ctx.sobrante, ctx.turnoId, ctx.usuarioId);
    }
    pago.referencia = nombre;
  }

  /**
   * DEVUELVE PARTE (o todo) DE UN CAMBIO. `medio`: queda anotado, la plata
   * vuelve fuera de la caja (solo si la venta original tuvo otro medio que el
   * efectivo). `efectivo`: egreso del turno con el tope de la nota de crédito
   * —del cajón sale lo que la venta original cobró en efectivo—.
   */
  private async devolverSaldoCambio(
    tx: any, nc: CambioConSaldo, importe: number, como: ComoDevolver, turnoId: number | null, usuarioId: number | null,
  ) {
    if (como === 'medio') {
      if (!nc.otroMedio) {
        throw new BadRequestException('La venta original se cobró toda en efectivo: lo que queda de la nota se devuelve en efectivo del cajón.');
      }
      await tx.update(ventas).set({ cambioMedio: sql`${ventas.cambioMedio} + ${importe}` }).where(eq(ventas.id, nc.id));
      return;
    }
    if (!turnoId) {
      throw new BadRequestException('No hay un turno de caja abierto en este local: no se puede devolver en efectivo. Abrí la caja, o devolvelo por el mismo medio.');
    }
    const { disponible } = await this.efectivoDevolvible(nc.refVentaId, tx);
    if (importe > disponible + 0.009) {
      throw new BadRequestException(
        `No se pueden devolver $${importe} en efectivo: de la venta original quedan $${money(Math.max(disponible, 0))} cobrados en efectivo. `
        + 'Lo cobrado con tarjeta, transferencia o QR se devuelve por el mismo medio.',
      );
    }
    const [sesion] = await tx.select().from(cajaSesiones).where(eq(cajaSesiones.id, turnoId)).limit(1).for('update');
    if (!sesion || sesion.estado !== 'abierta' || sesion.sucursalId !== nc.sucursalId) {
      throw new BadRequestException('El turno de caja de este local se cerró: no se puede devolver en efectivo.');
    }
    await tx.insert(cajaMovimientos).values({
      cajaSesionId: turnoId, tipo: 'egreso', importe: money(importe),
      // Igual que el egreso de la nota en efectivo: «Devolución NC 00032-00000002 …» (la caja lo agrupa por ese prefijo).
      motivo: `Devolución ${nc.tipo === 'nota_credito_ticket' ? '' : 'NC '}${nc.puntoVenta}-${String(nc.numero).padStart(8, '0')} · cambio`,
      usuarioId,
    });
    await tx.update(ventas).set({ cambioEfectivo: sql`${ventas.cambioEfectivo} + ${importe}` }).where(eq(ventas.id, nc.id));
  }

  /**
   * El CAE de una NOTA. Igual que el de la factura pero con el comprobante
   * ASOCIADO — ARCA exige saber qué comprobante ajusta, y sin eso la nota
   * queda huérfana en el libro de IVA.
   */
  private async resolverFiscalNota(tipoNc: string, cliente: any, config: any, original: any, tot: any) {
    const vacio = {
      cae: '', caeVencimiento: null as Date | null,
      cbteNro: null as number | null, puntoVenta: null as string | null,
      facturarPendiente: false, facturarMotivo: '',
      facturarCbteNro: null as number | null, facturarCbteTipo: null as number | null,
    };
    /* La devolución de un ticket no es un comprobante fiscal: no hay CAE que
     * pedir ni nada que declarar. Sale numerada por el sistema, como el ticket. */
    if (tipoNc === 'nota_credito_ticket') return vacio;
    if (!config.arcaHabilitado) return vacio;
    /*
     * UNA FACTURA SIN CAE ES UN COMPROBANTE INTERNO (0124): la emitió una
     * sucursal que no factura electrónicamente, o es de antes de ARCA. Cuando
     * ARCA falla, la venta sale como TICKET provisorio, nunca como factura sin
     * CAE; así que esto no es una caída. Su nota tampoco va a ARCA: quedaba
     * «pendiente» para siempre pidiendo facturar algo que no se puede facturar.
     */
    if (String(original.tipo ?? '').startsWith('factura') && !original.cae) return vacio;
    if (!this.arca.disponible()) {
      return {
        ...vacio, facturarPendiente: true,
        facturarMotivo: this.arca.motivo() ?? 'La facturación electrónica no está configurada.',
      };
    }
    /* Sin CAE en la original no hay comprobante asociado que declarar: la nota
     * no se puede emitir contra un número que ARCA no conoce. */
    if (!original.cae || !original.numero) {
      return {
        ...vacio, facturarPendiente: true,
        facturarMotivo: 'La venta original todavía no tiene CAE: facturala primero y después emití la nota.',
      };
    }

    const r = await this.arca.emitir({
      tipo: tipoNc,
      receptor: {
        tipoDoc: cliente.tipoDoc, numeroDoc: cliente.numeroDoc,
        condicionIva: cliente.condicionIva, esConsumidorFinal: !!cliente.esConsumidorFinal,
      },
      renglones: this.renglonesFiscales(tot.items, tot.extras),
      neto: tot.neto, iva: tot.iva, total: tot.total,
      /*
       * LA NOTA SALE POR EL MISMO PUNTO DE VENTA QUE LA FACTURA QUE AJUSTA, y
       * eso se toma de la factura, no de la sucursal de hoy (0077).
       *
       * Es la única forma de que el comprobante asociado cierre: ARCA guarda
       * la nota apuntando a (tipo, punto de venta, número) de la original, y
       * una nota emitida desde otra boca de expendio quedaría declarando un
       * comprobante que en su propio punto de venta no existe. Además protege
       * el caso real: la venta se hizo en Fontana y la devolución la toma la
       * Distribuidora — la nota sigue siendo de Fontana.
       */
      ptoVta: Number(String(original.puntoVenta ?? '').replace(/\D/g, '')) || null,
      asociado: { tipo: original.tipo, ptoVta: original.puntoVenta, numero: original.numero },
    });

    if (r.ok) {
      return {
        ...vacio,
        cae: r.cae, caeVencimiento: r.caeVencimiento,
        cbteNro: r.cbteNro, puntoVenta: r.puntoVenta,
      };
    }
    return { ...vacio, facturarPendiente: true, facturarMotivo: r.motivo };
  }

  /**
   * Pasa la venta abierta a otro vendedor (cambio de turno, mostrador ocupado).
   *
   * DOS candados, no tres. Este comentario prometía un tercero —"y en la misma
   * sucursal"— que el modelo no puede sostener: `usuarios` NO tiene sucursal,
   * porque la sucursal vive en la SESIÓN (es lo que permite que el mismo
   * empleado atienda hoy en Express 2 y mañana en la Distribuidora). Así que se
   * puede firmar el ticket a nombre de alguien que hoy está en otro mostrador.
   * El daño es acotado —el borrador no se mueve de esta sucursal, así que el
   * otro no puede retomarlo— pero es plantarle un ticket a un compañero.
   *
   * Cerrarlo de verdad pide decidir el modelo (¿el empleado tiene sucursal fija,
   * o se mira su última sesión?), y eso es del dueño. Queda anotado en /info; lo
   * que NO queda es un comentario diciendo que está resuelto.
   *
   * Los dos que sí están: el borrador tiene que ser de esta sucursal (o quien
   * pide es jefe), y el destinatario tiene que estar activo — sin eso se le
   * robaba el ticket a otro cajero y se le firmaba a un empleado dado de baja.
   */
  async delegar(id: number, usuarioId: number, opciones: OpcionesVenta = {}) {
    const borrador = await this.exigirBorrador(id);
    if (opciones.soloSuSucursal && borrador.sucursalId !== opciones.soloSuSucursal) {
      throw new ForbiddenException('Ese ticket es de otra sucursal.');
    }
    const [u] = await this.db.select().from(usuarios).where(eq(usuarios.id, usuarioId)).limit(1);
    if (!u) throw new BadRequestException('Usuario inexistente.');
    if (!u.activo) throw new BadRequestException(`${u.nombre} está dado de baja: no se le puede pasar el ticket.`);
    await this.db.update(ventas).set({ usuarioId }).where(eq(ventas.id, id));
    return this.get(id);
  }

  /**
   * Descarta un borrador. No dejó rastro en stock ni en numeración.
   *
   * Solo el de la propia sucursal: es un `delete` real, y un loop sobre los ids
   * que devuelve `GET /ventas?estado=borrador` limpiaba los tickets abiertos de
   * todas las cajas en el momento de más gente.
   */
  /**
   * EL CANDADO DEL COBRO POR QR (0126). Con el monto ya en el QR de la caja,
   * el ticket no se edita, no se cobra por otro lado y no se descarta: el
   * cliente puede estar pagando en ese momento, y el pago tiene que encontrar
   * su venta tal cual se la mandó. Se destraba cuando el cobro se paga, se
   * cancela o vence.
   */
  private async sinCobroQrVivo(id: number, opciones: OpcionesVenta) {
    if (opciones.desdeMercadoPago) return;
    const [vivo] = await this.db.select({ id: mpCobros.id, estado: mpCobros.estado }).from(mpCobros)
      .where(and(eq(mpCobros.ventaId, id), inArray(mpCobros.estado, ['esperando', 'procesando', 'error']))).limit(1);
    if (vivo) {
      throw new BadRequestException(vivo.estado === 'error'
        ? 'Este ticket ya se cobró por QR de Mercado Pago y la venta quedó sin cerrar: resolvelo desde el cobro (Reintentar) antes de tocarlo. Cobrarlo de nuevo le cobraría dos veces al cliente.'
        : 'Este ticket tiene un cobro por QR de Mercado Pago en curso: esperá a que el cliente pague o cancelá el cobro primero.');
    }
  }

  async descartar(id: number, opciones: OpcionesVenta = {}) {
    const borrador = await this.exigirBorrador(id);
    if (opciones.soloSuSucursal && borrador.sucursalId !== opciones.soloSuSucursal) {
      throw new ForbiddenException('Ese ticket es de otra sucursal.');
    }
    await this.sinCobroQrVivo(id, opciones);
    await this.db.delete(ventas).where(eq(ventas.id, id));
    return { ok: true };
  }

  /**
   * ANULACIÓN — la operación más delicada del módulo.
   *
   * Devuelve la mercadería al stock y saca la venta del arqueo: el turno deja de
   * esperar esa plata. En una venta al contado eso es exactamente la forma de
   * tapar un faltante — a las 10 se vende $50.000 en efectivo, a las 19:55 se
   * anula, el esperado baja $50.000, el stock vuelve (así que el inventario
   * también cuadra) y el cierre da diferencia 0. Por eso:
   *
   *  - pide el permiso `devoluciones` (en el controller);
   *  - guarda QUIÉN, CUÁNDO y POR QUÉ (0059), y el usuario llega hasta el
   *    movimiento de reingreso de stock — antes el controller no lo pasaba y el
   *    movimiento quedaba sin autor, que es justo lo que se necesita para
   *    investigar esto;
   *  - NO se puede anular contra un turno ya cerrado: ese arqueo está firmado.
   *    Una venta de un turno cerrado se corrige con nota de crédito, que deja el
   *    dinero donde está y registra el ajuste aparte.
   *
   * Se sigue bloqueando si hay una cobranza imputada: primero se anula la
   * cobranza, si no el saldo del cliente queda inconsistente.
   */
  async anular(id: number, motivo: string, usuarioId?: number, opciones: OpcionesVenta = {}) {
    const v = await this.get(id);
    if (v.estado === 'anulada') throw new BadRequestException('La venta ya está anulada.');
    if (v.estado === 'borrador') throw new BadRequestException('Es una venta abierta: descartala en vez de anularla.');
    /*
     * UN COMPROBANTE CON CAE NO SE ANULA. NUNCA.
     *
     * Existe para ARCA: está en su base, en el libro de IVA y en Mis
     * Comprobantes, y borrarlo de acá no lo borra de allá. Lo único que hace
     * es que los dos sistemas dejen de coincidir — y el que no coincide es el
     * nuestro. La corrección de un comprobante emitido es una NOTA DE CRÉDITO,
     * que es otro comprobante y también se declara.
     *
     * Este candado faltaba: hasta ahora anular una factura con CAE la marcaba
     * anulada y le devolvía el stock sin decir una palabra.
     */
    if (v.cae) {
      throw new BadRequestException(
        `Esta venta tiene CAE de ARCA (${v.cae}) y no se puede anular: el comprobante existe para ellos `
        + 'y borrarlo acá solo haría que los dos sistemas dejen de coincidir. '
        + 'Corregila con una NOTA DE CRÉDITO.',
      );
    }
    if (esNotaCredito(v.tipo)) {
      throw new BadRequestException('Una nota de crédito no se anula: si está mal, se corrige con una nota de débito.');
    }
    if (v.cobrado > 0.009) throw new BadRequestException('Tiene cobranzas imputadas. Anulá primero la cobranza.');
    if (opciones.soloSuSucursal && v.sucursalId !== opciones.soloSuSucursal) {
      throw new ForbiddenException('Esa venta es de otra sucursal.');
    }
    this.exigirSinDevoluciones(v.notas, v.acreditable);
    const razon = (motivo ?? '').trim();
    if (!razon) throw new BadRequestException('Indicá por qué se anula la venta.');

    if (v.cajaSesionId) {
      const turno = await this.caja.getOpcional(v.cajaSesionId);
      if (turno && turno.estado === 'cerrada' && !opciones.esJefe) {
        throw new BadRequestException(
          'El turno de caja de esa venta ya está cerrado: su arqueo quedó firmado. '
          + 'Corregila con una nota de crédito en vez de anularla.',
        );
      }
    }

    await this.db.transaction(async (tx) => {
      /*
       * MISMO CANDADO QUE LOS TRES CAMINOS DE EMISIÓN, y por partida doble.
       *
       * (1) LA VENTA. Anular DEVUELVE STOCK, y el chequeo de "ya está anulada"
       *     corría afuera: dos pedidos en paralelo —el botón apretado dos
       *     veces, la conexión que se cortó y se reintentó— pasaban los dos y
       *     **la mercadería volvía dos veces al depósito**. Es el mismo agujero
       *     que `confirmar`, al revés: allá el stock salía de más, acá entraba.
       *
       * (2) EL TURNO. El chequeo de "su arqueo ya está firmado" también corría
       *     afuera. Si el cierre entra en el medio, la anulación cae en un
       *     turno recién cerrado cuyo `sistemaEfectivo` YA se calculó contando
       *     esta venta: el arqueo queda mal y congelado, que es justo lo que
       *     ese chequeo existe para impedir.
       *
       * Orden de candados igual que en `confirmar` y `notaCredito`: venta y
       * después turno.
       */
      const fresca = await this.bloquearVenta(tx, id);
      if (fresca.estado === 'anulada') {
        throw new BadRequestException('Esta venta ya se anuló recién desde otra pantalla.');
      }
      /* Otra vez, con la venta tomada: `notaCredito` toma el mismo candado, así
       * que una devolución que entró en el medio ya está a la vista acá. */
      const ahora = await this.acreditado(id, tx);
      this.exigirSinDevoluciones(ahora.notas, money(Number(fresca.total) - ahora.total));
      if (v.cajaSesionId && !opciones.esJefe) {
        const [sesion] = await tx.select().from(cajaSesiones)
          .where(eq(cajaSesiones.id, v.cajaSesionId)).limit(1).for('update');
        if (sesion && sesion.estado !== 'abierta') {
          throw new BadRequestException(
            'El turno de caja de esa venta se cerró recién y su arqueo quedó firmado contando esta venta. '
            + 'Corregila con una nota de crédito en vez de anularla.',
          );
        }
      }
      // Sus transferencias a proveedor (0095) mueren con ella — o la frenan.
      await this.ctasDisp.anularDeVenta(tx, id, razon);
      /* Y el vuelto en efectivo de sus transferencias (0258): su egreso deja de
       * sumar en el arqueo, igual que deja de sumar el efectivo que cobró. */
      await tx.update(cajaMovimientos).set({
        anuladoEn: new Date(), anuladoPor: usuarioId ?? null, anuladoMotivo: `Anulado con su venta: ${razon}`.slice(0, 300),
      }).where(and(
        isNull(cajaMovimientos.anuladoEn),
        inArray(cajaMovimientos.ventaPagoId, tx.select({ id: ventaPagos.id }).from(ventaPagos).where(eq(ventaPagos.ventaId, id))),
      ));
      /* Y sus incidencias por vender sin stock (0096): la anulación devuelve el
       * stock, así que el negativo que denunciaban dejó de existir. Dejarlas
       * abiertas sería un pendiente falso — y un pendiente falso es lo que
       * enseña a ignorar la lista. */
      await this.inv.cerrarIncidenciasDeVenta(tx, id, razon);
      await tx.update(ventas).set({
        estado: 'anulada',
        anuladoPor: usuarioId ?? null,
        anuladoEn: new Date(),
        anuladoMotivo: razon,
      }).where(eq(ventas.id, id));
      if (v.sucursalId) {
        await this.inv.reingresarStockItems(tx, {
          sucursalId: v.sucursalId,
          usuarioId,
          descripcion: `Anulación venta ${v.puntoVenta}-${String(v.numero ?? 0).padStart(8, '0')}: ${razon}`,
          items: v.items,
        });
      }
    });
    return this.get(id);
  }

  /**
   * UNA VENTA CON DEVOLUCIONES NO SE ANULA (26/9/2026).
   *
   * Anular deshace la venta ENTERA: devuelve todos los renglones al stock y
   * saca todo su efectivo del arqueo. Pero lo que ya volvió por una devolución
   * ya reingresó al stock y ya salió del cajón (su egreso sigue en el turno):
   * anular encima lo contaba dos veces. Vendés 5, devolvés 2 y anulás: el stock
   * ganaba 2 unidades que no existen y el arqueo esperaba menos plata de la que
   * hay — una diferencia que alguien se puede llevar sin que el cierre la vea.
   *
   * Lo que queda se deshace con OTRA devolución por el resto, que ya descuenta
   * lo devuelto renglón por renglón. Mismo criterio que Compras: una factura con
   * una nota viva no se anula.
   */
  private exigirSinDevoluciones(notas: any[] | undefined, acreditable: number) {
    if (!notas?.length) return;
    const nros = notas.map((n: any) => `${n.puntoVenta}-${String(n.numero ?? 0).padStart(8, '0')}`).join(', ');
    throw new BadRequestException(
      acreditable > 0.009
        ? `Esta venta ya tiene ${notas.length > 1 ? 'devoluciones' : 'una devolución'} (${nros}): anularla devolvería otra vez `
          + 'lo que ya volvió al stock y a la caja. Para deshacer lo que queda, hacé una Devolución por el resto.'
        : `Esta venta ya se devolvió entera (${nros}): no queda nada para anular.`,
    );
  }

  /**
   * Snapshot del módulo Ventas: SOLO catálogos chicos. Deliberadamente no trae
   * ventas ni cobranzas (crecen sin techo) — esas se piden paginadas por panel.
   */
  async bootstrap(sesion?: Sesion) {
    await this.cli.consumidorFinal(); // garantiza el cliente genérico
    const [cls, cfg, sucs, usrsRaw, rolesCat, asignaciones, cat, marcasCat] = await Promise.all([
      this.db.select().from(clientes).orderBy(clientes.nombre),
      this.cfg.get('ventas'),
      this.db.select().from(sucursales).orderBy(sucursales.nombre),
      this.db.select().from(usuarios).orderBy(usuarios.nombre),
      this.db.select().from(roles),
      this.db.select().from(clienteListas),
      this.listas.catalogo(),
      // Las marcas del catálogo, para cargar una regla eligiéndola de la lista.
      this.db.select({ id: marcas.id, nombre: marcas.nombre })
        .from(marcas).where(eq(marcas.activa, true)).orderBy(marcas.nombre),
    ]);
    /*
     * Usuarios SIN hash y con su rol resuelto. LOS PERMISOS VAN SOLO DEL PROPIO
     * USUARIO: antes viajaba el array completo de cada empleado, o sea el mapa de
     * quién puede qué en toda la empresa —quién tiene `precio_manual`, quién
     * `diferencias`— servido a cualquier sesión que abriera cualquier pantalla de
     * Ventas. Eso es el mapa de a quién apuntar.
     *
     * No rompe nada, y está verificado: los dos lugares que leen `permisos`
     * (`PosPanel` y `PresupuestosPanel`) buscan SU PROPIO usuario en la lista. El
     * resto solo necesita el nombre para los selectores.
     */
    const rolDe = new Map(rolesCat.map((r) => [r.id, r]));
    const usrs = usrsRaw.map((u) => {
      const r = rolDe.get(u.rolId);
      const esYo = u.id === sesion?.usuarioId;
      return {
        id: u.id, nombre: u.nombre, activo: u.activo, rolId: u.rolId,
        rolClave: r?.clave ?? '', rolNombre: r?.nombre ?? '',
        permisos: esYo ? conPermisosBase(r?.permisos, r?.clave ?? '') : [],
        /* El tope de descuento a mano (0147): de todos, porque el relevo de caja firma con el suyo. */
        descuentoManualMax: Number(u.descuentoManualMax) || 0,
      };
    });
    // Las listas predeterminadas de cada cliente en UNA consulta, no una por
    // cliente: el POS las necesita para cotizar y cambia de cliente en vivo.
    return {
      clientes: cls.map((c) => ({
        ...c,
        listas: asignaciones.filter((a) => a.clienteId === c.id).map((a) => a.listaId),
      })),
      config: cfg,
      /* Para elegir, solo las activas (0143); las desactivadas aparte, por el nombre en el historial. */
      sucursales: sucs.filter((x: any) => x.activa !== false),
      sucursalesInactivas: sucs.filter((x: any) => x.activa === false).map((x: any) => ({ id: x.id, nombre: x.nombre })),
      usuarios: usrs,
      listasCatalogo: cat,
      marcas: marcasCat,
    };
  }
}

/**
 * VENTAS — el mostrador.
 *
 * `ventas.pos` de base (es la pantalla desde donde se hace todo esto), y llaves
 * propias donde la acción no es "vender": el listado es su propia sección y
 * anular es la acción `devoluciones`.
 *
 * Todo lo que decide QUIÉN y DÓNDE sale de `@Auth()` y viaja en `OpcionesVenta`.
 * El `usuarioId` del body ya lo pone el `AutorInterceptor` global.
 */
@Controller('ventas')
@Permiso('ventas.pos')
export class VentasController {
  constructor(private readonly svc: VentasService) {}

  /**
   * Lo que el servidor resolvió de la sesión. Un solo lugar para los 6
   * escritores, así ninguno puede quedarse con una regla distinta.
   *
   * `sucursalPedida` es el `sucursalId` del body: una PISTA que solo se respeta
   * si quien llama es un jefe.
   */
  private opciones(sesion: Sesion, sucursalPedida?: number): OpcionesVenta {
    const jefe = esJefe(sesion);
    return {
      sucursalSesion: sucursalDeOperacion(sesion, sucursalPedida),
      // El jefe cruza sucursales (corrige la carga de otro mostrador); el cajero
      // solo toca lo suyo. `undefined` = sin restricción.
      soloSuSucursal: jefe ? undefined : sesion.sucursalId,
      // La llave que pasa el tope de descuento a mano del usuario (0147)
      // y `overrideListaRequiereAdmin`, validados acá del lado del servidor.
      puedePisarPrecio: tienePermiso(sesion.permisos, ['precio_manual']),
      // El cargo a mano libre (6/11/2026): sin esto, solo Envío y Bolsa al 21 %.
      puedeCargoExtra: tienePermiso(sesion.permisos, ['cargo_extra']),
      esJefe: jefe,
    };
  }

  /*
   * El BOOTSTRAP lo pide el shell del módulo antes de saber en qué panel va a
   * entrar, así que lo abre cualquier sección de Ventas: si pidiera `ventas.pos`,
   * un rol que solo administra clientes no podría entrar a su propia pantalla.
   */
  @Get('bootstrap') @Permiso(...SECCIONES_VENTAS)
  bootstrap(@Auth() sesion: Sesion) { return this.svc.bootstrap(sesion); }

  @Get('catalogo')
  catalogo(@Query('sucursalId', ParseIntPipe) sucursalId: number) {
    return this.svc.catalogo(sucursalId);
  }

  @Get('cuenta/:clienteId')
  cuenta(@Param('clienteId', ParseIntPipe) clienteId: number) { return this.svc.cuenta(clienteId); }

  /** El banner de cuentas vencidas: lo ve administración (admin y superadmin), esté en la pantalla que esté. */
  @Get('cuentas-vencidas') @CualquierUsuario()
  cuentasVencidas(@Auth() sesion: Sesion) {
    if (!esJefe(sesion)) throw new ForbiddenException('Las cuentas vencidas las ve administración.');
    return this.svc.cuentasVencidas();
  }

  /**
   * El listado de la pantalla Ventas: filtros + paginado + totales del filtro.
   *
   * LA SUCURSAL LA MANDA LA SESIÓN, no el query. El candado del cajero estaba
   * solo en React (`sucursalFija`): sin `?sucursalId=`, esta consulta devolvía las
   * ventas de las cinco sucursales con cliente, cajero, medios de pago y el
   * bloque de totales del período. La facturación del negocio en una URL.
   */
  /* VENTAS › NOTAS DE CRÉDITO (19/11/2026): todas, con lo que hizo cada una
   * (`notas-credito.ts`). Misma llave y mismo recorte que el listado: el que no
   * es jefe ve las de su sucursal y sin totales. */
  @Get('notas-credito')
  @Permiso('ventas.listado')
  async notasCredito(
    @Auth() sesion: Sesion,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('sucursalId') sucursalId?: string,
    @Query('clase') clase?: string,
    @Query('arca') arca?: string,
    @Query('plata') plata?: string,
    @Query('q') q?: string,
    @Query('offset') offset?: string,
    @Query('limit') limit?: string,
  ) {
    const fecha = (v?: string) => {
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new BadRequestException(`Fecha inválida: ${v}`);
      return v || undefined;
    };
    const uno = <T extends string>(v: string | undefined, validos: readonly T[], campo: string): T | undefined => {
      if (!v) return undefined;
      if (!validos.includes(v as T)) throw new BadRequestException(`${campo} inválido: ${v}`);
      return v as T;
    };
    const jefe = esJefe(sesion);
    const r = await listarNotasCredito(this.svc.baseDeDatos, {
      desde: fecha(desde), hasta: fecha(hasta), q,
      sucursalId: jefe ? (Number(sucursalId) || undefined) : sesion.sucursalId,
      clase: uno(clase, ['fiscal', 'devolucion'] as const, 'Clase'),
      arca: uno(arca, ['cae', 'pendiente', 'interna'] as const, 'ARCA'),
      plata: uno(plata, ['efectivo', 'ctacte', 'medio', 'cambio'] as const, 'Plata'),
      offset: Number(offset) || 0, limit: Number(limit) || 50,
    });
    return jefe ? r : { ...r, totales: { cantidad: r.totales.cantidad } };
  }

  /** Los cambios sin terminar del local (0236): el punto de venta los muestra arriba del ticket. */
  @Get('cambios-pendientes')
  @Permiso('ventas.pos')
  cambiosPendientes(@Auth() sesion: Sesion, @Query('sucursalId') sucursalId?: string) {
    const suc = this.opciones(sesion, Number(sucursalId) || undefined).sucursalSesion;
    return suc ? this.svc.cambiosPendientes(suc) : [];
  }

  @Get('listado')
  @Permiso('ventas.listado')
  async listado(
    @Auth() sesion: Sesion,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('sucursalId') sucursalId?: string,
    @Query('usuarioId') usuarioId?: string,
    @Query('clienteId') clienteId?: string,
    @Query('cajaSesionId') cajaSesionId?: string,
    @Query('estado') estado?: string,
    @Query('medioPago') medioPago?: string,
    @Query('origen') origen?: string,
    @Query('conOferta') conOferta?: string,
    @Query('sinFacturar') sinFacturar?: string,
    @Query('offline') offline?: string,
    @Query('q') q?: string,
    @Query('offset') offset?: string,
    @Query('limit') limit?: string,
  ) {
    const num = (v?: string) => (v ? Number(v) : undefined);
    /* Los enums se validan ACÁ: un `?estado=abc` llegaba a Postgres como valor
     * de enum inválido y salía un 500 donde corresponde un 400 (misma lección
     * que el `?desde=abc` de los pagos). */
    const uno = (v: string | undefined, validos: readonly string[], campo: string) => {
      if (!v) return undefined;
      if (!validos.includes(v)) throw new BadRequestException(`${campo} inválido: ${v}`);
      return v;
    };
    /* Las ESTADÍSTICAS (tickets, vendido, medios, facturado, por lista) son de
     * administración (3/10/2026, pedido del dueño): al que no es jefe le llega
     * la lista de sus ventas, sin el bloque de totales. */
    const r = await this.svc.listado({
      desde, hasta, q,
      estado: uno(estado, ['borrador', 'confirmada', 'anulada', 'pendiente_cae'], 'Estado'),
      medioPago: uno(medioPago, [...MEDIOS_COBRO, 'qr_mp'], 'Medio de pago'),
      origen: uno(origen, ['pos', 'presupuesto', 'tienda', 'minorista', 'mayorista'], 'Origen'),
      sucursalId: esJefe(sesion) ? num(sucursalId) : sesion.sucursalId,
      usuarioId: num(usuarioId),
      clienteId: num(clienteId), cajaSesionId: num(cajaSesionId),
      conOferta: conOferta === 'true',
      sinFacturar: sinFacturar === 'true',
      offline: uno(offline, ['todas', 'revisar'], 'Filtro offline'),
      offset: num(offset), limit: num(limit),
      verRentabilidad: tienePermiso(sesion.permisos, ['precios', 'compras.productos']),
    });
    if (esJefe(sesion)) return r;
    /* Al que no es jefe: sin totales, y del QR de Mercado Pago solo con qué pagó (sin comisión ni neto). */
    const filas = (r.filas ?? []).map((f: any) => ({
      ...f,
      medios: (f.medios ?? []).map((m: any) => (m.mp ? { ...m, mp: { tipo: m.mp.tipo, cuotas: m.mp.cuotas } } : m)),
    }));
    return { ...r, filas, totales: null };
  }

  @Get()
  @Permiso('ventas.pos', 'ventas.listado')
  list(
    @Auth() sesion: Sesion,
    @Query('clienteId') clienteId?: string,
    @Query('sucursalId') sucursalId?: string,
    @Query('estado') estado?: string,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('limit') limit?: string,
    @Query('incluirItems') incluirItems?: string,
    @Query('incluirPagos') incluirPagos?: string,
  ) {
    /* El enum se valida ACÁ también: `?estado=xyz` entraba crudo a Postgres y
     * salía un 500 donde corresponde un 400. `listado` ya lo hacía; este método
     * era el que faltaba de los dos. */
    if (estado && !['borrador', 'confirmada', 'anulada', 'pendiente_cae'].includes(estado)) {
      throw new BadRequestException(`Estado inválido: ${estado}`);
    }
    return this.svc.list({
      clienteId: clienteId ? Number(clienteId) : undefined,
      // Misma regla que el listado: el cajero ve la suya y nada más.
      sucursalId: esJefe(sesion) ? (sucursalId ? Number(sucursalId) : undefined) : sesion.sucursalId,
      estado, desde, hasta,
      limit: limit ? Number(limit) : undefined,
      incluirItems: incluirItems === 'true',
      incluirPagos: incluirPagos === 'true',
    });
  }

  @Get(':id') @Permiso('ventas.pos', 'ventas.listado', 'ventas.cobranzas')
  get(@Param('id', ParseIntPipe) id: number) { return this.svc.get(id); }

  /*
   * VER EL PUNTO DE VENTA Y COBRAR SON DOS PERMISOS, y la API los confundía.
   *
   * `ventas.pos` es la clave de la PANTALLA y es la de la clase; `ventas` es la
   * ACCIÓN de cobrar, existe en el catálogo desde siempre y **no se exigía en
   * ningún endpoint** — el único lugar que la respetaba era un botón de otra
   * pantalla. O sea que un rol "Consulta de mostrador", creado para que vean
   * precios y stock, podía armar un ticket, confirmarlo, descontar stock y
   * meterle el efectivo al turno del cajero.
   *
   * Va sola y no junto a `ventas.pos`: las claves de un mismo `@Permiso` se
   * evalúan con O, así que ponerlas juntas lo dejaría igual que antes.
   * Verificado antes de aplicarlo: los cinco roles que hoy ven el POS ya tienen
   * la acción, así que a nadie se le corta el cobro.
   */
  @Post()
  @Permiso('ventas')
  create(@Body() dto: CreateVentaDto, @Auth() sesion: Sesion) {
    return this.svc.create(dto, this.opciones(sesion, dto.sucursalId));
  }

  /** Subir una venta hecha sin internet (0273). Repetirlo devuelve la misma venta. */
  @Post('sin-internet')
  @Permiso('ventas')
  sinInternet(@Body() dto: VentaSinInternetDto, @Auth() sesion: Sesion) {
    return this.svc.registrarSinInternet(dto, sesion, this.opciones(sesion, dto.sucursalId));
  }

  @Put(':id')
  @Permiso('ventas')
  actualizar(@Param('id', ParseIntPipe) id: number, @Body() dto: CreateVentaDto, @Auth() sesion: Sesion) {
    return this.svc.actualizar(id, dto, this.opciones(sesion, dto.sucursalId));
  }

  @Post(':id/confirmar')
  @Permiso('ventas')
  confirmar(@Param('id', ParseIntPipe) id: number, @Body() dto: ConfirmarVentaDto, @Auth() sesion: Sesion) {
    return this.svc.confirmar(id, dto, this.opciones(sesion));
  }

  @Post(':id/delegar')
  @Permiso('ventas')
  delegar(@Param('id', ParseIntPipe) id: number, @Body() dto: DelegarVentaDto, @Auth() sesion: Sesion) {
    return this.svc.delegar(id, dto.paraUsuarioId, this.opciones(sesion));
  }

  /**
   * FACTURAR UNA VENTA PENDIENTE (0073): el botón de la pestaña Sin facturar.
   * No toca plata ni stock — solo emite el comprobante fiscal que ARCA no dio
   * al cobrar. Reintentar es inocuo: si ARCA sigue caído, la venta queda como
   * estaba.
   *
   * DOS PERMISOS porque el botón vive en dos lados: la pestaña Sin facturar
   * del listado, y el panel de diagnóstico de ARCA (Ventas › Configuración),
   * que es adonde va el que acaba de destrabar la conexión y quiere emitir lo
   * que se acumuló. Quien administra la facturación tiene que poder reintentar
   * sin pedirle permiso de listado a nadie.
   */
  /** «¿Agregarlo como cliente?» tras facturar a un CUIT (0125). Llave de crear clientes (el cajero la tiene). */
  @Post(':id/agregar-cliente')
  @Permiso('ventas.clientes')
  agregarCliente(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.svc.agregarCompradorComoCliente(id, this.opciones(sesion));
  }

  @Post(':id/facturar')
  @Permiso('ventas.listado', 'ventas.configuracion')
  facturar(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.svc.facturarAhora(id, this.opciones(sesion));
  }

  /*
   * `devoluciones` y no `ventas.pos`: anular le saca el efectivo al arqueo del
   * turno, así que es la acción con la que se tapa un faltante. El usuario que
   * queda en `anuladoPor` es el de la sesión — el body no puede mentirlo.
   */
  @Post(':id/anular')
  @Permiso('devoluciones')
  anular(@Param('id', ParseIntPipe) id: number, @Body() dto: AnularVentaDto, @Auth() sesion: Sesion) {
    return this.svc.anular(id, dto.motivo, sesion.usuarioId, this.opciones(sesion));
  }

  /**
   * NOTA DE CRÉDITO (0076): la única forma de deshacer una factura con CAE.
   *
   * PERMISO PROPIO, Y NO EL DE ANULAR (0080). Tenía `devoluciones`, que **el
   * cajero tiene**, así que el candado de "solo administración emite notas de
   * crédito" existía únicamente en el navegador: un POST lo salteaba. No son la
   * misma decisión de negocio aunque se parezcan — anular es deshacer un
   * comprobante NUESTRO que nunca salió a ARCA; la nota de crédito emite un
   * comprobante FISCAL, saca plata del cajón, borra la deuda del cliente y da
   * vuelta el débito fiscal. Decisión del dueño: solo el administrador.
   *
   * El usuario sale de la sesión: el body no puede firmar por otro.
   */
  @Post(':id/nota-credito')
  @Permiso('nota_credito')
  notaCredito(@Param('id', ParseIntPipe) id: number, @Body() dto: NotaCreditoDto, @Auth() sesion: Sesion) {
    return this.svc.notaCredito(id, { ...dto, usuarioId: sesion.usuarioId }, this.opciones(sesion));
  }

  /**
   * DEVOLUCIÓN DE UN TICKET, total o parcial. Es el mismo circuito que la nota
   * de crédito (mismo DTO, mismos topes, mismos candados) por otra puerta:
   * pide `devoluciones` —la llave del cajero, la misma que anular— y el
   * servicio solo la deja pasar para tickets. Con `desdeTicket` es el
   * servidor el que decide, no el navegador.
   */
  @Post(':id/devolucion')
  @Permiso('devoluciones')
  devolucion(@Param('id', ParseIntPipe) id: number, @Body() dto: NotaCreditoDto, @Auth() sesion: Sesion) {
    return this.svc.notaCredito(
      id,
      { ...dto, usuarioId: sesion.usuarioId },
      { ...this.opciones(sesion), desdeTicket: true },
    );
  }

  /** Devolver lo que le queda a un cambio: en efectivo del turno o por el mismo medio (0236). */
  @Post(':id/cambio/devolver')
  @Permiso('devoluciones', 'nota_credito')
  devolverCambio(@Param('id', ParseIntPipe) id: number, @Body() dto: DevolverCambioDto, @Auth() sesion: Sesion) {
    return this.svc.devolverCambio(id, dto.como, sesion.usuarioId ?? null, this.opciones(sesion));
  }

  @Delete(':id')
  @Permiso('ventas')
  descartar(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.svc.descartar(id, this.opciones(sesion));
  }
}

/* ==================================================================== *
 * DESCUENTOS CON NOMBRE — el ABM
 * ==================================================================== */

/**
 * `vence` viaja como 'AAAA-MM-DD' y se guarda como el instante FINAL de ese día
 * en hora argentina.
 *
 * Es la trampa que ya mordió dos veces a este proyecto y por eso está escrita
 * acá: `new Date('2026-08-12')` es medianoche UTC, que en UTC−3 es el 11 a las
 * 21:00. Guardado así, un descuento "hasta el 12" se moría el 11 a la tarde.
 * Como el dueño pidió que valga TODO el día, se guarda el 12 a las 23:59:59.999
 * de −03 — y de paso comparar contra `now()` alcanza, sin sumar días en cada
 * consulta.
 */
const FIN_DEL_DIA_AR = 'T23:59:59.999-03:00';
/*
 * LA CADENA VACÍA ESTÁ PERMITIDA, y no es un descuido.
 *
 * `@IsOptional()` de class-validator solo perdona `null` y `undefined`: un `''`
 * sí se valida y rebota. Y `''` es exactamente lo que manda un formulario con
 * el campo en blanco, que además es el caso MÁS COMÚN (un descuento sin
 * vencimiento y sin medio de pago exigido).
 *
 * Sin este `^$`, crear el descuento más simple de todos fallaba con "El
 * vencimiento va como AAAA-MM-DD" sobre un campo que el usuario nunca tocó.
 * Y en `editar`, la cadena vacía tiene un significado propio: BORRA el
 * vencimiento. Así que tiene que llegar, no ser rechazada.
 */
const SOLO_FECHA = /^$|^\d{4}-\d{2}-\d{2}$/;

/** Los días del descuento, como los de una oferta: los siete (o ninguno mandado) = vacío, «todos los días». */
const diasDe = (v?: string | null): string => {
  const m = String(v ?? '').trim();
  if (m === '0000000') throw new BadRequestException('Elegí al menos un día para el descuento.');
  return m === '1111111' ? '' : m;
};

const vencimientoDe = (v?: string | null): Date | null => {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const d = new Date(`${s.slice(0, 10)}${FIN_DEL_DIA_AR}`);
  return Number.isNaN(d.getTime()) ? null : d;
};

class DescuentoDto {
  @IsOptional() @IsString() @MaxLength(60) nombre?: string;
  /* Tope 100: un descuento mayor regala el producto y encima da precio
   * negativo. El 0 se permite para poder dejarlo "en pausa" sin borrarlo. */
  @IsOptional() @IsNumber() @Min(0) @Max(100) porcentaje?: number;
  @IsOptional() @IsString() @Matches(SOLO_FECHA, { message: 'El vencimiento va como AAAA-MM-DD.' }) vence?: string;
  /** Lunes → domingo, '1' = vale ese día; vacío = todos los días (igual que las ofertas). */
  @IsOptional() @IsString() @Matches(/^$|^[01]{7}$/, { message: 'Los días van como siete 0 y 1, de lunes a domingo.' }) dias?: string;
  /** 0208: con qué se puede pagar; vacío = cualquier forma. Manda sobre `medioPago`. */
  @IsOptional() @IsArray() @ArrayMaxSize(MEDIOS.length) @IsIn(MEDIOS as unknown as string[], { each: true }) mediosPago?: string[];
  /** El de antes (un solo medio): lo sigue mandando el ERP viejo durante el deploy. */
  @IsOptional() @IsIn(['', ...MEDIOS] as unknown as string[]) medioPago?: string;
  @IsOptional() @IsInt() listaId?: number;
  /** Ausente o null = TODAS las sucursales. */
  @IsOptional() @IsInt() sucursalId?: number;
  @IsOptional() requiereAdmin?: boolean;
  @IsOptional() activo?: boolean;
  /** 0149: el % pagando TODO en efectivo. Crea o edita su pareja «(efectivo)»; null o 0 la saca. */
  @IsOptional() @IsNumber() @Min(0) @Max(100) porcentajeEfectivo?: number | null;
}

const pct2 = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;

/** Los medios pedidos en el body (0208), o undefined si no vino ninguno de los dos campos. */
const mediosDelDto = (dto: DescuentoDto): string[] | undefined => {
  if (dto.mediosPago !== undefined) return normalizarMedios(dto.mediosPago ?? []);
  if (dto.medioPago !== undefined) return dto.medioPago ? [dto.medioPago] : [];
  return undefined;
};
/**
 * Las dos columnas a partir de la lista: `medios_pago` manda y `medio_pago`
 * (sin uso desde 0208) se escribe solo si hay UN medio, para el contenedor
 * viejo durante el deploy. Con varios queda nula: el viejo no lo limitaría,
 * y es solo el rato del cambio de contenedor.
 */
const columnasMedios = (medios: string[]) => ({
  mediosPago: medios.join(','),
  medioPago: (medios.length === 1 ? medios[0] : null) as any,
});
/** El nombre de la pareja en efectivo: es el que ve la cajera en el desplegable. */
const nombreEfectivo = (nombre: string) => `${nombre} (efectivo)`;

/*
 * UN DESCUENTO CON DOS PORCENTAJES (0149, 8/10/2026, pedido del dueño): el
 * general y uno mayor pagando en efectivo. El de efectivo es OTRO descuento,
 * «solo con Efectivo» y enlazado por `efectivoDeId`, que copia todo lo demás
 * del general (lista, sucursal, vencimiento, días, quién lo aplica, activo). Así lo
 * controlan las reglas que ya existen —pago íntegro con ese medio, uno por
 * lista— sin una cuenta nueva de plata, y la caja puede pasar de uno al otro.
 * Se maneja SOLO desde el general: la pareja no se edita ni se borra sola.
 */
@Injectable()
export class DescuentosService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  list() {
    return this.db.select().from(descuentos).orderBy(desc(descuentos.activo), descuentos.nombre);
  }

  private async nombreLibre(nombre: string, excluir: number[] = []) {
    const conds: any[] = [eq(descuentos.nombre, nombre)];
    if (excluir.length) conds.push(notInArray(descuentos.id, excluir));
    const [ya] = await this.db.select({ id: descuentos.id }).from(descuentos).where(and(...conds)).limit(1);
    if (ya) throw new BadRequestException(`Ya existe un descuento llamado "${nombre}".`);
  }

  /** El % en efectivo pedido (0 = sin pareja), validado contra el general. */
  private porcentajeEfectivo(pe: number, porcentaje: number, mediosPago: string) {
    if (!pe) return 0;
    if (mediosPago) {
      throw new BadRequestException('El % en efectivo es para un descuento de cualquier forma de pago: este ya pide un medio.');
    }
    if (pe <= porcentaje) {
      throw new BadRequestException(
        `El % pagando en efectivo (${pe}%) tiene que ser mayor que el general (${porcentaje}%): si es igual o menor, no hace falta.`,
      );
    }
    return pe;
  }

  private pareja(id: number) {
    return this.db.select().from(descuentos).where(eq(descuentos.efectivoDeId, id)).limit(1).then((r) => r[0]);
  }

  /** La pareja de antes que quedó suelta al sacarle el % (ya se había usado): se vuelve a enlazar. */
  private suelta(nombre: string) {
    return this.db.select().from(descuentos)
      .where(and(eq(descuentos.nombre, nombreEfectivo(nombre)), sql`${descuentos.efectivoDeId} is null`, eq(descuentos.mediosPago, 'efectivo')))
      .limit(1).then((r) => r[0]);
  }

  private async usos(ids: number[]) {
    const [u] = await this.db.select({ n: sql<number>`count(*)::int` }).from(ventaItems)
      .where(inArray(ventaItems.descuentoId, ids));
    return Number(u?.n) || 0;
  }

  private async validar(dto: DescuentoDto, id?: number) {
    const nombre = (dto.nombre ?? '').trim();
    if (!nombre) throw new BadRequestException('Poné un nombre para el descuento (es el que ve la cajera).');
    await this.nombreLibre(nombre, id ? [id] : []);

    /*
     * LA LISTA ES OBLIGATORIA y no tiene default. Es la identidad del
     * descuento: sin ella no se sabe sobre qué renglones cae, y un descuento
     * "de todas las listas" rompería la regla de uno por lista.
     */
    const listaId = Number(dto.listaId) || 0;
    if (!listaId) throw new BadRequestException('Elegí a qué lista de precios se aplica el descuento.');
    const [l] = await this.db.select({ id: listasVenta.id }).from(listasVenta)
      .where(eq(listasVenta.id, listaId)).limit(1);
    if (!l) throw new BadRequestException('Esa lista de precios no existe.');

    if (dto.sucursalId != null) {
      const [s] = await this.db.select({ id: sucursales.id }).from(sucursales)
        .where(eq(sucursales.id, Number(dto.sucursalId))).limit(1);
      if (!s) throw new BadRequestException('Esa sucursal no existe.');
    }
    return { nombre, listaId };
  }

  async crear(dto: DescuentoDto) {
    const { nombre, listaId } = await this.validar(dto);
    const campos = {
      nombre,
      porcentaje: pct2(dto.porcentaje),
      vence: vencimientoDe(dto.vence),
      dias: diasDe(dto.dias),
      ...columnasMedios(mediosDelDto(dto) ?? []),
      listaId,
      sucursalId: dto.sucursalId ?? null,
      requiereAdmin: !!dto.requiereAdmin,
      activo: dto.activo !== false,
    };
    const pe = this.porcentajeEfectivo(pct2(dto.porcentajeEfectivo), campos.porcentaje, campos.mediosPago);
    const vieja = pe ? await this.suelta(nombre) : undefined;
    if (pe) await this.nombreLibre(nombreEfectivo(nombre), vieja ? [vieja.id] : []);
    return this.db.transaction(async (tx) => {
      const [d] = await tx.insert(descuentos).values(campos).returning();
      const copia = { ...campos, nombre: nombreEfectivo(nombre), porcentaje: pe, ...columnasMedios(['efectivo']), efectivoDeId: d.id };
      if (pe && vieja) await tx.update(descuentos).set(copia).where(eq(descuentos.id, vieja.id));
      else if (pe) await tx.insert(descuentos).values(copia);
      return d;
    });
  }

  async editar(id: number, dto: DescuentoDto) {
    const [actual] = await this.db.select().from(descuentos).where(eq(descuentos.id, id)).limit(1);
    if (!actual) throw new NotFoundException('Ese descuento no existe.');
    if (actual.efectivoDeId) {
      throw new BadRequestException(`"${actual.nombre}" es el % en efectivo de otro descuento: se cambia desde ese.`);
    }
    const pareja = await this.pareja(id);
    const { nombre, listaId } = await this.validar({ ...dto, nombre: dto.nombre ?? actual.nombre, listaId: dto.listaId ?? actual.listaId }, id);
    const campos = {
      nombre,
      porcentaje: dto.porcentaje != null ? pct2(dto.porcentaje) : actual.porcentaje,
      // `vence` se distingue de "no lo mandaron": una cadena vacía lo BORRA.
      vence: dto.vence !== undefined ? vencimientoDe(dto.vence) : actual.vence,
      dias: dto.dias !== undefined ? diasDe(dto.dias) : actual.dias,
      ...columnasMedios(mediosDelDto(dto) ?? mediosDeDescuento(actual)),
      listaId,
      sucursalId: dto.sucursalId !== undefined ? (dto.sucursalId ?? null) : actual.sucursalId,
      requiereAdmin: dto.requiereAdmin != null ? !!dto.requiereAdmin : actual.requiereAdmin,
      activo: dto.activo != null ? !!dto.activo : actual.activo,
    };
    // Sin mandarlo (activar, desactivar), la pareja sigue con su %.
    const pe = this.porcentajeEfectivo(
      dto.porcentajeEfectivo !== undefined ? pct2(dto.porcentajeEfectivo) : (pareja?.porcentaje ?? 0),
      campos.porcentaje, campos.mediosPago,
    );
    const vieja = pe && !pareja ? await this.suelta(nombre) : undefined;
    const destino = pareja ?? vieja;
    if (pe) await this.nombreLibre(nombreEfectivo(nombre), destino ? [destino.id] : []);
    /* Sacar el % en efectivo: si la pareja ya se usó en ventas no se borra
     * (perdería de dónde salió ese descuento); queda desactivada y suelta. */
    const parejaUsada = !pe && pareja ? (await this.usos([pareja.id])) > 0 : false;
    await this.db.transaction(async (tx) => {
      await tx.update(descuentos).set(campos).where(eq(descuentos.id, id));
      const copia = { ...campos, nombre: nombreEfectivo(nombre), porcentaje: pe, ...columnasMedios(['efectivo']), efectivoDeId: id };
      if (pe && destino) await tx.update(descuentos).set(copia).where(eq(descuentos.id, destino.id));
      else if (pe) await tx.insert(descuentos).values(copia);
      else if (pareja && parejaUsada) await tx.update(descuentos).set({ activo: false, efectivoDeId: null }).where(eq(descuentos.id, pareja.id));
      else if (pareja) await tx.delete(descuentos).where(eq(descuentos.id, pareja.id));
    });
    return this.db.select().from(descuentos).where(eq(descuentos.id, id)).limit(1).then((r) => r[0]);
  }

  /**
   * Borrar solo si NUNCA se usó. Con ventas atrás se da de baja, que es el
   * mismo criterio que ya usan los rubros de gasto y los productos: borrar
   * dejaría los reportes sin poder explicar de dónde salió un descuento.
   */
  async borrar(id: number) {
    const [d] = await this.db.select().from(descuentos).where(eq(descuentos.id, id)).limit(1);
    if (!d) throw new NotFoundException('Ese descuento no existe.');
    if (d.efectivoDeId) {
      throw new BadRequestException(`"${d.nombre}" es el % en efectivo de otro descuento: se saca dejando vacío su % en efectivo.`);
    }
    // Con su pareja: el general borra también el de efectivo (cascade), así que cuentan los dos.
    const pareja = await this.pareja(id);
    const usos = await this.usos(pareja ? [id, pareja.id] : [id]);
    if (usos > 0) {
      throw new BadRequestException(
        `"${d.nombre}" ya se aplicó en ${usos} renglón(es) de venta: no se borra, se desactiva `
        + 'para que deje de ofrecerse sin perder de dónde salió cada descuento hecho.',
      );
    }
    await this.db.delete(descuentos).where(eq(descuentos.id, id));
    return { ok: true };
  }
}

/**
 * DOS PUERTAS DISTINTAS, y no es un descuido.
 *
 * LEER es de cualquiera que venda: el POS necesita saber qué descuentos existen
 * para ofrecerlos, y quien atiende el mostrador no tiene por qué poder
 * crearlos. ESCRIBIR es de `ventas.configuracion`, la misma llave que ya
 * gobierna el resto de las reglas del negocio.
 *
 * No hace falta un permiso nuevo: el que decide si una cajera puede APLICAR un
 * descuento de los que piden admin es `precio_manual`, que ya existe y ya
 * significa exactamente eso (ver `resolverDescuentos`).
 */
@Controller('descuentos')
export class DescuentosController {
  constructor(private readonly svc: DescuentosService) {}

  @Get() @Permiso('ventas.pos', 'ventas.configuracion') list() { return this.svc.list(); }

  @Post() @Permiso('ventas.configuracion') crear(@Body() dto: DescuentoDto) { return this.svc.crear(dto); }

  @Patch(':id') @Permiso('ventas.configuracion') editar(
    @Param('id', ParseIntPipe) id: number, @Body() dto: DescuentoDto,
  ) { return this.svc.editar(id, dto); }

  @Delete(':id') @Permiso('ventas.configuracion') borrar(@Param('id', ParseIntPipe) id: number) {
    return this.svc.borrar(id);
  }
}

@Module({
  imports: [
    InventarioModule, ConfiguracionModule, ClientesModule, CajaModule,
    ListasModule, OfertasModule, ArcaModule, CuentasDisponiblesModule,
  ],
  controllers: [VentasController, DescuentosController],
  providers: [VentasService, DescuentosService],
  exports: [VentasService],
})
export class VentasModule {}
