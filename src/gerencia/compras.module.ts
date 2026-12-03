/**
 * GERENCIA › COMPRAS (3/12/2026, pedido del dueño: «una subsección exclusiva
 * de COMPRAS, todas las estadísticas habidas y por haber con todos los
 * filtros, de todo lo que es compras de mercadería»).
 *
 * Una sola consulta base (`renglones`) arma cada renglón de compra del período
 * con su parte del neto, del IVA, de las percepciones y del total (las reglas,
 * en `compras.ts`), y cada tabla es un GROUP BY sobre ella: así todas suman lo
 * mismo y todos los filtros valen para todo. El período anterior (del mismo
 * largo, justo antes) se arma con la misma regla, para comparar.
 *
 * Filtros: período, local, proveedor, marca, categoría, con o sin factura,
 * granel o enteros. Marca, categoría y tipo filtran por producto: lo que el
 * papel cobra y no es un producto queda afuera con ellos.
 */
import { BadRequestException, Controller, Get, Inject, Injectable, Module, Query } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { Permiso } from '../auth/auth.decoradores';
import { DRIZZLE, Database } from '../db/drizzle';
import { hoyAr } from '../cafeteria/cuenta';
import { PASOS, periodoAnterior, periodos, type Paso } from '../metricas/consultas';
import { FINAL_DE_LA_ENTREGA, FINAL_DEL_RENGLON, fleteReal } from '../gastos/fletes';
import {
  PAPELES, TIPOS_PRODUCTO, aumentoDeCostos, cadaCuantosDias, concentracion, costoPromedio, esSinFactura, nombrePapel,
  partePct, r2, variacionPct, type CostoRenglon, type Papel, type TipoProducto,
} from './compras';

export const PERMISO_COMPRAS = 'gerencia.compras';
const ZONA = 'America/Argentina/Buenos_Aires';
const MAX_DIAS = 1100;
const N = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const filas = (r: any): any[] => r?.rows ?? r ?? [];
const esDia = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const idDe = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const diasDe = (desde: string, hasta: string) => Math.round((Date.parse(`${hasta}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / 86_400_000) + 1;

export interface FiltroCompras {
  desde: string; hasta: string;
  sucursalId: number | null; proveedorId: number | null; marcaId: number | null; categoriaId: number | null;
  papel: Papel | null; tipo: TipoProducto | null;
}

/** La parte del papel que le toca a un renglón (por su neto; el «sin producto» se lleva todo si el papel no tiene neto). */
const PARTE = sql.raw(`(case when c.neto <> 0 then t.neto / c.neto when t.producto_id is null then 1 else 0 end)`);

/** Los renglones de compra del filtro, como CTE `rf` (ver la regla del neto en compras.ts). */
function renglones(f: FiltroCompras): SQL {
  const deCabecera = [
    f.sucursalId ? sql`and c.sucursal_id = ${f.sucursalId}` : sql``,
    f.proveedorId ? sql`and c.proveedor_id = ${f.proveedorId}` : sql``,
    f.papel === 'sin' ? sql`and (c.tipo = 'liquidacion' or c.letra = 'X')` : f.papel === 'con' ? sql`and c.tipo <> 'liquidacion' and c.letra <> 'X'` : sql``,
  ];
  const deProducto = [
    f.marcaId ? sql`and r.marca_id = ${f.marcaId}` : sql``,
    f.categoriaId ? sql`and r.categoria_id = ${f.categoriaId}` : sql``,
    f.tipo ? sql`and r.tipo_producto = ${f.tipo}` : sql``,
  ];
  return sql`
    with c as (
      select c.id, c.fecha, c.proveedor_id, c.sucursal_id, c.tipo::text as tipo, c.letra::text as letra, c.condicion_pago::text as condicion,
             case when c.tipo = 'nota_credito' then -1 else 1 end as signo,
             c.subtotal_neto as neto, c.iva_total as iva, c.percepciones_total as perc, c.total,
             /* Lo que suman sus renglones (productos y de prueba): según cómo se cargó, con o sin la bonificación general. */
             coalesce((select sum(i.subtotal) from comprobante_items i where i.comprobante_id = c.id), 0)
               + coalesce((select sum((x->>'neto')::float8) from jsonb_array_elements(c.renglones_prueba) x), 0) as base
        from comprobantes c
       where c.estado = 'confirmado' and c.tipo in ('factura', 'liquidacion', 'nota_debito', 'nota_credito')
         and c.fecha >= (${f.desde}::date::timestamp at time zone ${ZONA})
         and c.fecha < ((${f.hasta}::date + 1)::timestamp at time zone ${ZONA})
         ${sql.join(deCabecera, sql` `)}
    ), it as (
      select c.id as cid, ci.producto_id, ci.cantidad, ci.para_cafeteria,
             ci.subtotal * case when c.base <> 0 then c.neto / c.base else 0 end as neto
        from c join comprobante_items ci on ci.comprobante_id = c.id
    ), todo as (
      select cid, producto_id, cantidad, para_cafeteria, neto from it
      union all
      select c.id, null, 0, false, c.neto - coalesce((select sum(it.neto) from it where it.cid = c.id), 0) from c
    ), r as (
      select c.id as cid, (c.fecha at time zone ${ZONA})::date as dia, c.proveedor_id, c.sucursal_id, c.tipo, c.letra, c.condicion,
             c.tipo = 'nota_credito' as es_nc, (c.tipo = 'liquidacion' or c.letra = 'X') as sin_factura,
             t.producto_id, p.marca_id, p.categoria_id, p.tipo::text as tipo_producto, t.para_cafeteria,
             t.cantidad * c.signo as unidades,
             t.neto * c.signo as neto,
             c.iva * c.signo * ${PARTE} as iva,
             c.perc * c.signo * ${PARTE} as perc,
             c.total * c.signo * ${PARTE} as total
        from todo t join c on c.id = t.cid left join productos p on p.id = t.producto_id
       where t.producto_id is not null or abs(t.neto) > 0.004 or c.neto = 0
    ), rf as (
      select * from r where true ${sql.join(deProducto, sql` `)}
    )`;
}

/** Las sumas de siempre, para cualquier GROUP BY sobre `rf`. */
const SUMAS = sql.raw(`
  coalesce(sum(neto), 0)::float8 as neto, coalesce(sum(iva), 0)::float8 as iva, coalesce(sum(perc), 0)::float8 as perc,
  coalesce(sum(total), 0)::float8 as total,
  coalesce(sum(neto) filter (where es_nc), 0)::float8 as nc,
  coalesce(sum(neto) filter (where sin_factura), 0)::float8 as sin_factura,
  count(distinct cid) filter (where not es_nc)::int as papeles,
  count(distinct cid) filter (where es_nc)::int as notas`);

const sumas = (x: any) => ({
  neto: r2(N(x?.neto)), iva: r2(N(x?.iva)), percepciones: r2(N(x?.perc)), total: r2(N(x?.total)),
  notasCredito: r2(-N(x?.nc)), sinFactura: r2(N(x?.sin_factura)), papeles: N(x?.papeles), notas: N(x?.notas),
});

@Injectable()
export class ComprasGerenciaService {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  filtro(q: Record<string, string | undefined>): FiltroCompras {
    const hoy = hoyAr();
    const desde = esDia(q.desde) ? q.desde : `${hoy.slice(0, 8)}01`;
    const hasta = esDia(q.hasta) ? q.hasta : hoy;
    if (hasta < desde) throw new BadRequestException('«Hasta» es anterior a «desde».');
    if (diasDe(desde, hasta) > MAX_DIAS) throw new BadRequestException('El período puede ser de hasta 3 años.');
    return {
      desde, hasta,
      sucursalId: idDe(q.sucursalId), proveedorId: idDe(q.proveedorId), marcaId: idDe(q.marcaId), categoriaId: idDe(q.categoriaId),
      papel: (PAPELES as readonly string[]).includes(String(q.papel)) ? q.papel as Papel : null,
      tipo: (TIPOS_PRODUCTO as readonly string[]).includes(String(q.tipo)) ? q.tipo as TipoProducto : null,
    };
  }

  /** Los filtros que se pueden elegir: proveedores de mercadería, marcas, categorías y locales. */
  async opciones() {
    const [proveedores, marcas, categorias, sucursales] = await Promise.all([
      this.db.execute(sql`
        select p.id, p.nombre from proveedores p
         where p.provee_mercaderia or exists (select 1 from comprobantes c where c.proveedor_id = p.id and c.estado = 'confirmado')
         order by p.nombre`),
      this.db.execute(sql`select id, nombre from marcas order by nombre`),
      this.db.execute(sql`select id, nombre from categorias order by nombre`),
      this.db.execute(sql`select id, nombre from sucursales where activa order by id`),
    ]);
    return { proveedores: filas(proveedores), marcas: filas(marcas), categorias: filas(categorias), sucursales: filas(sucursales) };
  }

  /** Lo de un período, con la misma consulta base para todo. */
  private async datos(f: FiltroCompras, paso: Paso | null) {
    const base = renglones(f);
    const q = (cuerpo: SQL) => this.db.execute(sql`${base} ${cuerpo}`).then(filas);
    const trunc = paso ? PASOS[paso] : null;
    const [totales, evolucion, proveedores, sucursales, papeles, condiciones, marcas, categorias, detalle] = await Promise.all([
      q(sql`select ${SUMAS}, count(distinct proveedor_id)::int as proveedores, count(distinct producto_id)::int as productos,
              coalesce(sum(unidades), 0)::float8 as unidades, count(distinct dia)::int as dias,
              coalesce(sum(neto) filter (where para_cafeteria), 0)::float8 as coffit,
              coalesce(sum(neto) filter (where producto_id is null), 0)::float8 as sin_producto,
              coalesce(sum(neto) filter (where condicion = 'contado'), 0)::float8 as contado
            from rf`),
      trunc ? q(sql`select to_char(date_trunc(${trunc}, dia), 'YYYY-MM-DD') as periodo, ${SUMAS} from rf group by 1 order by 1`) : Promise.resolve([]),
      q(sql`select rf.proveedor_id as id, p.nombre, ${SUMAS}, count(distinct dia)::int as dias, max(dia)::text as ultima,
              coalesce(sum(neto) filter (where condicion = 'contado'), 0)::float8 as contado
            from rf join proveedores p on p.id = rf.proveedor_id group by 1, 2`),
      q(sql`select rf.sucursal_id as id, coalesce(s.nombre, 'Sin local') as nombre, ${SUMAS}
            from rf left join sucursales s on s.id = rf.sucursal_id group by 1, 2`),
      q(sql`select tipo, letra, ${SUMAS} from rf group by 1, 2`),
      q(sql`select condicion, ${SUMAS} from rf group by 1`),
      q(sql`select rf.marca_id as id, coalesce(m.nombre, 'Sin marca') as nombre, ${SUMAS},
              count(distinct producto_id)::int as productos, count(distinct proveedor_id)::int as proveedores
            from rf left join marcas m on m.id = rf.marca_id where rf.producto_id is not null group by 1, 2`),
      q(sql`select rf.categoria_id as id, coalesce(k.nombre, 'Sin categoría') as nombre, ${SUMAS},
              count(distinct producto_id)::int as productos, count(distinct proveedor_id)::int as proveedores
            from rf left join categorias k on k.id = rf.categoria_id where rf.producto_id is not null group by 1, 2`),
      /* Producto × proveedor: el costo promedio sale de lo comprado (sin las notas de crédito, que no son precio). */
      q(sql`select producto_id, proveedor_id,
              coalesce(sum(unidades), 0)::float8 as unidades, coalesce(sum(neto), 0)::float8 as neto, coalesce(sum(total), 0)::float8 as total,
              coalesce(sum(unidades) filter (where not es_nc), 0)::float8 as unidades_compra,
              coalesce(sum(neto) filter (where not es_nc), 0)::float8 as neto_compra,
              count(distinct cid) filter (where not es_nc)::int as papeles, max(dia)::text as ultima
            from rf where producto_id is not null group by 1, 2`),
    ]);
    return { totales: totales[0], evolucion, proveedores, sucursales, papeles, condiciones, marcas, categorias, detalle };
  }

  /** Lo pagado a cada proveedor de mercadería en el período (todos los pagos vivos, también los que hicieron los clientes). */
  private async pagos(f: FiltroCompras) {
    const r = await this.db.execute(sql`
      select proveedor_id as id, coalesce(sum(importe), 0)::float8 as pagado from proveedor_pagos
       where estado = 'activo' and destino = 'mercaderia' and proveedor_id is not null
         and fecha >= (${f.desde}::date::timestamp at time zone ${ZONA}) and fecha < ((${f.hasta}::date + 1)::timestamp at time zone ${ZONA})
         ${f.proveedorId ? sql`and proveedor_id = ${f.proveedorId}` : sql``}
       group by 1`);
    return new Map(filas(r).map((x) => [N(x.id), r2(N(x.pagado))]));
  }

  /** Los fletes de mercadería del período, con IVA, por el proveedor que trajeron (la regla de Gastos › Fletes). */
  private async fletes(f: FiltroCompras) {
    const r = await this.db.execute(sql`
      select i.flete_proveedor_id as id, ${FINAL_DEL_RENGLON} as monto, to_char(c.fecha, 'YYYY-MM-DD') as dia, ${FINAL_DE_LA_ENTREGA} as entrega
        from gasto_items i join gastos g on g.id = i.gasto_id
        left join comprobantes c on c.id = i.flete_comprobante_id
       where i.flete_origen = 'proveedor' and g.estado <> 'anulado'
         and g.fecha >= (${f.desde}::date::timestamp at time zone ${ZONA}) and g.fecha < ((${f.hasta}::date + 1)::timestamp at time zone ${ZONA})
         ${f.proveedorId ? sql`and i.flete_proveedor_id = ${f.proveedorId}` : sql``}`);
    const porProv = new Map<number, { monto: number; entrega: { dia: string; monto: number } | null }[]>();
    for (const x of filas(r)) {
      const lista = porProv.get(N(x.id)) ?? [];
      lista.push({ monto: N(x.monto), entrega: x.dia ? { dia: String(x.dia), monto: N(x.entrega) } : null });
      porProv.set(N(x.id), lista);
    }
    return porProv;
  }

  async reporte(q: Record<string, string | undefined>) {
    const f = this.filtro(q);
    const paso: Paso = q.paso && q.paso in PASOS ? q.paso as Paso : diasDe(f.desde, f.hasta) > 92 ? 'mes' : diasDe(f.desde, f.hasta) > 31 ? 'semana' : 'dia';
    /* Un período que arranca el día 1 (un mes, o lo que va del mes) se compara con los mismos días del mes anterior. */
    const comparar = f.desde.endsWith('-01') ? 'mes' as const : null;
    const pa = periodoAnterior({ desde: f.desde, hasta: f.hasta, sucursalId: f.sucursalId, comparar });
    const fa: FiltroCompras = { ...f, desde: pa.desde, hasta: pa.hasta };
    const [a, b, pagos, fletes, nombres] = await Promise.all([
      this.datos(f, paso), this.datos(fa, null), this.pagos(f), this.fletes(f),
      this.db.execute(sql`
        select p.id, p.nombre, p.tipo::text as tipo, coalesce(m.nombre, '') as marca, coalesce(k.nombre, '') as categoria
          from productos p left join marcas m on m.id = p.marca_id left join categorias k on k.id = p.categoria_id
         where p.id in (select distinct ci.producto_id from comprobante_items ci join comprobantes c on c.id = ci.comprobante_id
                         where c.estado = 'confirmado' and c.fecha >= (${f.desde}::date::timestamp at time zone ${ZONA})
                           and c.fecha < ((${f.hasta}::date + 1)::timestamp at time zone ${ZONA}))`).then(filas),
    ]);
    const dias = diasDe(f.desde, f.hasta);
    const totA = sumas(a.totales), totB = sumas(b.totales);
    const netoTotal = totA.neto;

    /* El costo de cada producto (de cada proveedor), ahora y antes. */
    const costo = (d: any[]): CostoRenglon[] => d.map((x) => ({ productoId: N(x.producto_id), proveedorId: N(x.proveedor_id), unidades: N(x.unidades_compra), neto: N(x.neto_compra) }));
    const costosA = costo(a.detalle), costosB = costo(b.detalle);
    const porProducto = (x: CostoRenglon) => String(x.productoId);
    const aumento = aumentoDeCostos(costosA, costosB, porProducto);

    /* ---- Proveedores ---- */
    const antesProv = new Map(b.proveedores.map((x) => [N(x.id), sumas(x)]));
    const agrupar = <T>(xs: T[], k: (x: T) => number) => {
      const m = new Map<number, T[]>();
      for (const x of xs) m.set(k(x), [...(m.get(k(x)) ?? []), x]);
      return m;
    };
    const costosAProv = agrupar(costosA, (x) => x.proveedorId), costosBProv = agrupar(costosB, (x) => x.proveedorId);
    const proveedores = a.proveedores.map((x) => {
      const s = sumas(x);
      const antes = antesProv.get(N(x.id));
      const fl = fletes.get(N(x.id));
      const flete = fl ? fleteReal(fl, { monto: r2(s.neto + s.notasCredito + s.iva), papeles: s.papeles }) : null;
      return {
        id: N(x.id), nombre: x.nombre, ...s,
        participacion: partePct(s.neto, netoTotal),
        anterior: antes?.neto ?? 0, variacion: variacionPct(s.neto, antes?.neto ?? 0),
        sinFacturaPct: partePct(s.sinFactura, s.neto + s.notasCredito),
        contadoPct: partePct(N(x.contado), s.neto),
        promedio: s.papeles ? r2(s.neto / s.papeles) : null,
        dias: N(x.dias), cadaDias: cadaCuantosDias(N(x.dias), dias), ultima: x.ultima,
        pagado: pagos.get(N(x.id)) ?? 0,
        aumento: aumentoDeCostos(costosAProv.get(N(x.id)) ?? [], costosBProv.get(N(x.id)) ?? [], porProducto).variacion,
        flete: flete ? { monto: flete.flete, pct: flete.pctReal, base: flete.base } : null,
      };
    }).sort((x, y) => y.neto - x.neto);
    /* Los que antes compraban y en este período no. */
    const dejados = b.proveedores.filter((x) => !proveedores.some((p) => p.id === N(x.id)) && N(x.neto) > 0)
      .map((x) => ({ id: N(x.id), nombre: x.nombre, anterior: r2(N(x.neto)) })).sort((x, y) => y.anterior - x.anterior);

    /* ---- Productos (todos sus proveedores juntos) ---- */
    const info = new Map(nombres.map((x) => [N(x.id), x]));
    const nombreProv = new Map([...a.proveedores, ...b.proveedores].map((x) => [N(x.id), x.nombre as string]));
    const sumarProd = (d: any[]) => {
      const m = new Map<number, { unidades: number; neto: number; total: number; uC: number; nC: number; papeles: number; ultima: string; proveedores: Set<number> }>();
      for (const x of d) {
        const k = N(x.producto_id);
        const p = m.get(k) ?? { unidades: 0, neto: 0, total: 0, uC: 0, nC: 0, papeles: 0, ultima: '', proveedores: new Set<number>() };
        p.unidades += N(x.unidades); p.neto += N(x.neto); p.total += N(x.total);
        p.uC += N(x.unidades_compra); p.nC += N(x.neto_compra); p.papeles += N(x.papeles);
        if (String(x.ultima) > p.ultima) p.ultima = String(x.ultima);
        p.proveedores.add(N(x.proveedor_id));
        m.set(k, p);
      }
      return m;
    };
    const prodB = sumarProd(b.detalle);
    const productos = [...sumarProd(a.detalle)].map(([id, p]) => {
      const i = info.get(id);
      const antes = prodB.get(id);
      const cA = costoPromedio(p.nC, p.uC), cB = antes ? costoPromedio(antes.nC, antes.uC) : null;
      return {
        id, nombre: i?.nombre ?? `Producto ${id}`, marca: i?.marca ?? '', categoria: i?.categoria ?? '', tipo: i?.tipo ?? '',
        unidades: r2(p.unidades), neto: r2(p.neto), total: r2(p.total), participacion: partePct(p.neto, netoTotal),
        costo: cA == null ? null : r2(cA), costoAnterior: cB == null ? null : r2(cB),
        variacionCosto: cA != null && cB != null ? r2((cA / cB - 1) * 100) : null,
        anterior: r2(antes?.neto ?? 0), papeles: p.papeles, ultima: p.ultima,
        proveedores: [...p.proveedores].map((pid) => nombreProv.get(pid) ?? '').filter(Boolean),
      };
    }).sort((x, y) => y.neto - x.neto);

    /* ---- Grupos simples con su anterior ---- */
    const conAnterior = (ahora: any[], antes: any[], clave: (x: any) => string) => {
      const m = new Map(antes.map((x) => [clave(x), sumas(x)]));
      return ahora.map((x) => {
        const s = sumas(x);
        const ant = m.get(clave(x))?.neto ?? 0;
        return {
          id: x.id == null ? null : N(x.id), nombre: x.nombre, ...s, participacion: partePct(s.neto, netoTotal),
          anterior: ant, variacion: variacionPct(s.neto, ant),
          ...(x.productos != null ? { productos: N(x.productos), proveedores: N(x.proveedores) } : {}),
        };
      }).sort((p, q2) => q2.neto - p.neto);
    };
    const porId = (x: any) => String(x.id ?? '');

    const serie = new Map(a.evolucion.map((x) => [x.periodo, sumas(x)]));
    const ta = a.totales;
    const flete = [...fletes.values()].flat().reduce((s, x) => s + x.monto, 0);
    return {
      filtro: f, paso, dias,
      anterior: { desde: fa.desde, hasta: fa.hasta, mesAnterior: comparar === 'mes', ...totB },
      totales: {
        ...totA,
        proveedores: N(ta?.proveedores), productos: N(ta?.productos), unidades: r2(N(ta?.unidades)), diasConCompra: N(ta?.dias),
        coffit: r2(N(ta?.coffit)), sinProducto: r2(N(ta?.sin_producto)), contado: r2(N(ta?.contado)),
        sinFacturaPct: partePct(totA.sinFactura, totA.neto + totA.notasCredito),
        promedioPorPapel: totA.papeles ? r2(totA.neto / totA.papeles) : null,
        porDia: r2(totA.neto / dias),
        variacion: variacionPct(totA.neto, totB.neto),
        concentracion5: concentracion(proveedores.map((p) => p.neto)),
        pagado: r2([...pagos.values()].reduce((s, x) => s + x, 0)),
        flete: r2(flete),
        aumentoCostos: aumento,
      },
      evolucion: periodos(f.desde, f.hasta, paso).map((p) => ({ periodo: p, ...(serie.get(p) ?? sumas(null)) })),
      proveedores, dejados,
      sucursales: conAnterior(a.sucursales, b.sucursales, porId),
      papeles: a.papeles.map((x) => ({ tipo: x.tipo, letra: x.letra, nombre: nombrePapel(x.tipo, x.letra), conFactura: !esSinFactura(x.tipo, x.letra), ...sumas(x) }))
        .sort((x, y) => Math.abs(y.neto) - Math.abs(x.neto)),
      condiciones: a.condiciones.map((x) => ({ condicion: x.condicion, ...sumas(x), participacion: partePct(N(x.neto), netoTotal) })),
      marcas: conAnterior(a.marcas, b.marcas, porId),
      categorias: conAnterior(a.categorias, b.categorias, porId),
      productos,
    };
  }
}

@Controller('gerencia/compras')
@Permiso(PERMISO_COMPRAS)
export class ComprasGerenciaController {
  constructor(private readonly svc: ComprasGerenciaService) {}

  @Get() reporte(@Query() q: Record<string, string | undefined>) { return this.svc.reporte(q ?? {}); }
  @Get('opciones') opciones() { return this.svc.opciones(); }
}

@Module({ controllers: [ComprasGerenciaController], providers: [ComprasGerenciaService] })
export class ComprasGerenciaModule {}
