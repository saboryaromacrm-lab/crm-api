/**
 * EL ARMADO DEL ESTADO DE RESULTADOS (0152) — de los hechos a la cascada.
 * ============================================================================
 * Sin base de datos: recibe lo que leyó `datos.ts` y devuelve, por mes y por
 * balde, los hechos con su cascada. Las reglas de cada renglón:
 *
 *   REPARTO. Lo que es de un local va a ese local. Lo que no tiene local se
 *   reparte entre los locales en proporción a sus ventas netas del mes, o
 *   queda en «Administración» si su rubro dice que no se reparte.
 *
 *   ESTIMADO O REAL (Ingresos Brutos, tasa municipal, comisión del posnet).
 *   El sistema estima con la tasa vigente; si en el mes hay cargado un gasto
 *   del rubro marcado como pago real, manda el real:
 *     · Ingresos Brutos es UN impuesto de la empresa: el real (lo pagado más
 *       las percepciones de IIBB sufridas en el mes, que son pago a cuenta)
 *       se reparte por lo facturado de cada local.
 *     · La tasa municipal es de cada local: el real de un local reemplaza solo
 *       su estimado; uno sin local reemplaza todos y se reparte por lo facturado.
 *     · El posnet igual que la municipal, repartido por lo cobrado con tarjeta.
 *       Mercado Pago va siempre con su comisión real (sin IVA: se recupera).
 *
 *   GASTOS FIJOS SIN CARGAR (0216). Un gasto fijo que corre ese mes y no tiene
 *   gasto cargado pone su estimado (`estimadoFijoMes`), como si se hubiera
 *   generado; el gasto real lo reemplaza solo. No estiman los rubros que ya
 *   tienen su propio estimado (IIBB, tasa municipal, comisiones), los que no
 *   entran (Ganancias, «fuera») ni los de sueldos si hay planilla.
 *
 *   REPARTO POR % (0216). Un gasto, un gasto fijo o un empleado repartido entre
 *   locales va a cada uno por su porcentaje, antes que por su local.
 *
 *   SUELDOS. Desde que Sueldos se liquida en el ERP (diciembre 2026), manda
 *   Sueldos (`cat.sueldos`: lo de Sueldos › Resumen, persona por persona, en la
 *   sucursal de su local). Antes: si hay empleados cargados para el mes, manda
 *   la planilla (sueldo + cargas + 1/12 de aguinaldo). En los dos casos lo
 *   cargado en el rubro Sueldos no se suma (serían los pagos: contarlos sería
 *   duplicar). Sin ninguno de los dos, lo cargado.
 *
 *   GANANCIAS (persona humana). Solo la empresa entera, por lo acumulado del
 *   año calendario con la escala de ARCA. La base es el resultado antes de
 *   Ganancias; con «solo lo facturado», la parte proporcional a lo facturado
 *   (sin el IVA de lo vendido sin factura: `baseGanancias`).
 *
 *   IVA DE GESTIÓN (5/11/2026). El IVA de lo vendido sin factura suma en las
 *   ventas netas del local que vendió (ver `cascada`): no se paga, es ganancia.
 */
import {
  ADMINISTRACION, SIN_LOCAL, amortizacionMes, baseGanancias, cascada, costoEmpleadoMes, diasDelMes, escalaDelAnio, estimadoFijoMes, gananciasDelAnio,
  hechosVacios, pesosDeReparto, r2, repartir, sumarHechos, tasaVigente,
  type Bien, type Empleado, type Escala, type GastoFijo, type Hechos, type RepartoLocal, type Tasa,
} from './reglas';

import type { SueldosMes } from '../sueldos/costo';

type Fila = Record<string, any>;
export type Rubro = { id: number; nombre: string; tipo: string; resultado: string; reparte: boolean; activa: boolean };
export type HechosLeidos = {
  items: Fila[]; descuentos: Fila[]; extras: Fila[]; fiscal: Fila[]; tarjetas: Fila[]; mp: Fila[];
  stock: Fila[]; gastos: Fila[]; percIibb: Fila[]; retiros: Fila[];
};
export type Catalogos = {
  rubros: Rubro[]; empleados: Empleado[]; bienes: Bien[]; tasas: Tasa[]; escalas: Escala[];
  /** `diferenciasInventario`: si los ajustes y controles de stock entran al margen (sin el dato, sí). */
  config: { amortizaciones: boolean; gananciasBase: 'facturado' | 'todo'; diferenciasInventario?: boolean; fletesEnCosto?: boolean };
  /** Los gastos fijos y los meses en que tienen gasto cargado (0216). */
  fijos: GastoFijo[]; emitidos: Map<number, Set<string>>;
  /** Los meses que liquida Sueldos (src/sueldos/costo): manda sobre la planilla y el rubro. */
  sueldos?: Map<string, SueldosMes>;
};
/** Los papeles de rubro que tienen su propio estimado o no entran: un gasto fijo de esos no estima (0216). */
/** Lo excluido por ser flete de mercadería ya incluido en el costo (0244); no es un rubro. */
export const CLAVE_FLETE = 'flete_en_costo';
const SIN_ESTIMADO_FIJO = new Set(['iibb', 'municipalidad', 'comisiones', 'ganancias', 'fuera']);
type Origen = 'estimado' | 'real' | 'mixto';

/** La comisión de Mercado Pago viene con IVA; el IVA se recupera (crédito fiscal). */
const IVA_COMISION = 1.21;

const porMes = (filas: Fila[]) => {
  const m = new Map<string, Fila[]>();
  for (const f of filas) { const l = m.get(f.mes) ?? []; l.push(f); m.set(f.mes, l); }
  return m;
};
const sumar = (m: Map<number, number>, k: number, v: number) => m.set(k, r2((m.get(k) ?? 0) + v));

/** El real reemplaza al estimado (ver encabezado). `pesos` reparte lo que no tiene local. */
function conReal(
  estimado: Map<number, number>, porLocal: Map<number, number>, comun: { hay: boolean; importe: number },
  pesos: Map<number, number>,
): { valores: Map<number, number>; origen: Origen } {
  if (!porLocal.size && !comun.hay) return { valores: estimado, origen: 'estimado' };
  const out = new Map<number, number>();
  let quedanEstimados = 0;
  for (const b of new Set([...estimado.keys(), ...porLocal.keys()])) {
    if (porLocal.has(b)) out.set(b, porLocal.get(b)!);
    else if (!comun.hay) {
      const v = estimado.get(b) ?? 0;
      if (Math.abs(v) > 0.004) quedanEstimados++;
      out.set(b, v);
    }
  }
  if (comun.hay) for (const [b, v] of repartir(comun.importe, pesos)) sumar(out, b, v);
  return { valores: out, origen: quedanEstimados ? 'mixto' : 'real' };
}

/**
 * `hoy` ('AAAA-MM-DD', 4/11/2026): en el MES EN CURSO los sueldos de la
 * planilla, los gastos fijos estimados y las amortizaciones cuentan solo los
 * días que pasaron (al 4 de un mes de 30, 4/30), para compararlos con las
 * ventas de esos mismos días. Lo cargado de verdad en Gastos va entero.
 */
export function armarEstado(h: HechosLeidos, cat: Catalogos, mesesCalculo: string[], mesesPedidos: Set<string>, foco = '', hoy = '') {
  const rubroDe = new Map(cat.rubros.map((r) => [r.id, r]));
  const rubroSueldos = cat.rubros.find((r) => r.resultado === 'sueldos');
  const idx = {
    items: porMes(h.items), descuentos: porMes(h.descuentos), extras: porMes(h.extras), fiscal: porMes(h.fiscal), tarjetas: porMes(h.tarjetas),
    mp: porMes(h.mp), stock: porMes(h.stock), gastos: porMes(h.gastos), percIibb: porMes(h.percIibb), retiros: porMes(h.retiros),
  };

  const meses = mesesCalculo.map((mes) => {
    const baldes = new Map<number, Hechos>();
    const de = (b: number) => { let x = baldes.get(b); if (!x) { x = hechosVacios(); baldes.set(b, x); } return x; };
    const info = {
      sueldosIgnorados: 0, excluidos: {} as Record<string, number>, mpSinDato: 0,
      empleadosSinSueldo: [] as string[], sinTasaMunicipal: [] as number[],
      /** Mixtos o en blanco sin el recibo del mes en Sueldos: no se pueden costear (cuentan $0). */
      sueldosSinRecibo: [] as string[],
      sueldosEstimados: [] as string[],
      /** Gastos fijos que todavía no se cargaron: cuentan con su estimado (0216). */
      fijosEstimados: [] as { id: number; nombre: string; importe: number }[],
    };

    /* 1 · Ventas, costo y cargos. */
    for (const f of idx.items.get(mes) ?? []) {
      const x = de(f.suc);
      if (f.nota) { x.notasCredito += f.neto; x.cmv -= f.costo; x.ventaSinCosto -= f.venta_sin_costo; }
      else { x.ventasLista += f.lista; x.descuentos += f.lista - f.neto; x.cmv += f.costo; x.ventaSinCosto += f.venta_sin_costo; }
      x.sinCosto += f.sin_costo;
    }
    for (const f of idx.descuentos.get(mes) ?? []) { const x = de(f.suc); x.descuentosPor[f.clave] = r2((x.descuentosPor[f.clave] ?? 0) + f.importe); }
    for (const f of idx.extras.get(mes) ?? []) { const x = de(f.suc); x.cargos += f.cargos; x.recargos += f.recargos; }
    for (const f of idx.fiscal.get(mes) ?? []) { const x = de(f.suc); x.facturado += f.facturado; x.ivaSinFactura += f.iva_sin_factura; }
    /*
     * Las diferencias de inventario son optativas (4/11/2026, pedido del dueño:
     * «muchas veces son ajustes que así nomás hago»). Apagadas no tocan el
     * margen ni Ganancias; se guardan aparte para avisar cuánto quedó afuera.
     */
    const cuentaAjustes = cat.config.diferenciasInventario !== false;
    for (const f of idx.stock.get(mes) ?? []) {
      const x = de(f.suc);
      x.mermas += f.perdidas;
      if (cuentaAjustes) x.ajustesStock += f.ajustes; else x.ajustesFuera += f.ajustes;
    }
    for (const f of idx.retiros.get(mes) ?? []) de(f.suc).retiros += f.costo;

    /* Los pesos del reparto: ventas netas, lo facturado y lo cobrado con tarjeta de cada balde. */
    const pesoVentas = new Map<number, number>();
    const pesoFacturado = new Map<number, number>();
    for (const [b, x] of baldes) {
      if (b === ADMINISTRACION) continue;
      /* Las mismas ventas netas que muestra el estado: con el IVA de lo vendido sin factura (5/11/2026). */
      pesoVentas.set(b, x.ventasLista - x.descuentos - x.notasCredito + x.cargos + x.ivaSinFactura);
      pesoFacturado.set(b, x.facturado);
    }
    const aBalde = (
      suc: number | null, importe: number, reparte: boolean, poner: (x: Hechos, v: number) => void, reparto?: RepartoLocal[] | null,
    ) => {
      if (reparto?.length) { for (const [b, v] of repartir(importe, pesosDeReparto(reparto))) poner(de(b), v); return; }
      if (suc != null) { poner(de(suc), importe); return; }
      if (!reparte) { poner(de(ADMINISTRACION), importe); return; }
      for (const [b, v] of repartir(importe, pesoVentas)) poner(de(b), v);
    };

    /* 2 · Los gastos del mes, por el papel de su rubro. */
    const real = {
      iibb: { porLocal: new Map<number, number>(), comun: { hay: false, importe: 0 } },
      municipalidad: { porLocal: new Map<number, number>(), comun: { hay: false, importe: 0 } },
      comisiones: { porLocal: new Map<number, number>(), comun: { hay: false, importe: 0 } },
    };
    const sueldosCargados: Fila[] = [];
    const ponerGasto = (g: Fila) => {
      const rubro = rubroDe.get(g.rubro);
      const papel = rubro?.resultado ?? 'normal';
      const clave = String(g.rubro);
      const reparto = g.reparto as RepartoLocal[] | null;
      if (papel === 'iibb' || papel === 'municipalidad' || papel === 'comisiones') {
        const r = real[papel];
        if (reparto?.length) for (const [b, v] of repartir(g.importe, pesosDeReparto(reparto))) sumar(r.porLocal, b, v);
        else if (g.suc == null) { r.comun.hay = true; r.comun.importe = r2(r.comun.importe + g.importe); }
        else sumar(r.porLocal, g.suc, g.importe);
      } else if (papel === 'sueldos') sueldosCargados.push(g);
      else if (papel === 'ganancias' || papel === 'fuera') info.excluidos[clave] = r2((info.excluidos[clave] ?? 0) + g.importe);
      else if (papel === 'financiero') {
        aBalde(g.suc, g.importe, rubro?.reparte ?? true, (x, v) => { x.financieros[clave] = r2((x.financieros[clave] ?? 0) + v); }, reparto);
      } else {
        const grupo = rubro?.tipo === 'fijo' ? 'fijos' : 'variables';
        aBalde(g.suc, g.importe, rubro?.reparte ?? true, (x, v) => { x[grupo][clave] = r2((x[grupo][clave] ?? 0) + v); }, reparto);
      }
    };
    /* EL FLETE DE MERCADERÍA QUE YA ESTÁ EN EL COSTO (0244): con la casilla, la parte
     * de cada gasto que es flete de un proveedor con flete % en su formato no entra
     * como gasto —ya está en el costo de lo vendido— y se informa aparte. */
    for (const g of idx.gastos.get(mes) ?? []) {
      const flete = cat.config.fletesEnCosto ? r2(Number(g.flete) || 0) : 0;
      if (flete > 0.009) info.excluidos[CLAVE_FLETE] = r2((info.excluidos[CLAVE_FLETE] ?? 0) + flete);
      ponerGasto(flete > 0.009 ? { ...g, importe: r2(g.importe - flete) } : g);
    }

    /* 2 bis · Los gastos fijos sin gasto cargado este mes: su estimado (0216). */
    const enCurso = hoy.length === 10 && mes === hoy.slice(0, 7);
    const dias = enCurso ? Number(hoy.slice(8, 10)) : diasDelMes(mes);
    const parteMes = dias / diasDelMes(mes);
    /* En curso: el empleado trabajó hasta hoy (o hasta su baja, si fue antes). */
    const hastaHoy = (e: Empleado) => (enCurso && (!e.baja || e.baja > hoy) ? { ...e, baja: hoy } : e);
    const deSueldos = cat.sueldos?.get(mes);
    const costos = deSueldos ? [] : cat.empleados
      .map((e) => ({ e, c: costoEmpleadoMes(hastaHoy(e), mes) }))
      .filter((x): x is { e: Empleado; c: NonNullable<ReturnType<typeof costoEmpleadoMes>> } => x.c != null);
    for (const f of cat.fijos) {
      const papel = rubroDe.get(f.rubro)?.resultado ?? 'normal';
      if (SIN_ESTIMADO_FIJO.has(papel) || (papel === 'sueldos' && (costos.length || deSueldos))) continue;
      const importe = r2(estimadoFijoMes(f, mes, cat.emitidos.get(f.id)) * parteMes);
      if (!importe) continue;
      ponerGasto({ suc: f.sucursalId, rubro: f.rubro, importe, reparto: f.reparto });
      info.fijosEstimados.push({ id: f.id, nombre: f.nombre, importe });
    }

    /* 3 · Ingresos Brutos: estimado por lo facturado; el real, de la empresa entera. */
    const estIibb = new Map<number, number>();
    for (const [b, base] of pesoFacturado) {
      const t = tasaVigente(cat.tasas, 'iibb', mes, { sucursalId: b > 0 ? b : null });
      if (t && base) estIibb.set(b, r2(base * t.porcentaje / 100));
    }
    const ri = real.iibb;
    const hayIibb = ri.porLocal.size > 0 || ri.comun.hay;
    const percIibb = (idx.percIibb.get(mes) ?? []).reduce((a, f) => a + f.importe, 0);
    const iibb = hayIibb
      ? conReal(estIibb, new Map(), { hay: true, importe: r2(ri.comun.importe + [...ri.porLocal.values()].reduce((a, v) => a + v, 0) + percIibb) }, pesoFacturado)
      : { valores: estIibb, origen: 'estimado' as Origen };
    for (const [b, v] of iibb.valores) de(b).iibb += v;

    /* 4 · Tasa municipal: la de cada local que vendió (con su mínimo); el real de cada local reemplaza el suyo. */
    const estMuni = new Map<number, number>();
    for (const [b, base] of pesoFacturado) {
      if (b <= 0 || !(Math.abs(pesoVentas.get(b) ?? 0) > 0.004)) continue;
      const t = tasaVigente(cat.tasas, 'municipalidad', mes, { sucursalId: b });
      if (!t) { info.sinTasaMunicipal.push(b); continue; }
      estMuni.set(b, r2(Math.max(base * t.porcentaje / 100, t.minimo)));
    }
    const muni = conReal(estMuni, real.municipalidad.porLocal, real.municipalidad.comun, pesoFacturado);
    for (const [b, v] of muni.valores) de(b).municipalidad += v;

    /* 5 · Comisiones: posnet por % de lo cobrado con tarjeta (o el real) + Mercado Pago real. */
    const estPosnet = new Map<number, number>();
    const pesoTarjetas = new Map<number, number>();
    for (const f of idx.tarjetas.get(mes) ?? []) {
      sumar(pesoTarjetas, f.suc, f.importe);
      de(f.suc).cobradoTarjeta += f.importe;
      const t = tasaVigente(cat.tasas, 'tarjeta', mes, { medio: f.medio });
      if (t) sumar(estPosnet, f.suc, r2(f.importe * t.porcentaje / 100));
    }
    const posnet = conReal(estPosnet, real.comisiones.porLocal, real.comisiones.comun, pesoTarjetas);
    for (const [b, v] of posnet.valores) de(b).comisiones += v;
    for (const f of idx.mp.get(mes) ?? []) {
      const neto = r2(f.comision / IVA_COMISION);
      const x = de(f.suc);
      x.comisiones += neto; x.comisionesMp += neto;
      info.mpSinDato += f.sin_dato;
    }

    /* 6 · Sueldos: los de Sueldos, la planilla, o lo cargado en el rubro si no hay ninguno. */
    const origenSueldos: 'sueldos' | 'empleados' | 'gastos' | 'nada' = deSueldos ? 'sueldos' : costos.length ? 'empleados' : sueldosCargados.length ? 'gastos' : 'nada';
    if (deSueldos) {
      for (const p of deSueldos.personas) {
        aBalde(p.sucursalId, r2(p.importe * (p.real ? 1 : parteMes)), rubroSueldos?.reparte ?? true, (x, v) => { x.sueldos += v; x.sueldosPor[p.clave] = r2((x.sueldosPor[p.clave] ?? 0) + v); });
      }
      info.sueldosSinRecibo.push(...deSueldos.sinRecibo);
      info.sueldosEstimados.push(...deSueldos.estimados);
      info.sueldosIgnorados = r2(sueldosCargados.reduce((a, g) => a + g.importe, 0));
    } else if (costos.length) {
      for (const { e, c } of costos) {
        if (c.sinSueldo) info.empleadosSinSueldo.push(e.nombre);
        const clave = `e${e.id}`;
        aBalde(e.sucursalId, c.total, rubroSueldos?.reparte ?? true, (x, v) => { x.sueldos += v; x.sueldosPor[clave] = r2((x.sueldosPor[clave] ?? 0) + v); }, e.reparto);
      }
      info.sueldosIgnorados = r2(sueldosCargados.reduce((a, g) => a + g.importe, 0));
    } else {
      for (const g of sueldosCargados) {
        const clave = `r${g.rubro}`;
        aBalde(g.suc, g.importe, rubroDe.get(g.rubro)?.reparte ?? true, (x, v) => { x.sueldos += v; x.sueldosPor[clave] = r2((x.sueldosPor[clave] ?? 0) + v); }, g.reparto);
      }
    }

    /* 7 · Amortizaciones (si están encendidas): las sin local se reparten por ventas. */
    if (cat.config.amortizaciones) {
      for (const b of cat.bienes) {
        const v = r2(amortizacionMes(b, mes) * parteMes);
        if (v) aBalde(b.sucursalId, v, true, (x, val) => { x.amortizaciones += val; });
      }
    }

    /* Redondeo final de cada balde y su cascada. */
    let total = hechosVacios();
    const lista = [...baldes].map(([balde, x]) => {
      for (const k of Object.keys(x) as (keyof Hechos)[]) if (typeof x[k] === 'number') (x as any)[k] = r2(x[k] as number);
      total = sumarHechos(total, x);
      return { balde, hechos: x, cascada: cascada(x) };
    }).sort((a, b) => a.balde - b.balde);

    return {
      mes, baldes: lista, total: { hechos: total, cascada: cascada(total) },
      origen: { iibb: iibb.origen, municipalidad: muni.origen, comisiones: posnet.origen, sueldos: origenSueldos },
      percepcionesIibb: r2(percIibb), info,
      enCurso: enCurso ? { dias, de: diasDelMes(mes) } : null,
    };
  });

  /* 8 · Ganancias, año por año, por lo acumulado. */
  const avisosGanancias: string[] = [];
  const ganancias = new Map<string, ReturnType<typeof gananciasDelAnio>[number] & { factor: number; escalaAnio: number | null }>();
  const anios = [...new Set(meses.map((m) => Number(m.mes.slice(0, 4))))];
  for (const anio of anios) {
    const delAnio = meses.filter((m) => m.mes.startsWith(`${anio}-`));
    const bases = delAnio.map((m) => baseGanancias(m.total.cascada, m.total.hechos, cat.config.gananciasBase === 'todo' ? 'todo' : 'facturado'));
    const esc = escalaDelAnio(cat.escalas, anio);
    if (!esc) { avisosGanancias.push(`No hay escala de Ganancias cargada: el impuesto no se estima (cargala en Ventas › Configuración › Impuestos, rubros y Ganancias).`); continue; }
    /* Solo se avisa si la escala prestada se USA: un mes mirado con base positiva. */
    const usada = delAnio.some((m, i) => mesesPedidos.has(m.mes) && m.mes >= foco && bases[i].base > 0);
    if (!esc.propia && usada) {
      avisosGanancias.push(`No está cargada la escala de Ganancias de ${anio}: se usa la de ${esc.escala.anio}. Cargá la nueva en Ventas › Configuración › Impuestos, rubros y Ganancias apenas la publique ARCA.`);
    }
    const calc = gananciasDelAnio(esc.escala, bases.map((b) => b.base));
    delAnio.forEach((m, i) => ganancias.set(m.mes, { ...calc[i], factor: r2(bases[i].factor * 100) / 100, escalaAnio: esc.escala.anio }));
  }

  return {
    meses: meses.filter((m) => mesesPedidos.has(m.mes)).map((m) => {
      const g = ganancias.get(m.mes) ?? null;
      return { ...m, ganancias: g, neto: r2(m.total.cascada.antesGanancias - (g?.impuesto ?? 0)) };
    }),
    avisosGanancias: [...new Set(avisosGanancias)],
  };
}

export { ADMINISTRACION, SIN_LOCAL };
