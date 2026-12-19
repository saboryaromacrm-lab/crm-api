/**
 * LOS FLETES DE MERCADERÍA (0244, 24/11/2026)
 * ============================================================================
 * Un transporte (Expreso Demonte) trae mercadería de otros proveedores y factura
 * el viaje. La regla vive en la ficha del transporte (`proveedores.traeMercaderia`)
 * y cada renglón de su factura dice de dónde vino:
 *   · 'proveedor': de quién trajo y, cuando se sabe, de qué factura o remito suyo;
 *   · 'otro': algo que no es de un proveedor (un envío entre locales, una devolución).
 *
 * El papel del proveedor muchas veces llega DESPUÉS que el del transporte: por eso
 * el renglón guarda el número escrito (`fleteReferencia`) y se vincula al cargar
 * esa factura o remito en Compras. Si llegó antes, se elige de los ya cargados.
 *
 * Lo puro (sin base) va arriba y tiene tests; las consultas compartidas entre
 * Gastos y Compras, abajo.
 */
import { sql } from 'drizzle-orm';

export type FleteOrigen = 'proveedor' | 'otro';
export const ORIGENES_FLETE: FleteOrigen[] = ['proveedor', 'otro'];

/** Los papeles del proveedor que traen mercadería (y por eso pueden tener un flete). */
export const TIPOS_CON_FLETE = ['factura', 'remito', 'liquidacion'] as const;

/**
 * ¿El número escrito es el de este comprobante? Acepta "0003-00001234", "3-1234",
 * "FC A 0003-1234" o solo "1234" (sin punto de venta compara el número).
 */
export function coincideNumero(ref: string | null | undefined, c: { puntoVenta: string; numero: number | null }): boolean {
  if (!c.numero) return false;
  const t = String(ref ?? '').trim();
  const conPv = /^\D*0*(\d+)\s*[-/]\s*0*(\d+)\D*$/.exec(t);
  if (conPv) return Number(conPv[1]) === Number(c.puntoVenta) && Number(conPv[2]) === c.numero;
  const digitos = t.replace(/\D/g, '');
  return digitos !== '' && Number(digitos) === c.numero;
}

/* ------------------------- la sugerencia por nombre ------------------------- */

/** Palabras que no identifican a nadie: formas societarias, artículos, unidades del flete. */
const SIN_PESO = new Set([
  's', 'a', 'r', 'l', 'sa', 'srl', 'sas', 'sociedad', 'anonima', 'resp', 'cia', 'y', 'de', 'del', 'la', 'el', 'los', 'las',
  'sin', 'con', 'bulto', 'bultos', 'pallet', 'pallets', 'caja', 'cajas', 'kg', 'kgs', 'unidades', 'u',
]);
const palabras = (t: string) => String(t ?? '').toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '')
  .split(/[^a-z0-9]+/).filter((p) => p && !/^\d+$/.test(p) && !SIN_PESO.has(p));
/** La misma palabra, o una el comienzo de la otra si las dos son largas ("tutuca" ↔ "tutucas"). */
const parecidas = (a: string, b: string) => a === b || (a.length >= 5 && b.length >= 5 && (a.startsWith(b) || b.startsWith(a)));

/**
 * DE QUIÉN PARECE QUE TRAJO, por lo escrito en el renglón ("DONINAS - 5 BULTOS" →
 * DONINAS S.A.S.). Gana el que comparte más palabras con el renglón —una igual vale
 * más que una que solo empieza igual: "VILLARES" es ALIMENTOS VILLARES, no LA VILLA—
 * y, a igualdad, el que tiene menos palabras de más ("REAL FOOD" antes que "REAL NATURA FOOD").
 * Solo sugiere si hay UN ganador claro: un empate no es una sugerencia.
 */
export function sugerirProveedor<P extends { id: number; nombre: string }>(concepto: string, proveedores: P[]): P | null {
  const delRenglon = palabras(concepto);
  if (!delRenglon.length) return null;
  const puntajes = proveedores.map((p) => {
    const suyas = palabras(p.nombre);
    const iguales = suyas.filter((s) => delRenglon.includes(s)).length;
    const parecidasN = suyas.filter((s) => !delRenglon.includes(s) && delRenglon.some((r) => parecidas(r, s))).length;
    const usadas = iguales + parecidasN;
    return { p, puntos: usadas ? iguales * 10 + parecidasN * 6 - (suyas.length - usadas) : 0 };
  }).filter((x) => x.puntos > 0).sort((a, b) => b.puntos - a.puntos);
  if (!puntajes.length || (puntajes[1] && puntajes[1].puntos === puntajes[0].puntos)) return null;
  return puntajes[0].p;
}

/**
 * DE QUÉ PAPEL PARECE QUE FUE el flete de una carga vieja: la factura o el remito del
 * proveedor con la fecha más cercana a la del transporte, desde 15 días antes hasta
 * 3 después (el transporte factura cuando entrega, el proveedor factura al despachar).
 * Dos del mismo día son la misma entrega (factura A + liquidación): va la factura.
 */
export function papelMasCercano<P extends { fecha: Date | string; tipo?: string }>(fecha: Date | string, papeles: P[]): P | null {
  const DIA = 86_400_000;
  const ORDEN = ['factura', 'remito', 'liquidacion'];
  const t = new Date(fecha).getTime();
  const cerca = papeles
    .map((p) => ({ p, d: new Date(p.fecha).getTime() - t }))
    .filter((x) => x.d >= -15 * DIA && x.d <= 3 * DIA)
    .sort((a, b) => Math.abs(a.d) - Math.abs(b.d) || ORDEN.indexOf(a.p.tipo ?? '') - ORDEN.indexOf(b.p.tipo ?? ''));
  /* Dos igual de cerca pero de días distintos (uno antes, otro después): no se sabe cuál. Del mismo día son la misma entrega. */
  if (!cerca.length || (cerca[1] && Math.abs(cerca[1].d) === Math.abs(cerca[0].d) && cerca[1].d !== cerca[0].d)) return null;
  return cerca[0].p;
}

/* ------------------------- el % real ------------------------- */

const money = (n: number) => Math.round(n * 100) / 100;

/** Un renglón de flete de un proveedor: lo que costó y, si ya tiene papel, su entrega (el día y lo comprado ese día). */
export type RenglonFlete = { monto: number; entrega: { dia: string; monto: number } | null };

/**
 * EL FLETE REAL DE UN PROVEEDOR: lo pagado al transporte contra lo que trajo (los dos
 * con IVA). Con fletes vinculados a su factura o remito, contra ESAS entregas: es
 * lo exacto (el flete de noviembre puede ser de la factura de octubre). Sin ninguno
 * vinculado, contra lo comprado en el período: una aproximación, y `base` dice cuál fue.
 */
export function fleteReal(renglones: RenglonFlete[], periodo: { monto: number; papeles: number }) {
  let flete = 0;
  let fleteConPapel = 0;
  const entregas = new Map<string, number>();
  for (const r of renglones) {
    flete += r.monto;
    if (r.entrega) { fleteConPapel += r.monto; entregas.set(r.entrega.dia, r.entrega.monto); }
  }
  const comprasPapeles = [...entregas.values()].reduce((a, n) => a + n, 0);
  const conPapeles = comprasPapeles > 0;
  const [parte, compras] = conPapeles ? [fleteConPapel, comprasPapeles] : [flete, periodo.monto];
  return {
    flete: money(flete),
    renglones: renglones.length,
    sinPapel: renglones.filter((r) => !r.entrega).length,
    base: conPapeles ? 'papeles' as const : 'periodo' as const,
    compras: money(compras),
    entregas: conPapeles ? entregas.size : periodo.papeles,
    pctReal: compras > 0 ? Math.round((parte / compras) * 1000) / 10 : null,
  };
}

/* ------------------------- consultas compartidas ------------------------- */

type Ejecutor = { execute: (q: any) => Promise<any> };
const filas = (r: any) => (r?.rows ?? r) as any[];

/*
 * LOS FLETES SE MUESTRAN CON IVA (1/12/2026, pedido del dueño: «siempre tiene que
 * mostrar final con IVA»): lo que cuesta el flete y lo que vale la entrega, los dos
 * con su IVA y sin percepciones. La liquidación no tiene IVA: entra por lo que se paga.
 */

/**
 * LO QUE CUESTA UN RENGLÓN DE FLETE: su parte del gasto con IVA. Sirve para los dos
 * modos de carga (renglones netos de factura A o finales con el IVA adentro):
 * (neto + IVA del gasto) × monto del renglón / suma de los renglones.
 */
export const FINAL_DEL_RENGLON = sql.raw(
  `(i.monto * (g.neto + g.iva) / nullif((select sum(x.monto) from gasto_items x where x.gasto_id = g.id), 0))`);

/**
 * LA ENTREGA de un papel `c`: todos los papeles de ese proveedor de ese mismo día. El
 * proveedor mitad y mitad manda la factura A y la liquidación juntas, y el flete trae
 * las dos: el % del flete se mide contra la entrega, no contra una mitad (mismo
 * criterio que «esta compra vino distinta»: los papeles de ese día).
 */
const deLaEntrega = (cuenta: string) => sql.raw(`(select ${cuenta} from comprobantes e
  where e.proveedor_id = c.proveedor_id and e.estado = 'confirmado' and e.tipo in ('factura', 'remito', 'liquidacion')
    and e.fecha::date = c.fecha::date)`);
export const FINAL_DE_LA_ENTREGA = deLaEntrega('sum(e.subtotal_neto + e.iva_total)');
export const PAPELES_DE_LA_ENTREGA = deLaEntrega('count(*)::int');

/**
 * EL FLETE % QUE YA ESTÁ EN EL COSTO: el que tienen la mayoría de los formatos (por
 * lista) del proveedor, y el rango. De todos los proveedores, o de uno.
 */
export async function fleteEnCosto(db: Ejecutor, proveedorId?: number) {
  const r = await db.execute(sql`
    select proveedor_id, min(flete) as min, max(flete) as max, mode() within group (order by flete) as habitual
      from producto_proveedores
     where modo_costo = 'lista' ${proveedorId == null ? sql`` : sql`and proveedor_id = ${proveedorId}`}
     group by 1`);
  return new Map(filas(r).map((c) => [Number(c.proveedor_id), { min: Number(c.min), max: Number(c.max), habitual: Number(c.habitual) }]));
}

/**
 * EL FLETE REAL DE UN PROVEEDOR, CON IVA, en los últimos `meses` (30/11/2026, pedido del
 * dueño: «abajo del flete %, cuánto tiene que rondar»; «los costos de flete, siempre con
 * el precio final CON IVA»). Lo pagado al transporte (neto + IVA) contra lo comprado
 * (neto + IVA de sus papeles); al lado, el flete % que ya cargan sus formatos.
 */
export async function fleteRealConIva(db: Ejecutor, proveedorId: number, meses = 6) {
  const desde = sql`now() - make_interval(months => ${meses})`;
  const [renglones, [periodo], enCosto] = await Promise.all([
    db.execute(sql`
      select ${FINAL_DEL_RENGLON} as monto, to_char(c.fecha, 'YYYY-MM-DD') as dia, ${FINAL_DE_LA_ENTREGA} as entrega
        from gasto_items i join gastos g on g.id = i.gasto_id
        left join comprobantes c on c.id = i.flete_comprobante_id
       where i.flete_origen = 'proveedor' and i.flete_proveedor_id = ${proveedorId}
         and g.estado <> 'anulado' and g.fecha >= ${desde}`).then(filas),
    db.execute(sql`
      select coalesce(sum(c.subtotal_neto + c.iva_total), 0) as monto, count(*)::int as papeles
        from comprobantes c
       where c.proveedor_id = ${proveedorId} and c.estado = 'confirmado' and c.tipo in ('factura', 'remito', 'liquidacion')
         and c.fecha >= ${desde}`).then(filas),
    fleteEnCosto(db, proveedorId),
  ]);
  return {
    proveedorId, meses,
    ...fleteReal(
      renglones.map((x) => ({ monto: Number(x.monto) || 0, entrega: x.dia ? { dia: String(x.dia), monto: Number(x.entrega) || 0 } : null })),
      { monto: Number(periodo?.monto) || 0, papeles: Number(periodo?.papeles) || 0 },
    ),
    enCosto: enCosto.get(proveedorId) ?? null,
  };
}

/** Los fletes de este proveedor que todavía no tienen su factura o remito vinculado. */
export async function fletesSinPapel(db: Ejecutor, proveedorId: number) {
  const r = await db.execute(sql`
    select i.id, i.concepto, i.cantidad, i.flete_referencia as referencia, ${FINAL_DEL_RENGLON} as monto,
           g.id as gasto_id, g.fecha, g.letra, g.numero, coalesce(t.nombre, g.proveedor_texto) as transporte
      from gasto_items i
      join gastos g on g.id = i.gasto_id
      left join proveedores t on t.id = g.proveedor_id
     where i.flete_origen = 'proveedor' and i.flete_proveedor_id = ${proveedorId}
       and i.flete_comprobante_id is null and g.estado <> 'anulado'
     order by g.fecha desc, i.id desc
     limit 50`);
  return filas(r).map((x) => ({
    id: Number(x.id), concepto: String(x.concepto), cantidad: x.cantidad == null ? null : Number(x.cantidad),
    referencia: String(x.referencia ?? ''), monto: money(Number(x.monto)),
    gastoId: Number(x.gasto_id), fecha: x.fecha, letra: x.letra, numero: String(x.numero ?? ''), transporte: String(x.transporte ?? ''),
  }));
}

/**
 * VINCULAR al cargar la factura o el remito en Compras: solo renglones de flete de
 * ESTE proveedor que sigan sin papel (lo demás se ignora: pudo vincularlo otro).
 */
export async function vincularFletes(tx: Ejecutor, comprobanteId: number, proveedorId: number, itemIds: number[]) {
  if (!itemIds.length) return 0;
  const r = await tx.execute(sql`
    update gasto_items set flete_comprobante_id = ${comprobanteId}
     where id in (${sql.join(itemIds.map((id) => sql`${id}`), sql`, `)})
       and flete_origen = 'proveedor' and flete_proveedor_id = ${proveedorId} and flete_comprobante_id is null
    returning id`);
  return filas(r).length;
}

/** Al ANULAR la factura o el remito, sus fletes vuelven a esperar papel (se vinculan al recargarla). */
export async function desvincularFletes(tx: Ejecutor, comprobanteId: number) {
  await tx.execute(sql`update gasto_items set flete_comprobante_id = null where flete_comprobante_id = ${comprobanteId}`);
}

/**
 * Los fletes de la ENTREGA de un comprobante (sus fletes y los de los otros papeles del
 * proveedor de ese día), para su detalle: con lo que vale la entrega se mide el %.
 */
export async function fletesDelComprobante(db: Ejecutor, comprobanteId: number) {
  const [entrega] = filas(await db.execute(sql`
    select ${FINAL_DE_LA_ENTREGA} as monto, ${PAPELES_DE_LA_ENTREGA} as papeles from comprobantes c where c.id = ${comprobanteId}`));
  const r = await db.execute(sql`
    select i.id, i.concepto, ${FINAL_DEL_RENGLON} as monto, g.id as gasto_id, g.fecha, g.letra, g.numero,
           coalesce(t.nombre, g.proveedor_texto) as transporte
      from gasto_items i join gastos g on g.id = i.gasto_id left join proveedores t on t.id = g.proveedor_id
      join comprobantes p on p.id = i.flete_comprobante_id
      join comprobantes c on c.id = ${comprobanteId}
     where p.proveedor_id = c.proveedor_id and p.fecha::date = c.fecha::date and p.estado = 'confirmado' and g.estado <> 'anulado'
     order by g.fecha, i.id`);
  return {
    montoEntrega: money(Number(entrega?.monto ?? 0)),
    papelesEntrega: Number(entrega?.papeles ?? 0),
    fletes: filas(r).map((x) => ({
      id: Number(x.id), concepto: String(x.concepto), monto: money(Number(x.monto)),
      gastoId: Number(x.gasto_id), fecha: x.fecha, letra: x.letra, numero: String(x.numero ?? ''), transporte: String(x.transporte ?? ''),
    })),
  };
}

/* --------------------------- el flete de Coffit --------------------------- */

/**
 * EL FLETE DE LO DE COFFIT (18/12/2026, Lucas: «el flete que se pagó es parte del costo
 * de la mercadería a Coffit… detallalo en porcentaje al producto y cuánto queda mi costo
 * real, y de ahí llevarlo a Coffit»).
 *   · El % de flete es el de la ENTREGA (los papeles del proveedor de ese día): flete con
 *     IVA ÷ la entrega con IVA (el mismo que muestra Gastos › Fletes).
 *   · Cada producto carga ese % sobre lo que vale con IVA: su costo real = costo × (1 + %).
 *     A Coffit le toca la suma de lo de sus renglones (flete × lo suyo con IVA ÷ la entrega
 *     con IVA): el mismo número en su cuenta, en Compras y en Ingredientes.
 *   · A la cuenta de Coffit entra solo lo de papeles desde el 17/11/2026: lo de antes quedó
 *     dentro del ajuste a cero del 16/11 («sin cobrar los viejos»).
 */
export const FLETE_COFFIT_DESDE = '2026-11-17';
/** Lo de Coffit de un papel `c`, con IVA y sin percepciones: sus renglones × (1 + IVA). */
export const COFFIT_CON_IVA = sql.raw(`(select sum(ci.subtotal * (1 + coalesce(ci.iva, 0) / 100.0)) from comprobante_items ci
  where ci.comprobante_id = c.id and ci.para_cafeteria)`);

/** La parte de un flete que le toca a algo que vale `valor` (con IVA) en una entrega que vale `entrega`. */
export function parteDelFlete(flete: number, valor: number, entrega: number): number {
  if (!(flete > 0) || !(valor > 0) || !(entrega > 0)) return 0;
  return money(flete * Math.min(1, valor / entrega));
}

/** % de flete de la entrega (con IVA sobre con IVA), o null sin flete. */
export function pctFlete(flete: number, finalEntrega: number): number | null {
  if (!(flete > 0) || !(finalEntrega > 0)) return null;
  return Math.round((flete / finalEntrega) * 10000) / 100;
}

export type FleteDeEntrega = {
  /** Lo que costó el flete de la entrega, con IVA (puede traer varios renglones o transportes). */
  flete: number;
  finalEntrega: number;
  pct: number | null;
  transportes: { itemId: number; gastoId: number; transporte: string; letra: string | null; numero: string; fecha: string; monto: number }[];
};

/** El flete de la entrega de cada uno de estos comprobantes (los que no tienen flete no vienen). */
export async function fletesDeEntregas(db: Ejecutor, ids: number[]): Promise<Map<number, FleteDeEntrega>> {
  const out = new Map<number, FleteDeEntrega>();
  if (!ids.length) return out;
  const lista = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const r = filas(await db.execute(sql`
    select c.id as cid, ${FINAL_DE_LA_ENTREGA} as final_entrega,
           i.id as item_id, ${FINAL_DEL_RENGLON} as monto, g.id as gasto_id, g.fecha, g.letra, g.numero,
           coalesce(t.nombre, g.proveedor_texto) as transporte
      from comprobantes c
      join comprobantes p on p.proveedor_id = c.proveedor_id and p.fecha::date = c.fecha::date and p.estado = 'confirmado'
       and p.tipo in ('factura', 'remito', 'liquidacion')
      join gasto_items i on i.flete_comprobante_id = p.id and i.flete_origen = 'proveedor'
      join gastos g on g.id = i.gasto_id and g.estado <> 'anulado'
      left join proveedores t on t.id = g.proveedor_id
     where c.id in (${lista})
     order by c.id, g.fecha, i.id`));
  for (const x of r) {
    const cid = Number(x.cid);
    const e = out.get(cid) ?? { flete: 0, finalEntrega: money(Number(x.final_entrega) || 0), pct: null, transportes: [] };
    const monto = money(Number(x.monto) || 0);
    e.flete = money(e.flete + monto);
    e.transportes.push({
      itemId: Number(x.item_id), gastoId: Number(x.gasto_id), transporte: String(x.transporte ?? ''),
      letra: x.letra ?? null, numero: String(x.numero ?? ''), fecha: new Date(x.fecha).toISOString(), monto,
    });
    out.set(cid, e);
  }
  for (const e of out.values()) e.pct = pctFlete(e.flete, e.finalEntrega);
  return out;
}

/**
 * Para avisar «sin flete»: de cada proveedor, cuántos fletes tuvo en los últimos 6 meses
 * (¿suele venir con flete?) y los que están esperando su factura.
 */
export async function fletesPorProveedor(db: Ejecutor, proveedorIds: number[]) {
  const out = new Map<number, { habituales: number; esperando: { transporte: string; fecha: string; monto: number; referencia: string }[] }>();
  if (!proveedorIds.length) return out;
  const lista = sql.join(proveedorIds.map((id) => sql`${id}`), sql`, `);
  const r = filas(await db.execute(sql`
    select i.flete_proveedor_id as pid, i.flete_comprobante_id is null as esperando, g.fecha, i.flete_referencia as referencia,
           ${FINAL_DEL_RENGLON} as monto, coalesce(t.nombre, g.proveedor_texto) as transporte
      from gasto_items i join gastos g on g.id = i.gasto_id left join proveedores t on t.id = g.proveedor_id
     where i.flete_origen = 'proveedor' and i.flete_proveedor_id in (${lista}) and g.estado <> 'anulado'
       and g.fecha >= now() - interval '6 months'`));
  for (const x of r) {
    const pid = Number(x.pid);
    const e = out.get(pid) ?? { habituales: 0, esperando: [] };
    e.habituales += 1;
    if (x.esperando) e.esperando.push({ transporte: String(x.transporte ?? ''), fecha: new Date(x.fecha).toISOString(), monto: money(Number(x.monto) || 0), referencia: String(x.referencia ?? '') });
    out.set(pid, e);
  }
  return out;
}
