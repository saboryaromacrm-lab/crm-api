/**
 * OFERTAS — catálogo y validación de promociones
 * ============================================================================
 * El backend guarda la DEFINICIÓN y valida que sea coherente; la aplicación en
 * vivo la hace el motor del POS (domain/ofertas.js), que necesita recalcular
 * con cada tecla. Mismo trato que el resto de los precios: el renglón viaja con
 * `ofertaId + ofertaDescuento` para que quede auditado qué promo costó cuánto.
 *
 * La validación por tipo vive en UNA tabla (`REGLAS_TIPO`): el formulario del
 * frontend y este servicio no pueden discrepar sobre qué campos usa cada
 * mecánica, porque la respuesta es un dato, no dos ifs en dos lados.
 */
import {
  Body, Controller, Delete, Get, Inject, Injectable, Logger, Module, BadRequestException,
  NotFoundException, OnModuleDestroy, OnModuleInit, Param, ParseIntPipe, Patch, Post,
} from '@nestjs/common';
import {
  IsArray, IsBoolean, IsIn, IsNumber, IsOptional, IsString,
} from 'class-validator';
import { and, asc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { DRIZZLE, Database } from '../db/drizzle';
import { exigirNoExclusivoCoffit } from '../productos/exclusivoCoffit';
import { Auth, Permiso, Sesion } from '../auth/auth.decoradores';
import { tienePermiso } from '../auth/auth.guard';
import { costosFormato, escalaPaquete, formatoDeCosto } from '../inventario/pricing';
import {
  ofertaAlcances, ofertaComponentes, ofertaStockInicial, ofertas, presentaciones, productoProveedores, productos, stock, usuarios, ventaItems,
} from '../db/schema';
import { normalizarMedios } from '../ventas/medios-descuento';
import { ConfiguracionModule, ConfiguracionService } from '../configuracion/configuracion.module';
import { ListasModule, ListasService } from '../listas/listas.module';
import { cotizarArticulos, modalidadMayorista } from '../inventario/cotizar-articulos';
import { precioCantidad, type PrecioCantidad } from './cantidad';
import { MARGEN_AL_EMPEZAR_MS, alcanzaProducto, cubreSucursal, estadoOferta, inicioOferta, productosParaAlcance } from './alcance';
/** El reloj de las fotos: las programadas se fotografían en la primera vuelta después de arrancar. */
const CADA_MS_FOTO = 10 * 60_000;
const r4 = (n: number) => Math.round(n * 1e4) / 1e4;

export const TIPOS_OFERTA = [
  'porcentaje', 'precio_fijo', 'nxm', 'segunda_unidad', 'pack', 'combo', 'ticket', 'cantidad',
] as const;
export type TipoOferta = (typeof TIPOS_OFERTA)[number];

const ALCANCES = ['producto', 'marca', 'categoria', 'etiqueta', 'presentacion'] as const;

/**
 * Qué necesita cada mecánica. `check` devuelve el error o null; `alcance` dice
 * si la oferta necesita al menos una fila de alcance.
 */
const REGLAS_TIPO: Record<TipoOferta, { alcance: boolean; check: (o: any) => string | null }> = {
  porcentaje: {
    alcance: true,
    check: (o) => (o.porcentaje > 0 && o.porcentaje <= 100 ? null : 'El porcentaje tiene que estar entre 0 y 100.'),
  },
  precio_fijo: {
    alcance: true,
    check: (o) => (o.precio > 0 ? null : 'El precio de oferta tiene que ser mayor a 0.'),
  },
  nxm: {
    alcance: true,
    check: (o) => {
      if (!(Number.isInteger(o.lleva) && Number.isInteger(o.paga))) return 'Llevá y pagá tienen que ser enteros.';
      if (!(o.lleva >= 2 && o.paga >= 1 && o.paga < o.lleva)) return 'Tiene que ser llevá N > pagá M (por ejemplo 3×2).';
      return null;
    },
  },
  segunda_unidad: {
    alcance: true,
    check: (o) => (o.porcentaje > 0 && o.porcentaje <= 100 ? null : 'El descuento de la 2ª unidad tiene que estar entre 0 y 100.'),
  },
  pack: {
    alcance: true,
    check: (o) => {
      if (!(Number.isInteger(o.lleva) && o.lleva >= 2)) return 'El pack necesita una cantidad entera de al menos 2.';
      if (!(o.precio > 0)) return 'El precio del pack tiene que ser mayor a 0.';
      return null;
    },
  },
  combo: {
    alcance: false,   // el alcance del combo son sus componentes
    check: (o) => (o.precio > 0 ? null : 'El precio del combo tiene que ser mayor a 0.'),
  },
  ticket: {
    alcance: false,   // alcanza al ticket entero
    check: (o) => {
      if (!(o.porcentaje > 0 && o.porcentaje <= 100)) return 'El porcentaje tiene que estar entre 0 y 100.';
      if (!(o.montoMinimo > 0)) return 'El monto mínimo del ticket tiene que ser mayor a 0.';
      return null;
    },
  },
  /* Promo por cantidad (0259): `porcentaje` = dónde cae entre minorista (0) y mayorista (100); `precio` > 0 lo fija a mano. */
  cantidad: {
    alcance: true,
    check: (o) => {
      if (!(Number.isInteger(o.lleva) && o.lleva >= 2)) return 'La promo por cantidad necesita desde cuántas unidades: un entero de al menos 2.';
      if (o.precio < 0 || o.porcentaje < 0 || o.porcentaje > 100) return 'El precio va entre el minorista (0 %) y el mayorista (100 %).';
      if (!(o.precio > 0) && !(o.porcentaje > 0)) return 'Elegí dónde cae el precio entre el minorista y el mayorista, o escribí el precio a mano.';
      return null;
    },
  },
};

class AlcanceDto {
  @IsIn(ALCANCES as unknown as string[]) tipo!: string;
  @IsNumber() refId!: number;
}
class ComponenteDto {
  @IsNumber() productoId!: number;
  @IsNumber() cantidad!: number;
}
class UpsertOfertaDto {
  @IsString() nombre!: string;
  @IsIn(TIPOS_OFERTA as unknown as string[]) tipo!: TipoOferta;
  @IsOptional() @IsNumber() porcentaje?: number;
  @IsOptional() @IsNumber() precio?: number;
  @IsOptional() @IsNumber() lleva?: number;
  @IsOptional() @IsNumber() paga?: number;
  @IsOptional() @IsNumber() montoMinimo?: number;
  @IsOptional() @IsString() desde?: string;
  @IsOptional() @IsString() hasta?: string;
  @IsOptional() @IsString() dias?: string;
  @IsOptional() @IsString() sucursales?: string;
  @IsOptional() @IsString() mediosPago?: string;
  /** Ids de lista en CSV. '' = corre en todas (0065, reemplazó soloPrecioBase). */
  @IsOptional() @IsString() listas?: string;
  /** El alcance por la madre alcanza también a sus paquetes fraccionados. */
  @IsOptional() @IsBoolean() incluyeFraccionados?: boolean;
  @IsOptional() @IsBoolean() activa?: boolean;
  /** Para rematar mercadería por vencer (0187). */
  @IsOptional() @IsBoolean() porVencer?: boolean;
  @IsOptional() @IsArray() alcances?: AlcanceDto[];
  @IsOptional() @IsArray() componentes?: ComponenteDto[];
}

class PreviaCantidadDto {
  @IsArray() @IsNumber({}, { each: true }) productoIds!: number[];
  @IsOptional() @IsNumber() porcentaje?: number;
  @IsOptional() @IsNumber() precio?: number;
}

@Injectable()
export class OfertasService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Ofertas');
  private reloj: ReturnType<typeof setInterval> | null = null;

  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly cfg: ConfiguracionService,
    private readonly listas: ListasService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.OFERTAS_FOTO === '0') return;
    const tic = () => { void this.fotografiarStock().catch((e) => this.log.warn(`foto del stock: ${(e as Error).message}`)); };
    const primero = setTimeout(tic, 60_000);
    primero.unref();
    this.reloj = setInterval(tic, CADA_MS_FOTO);
    this.reloj.unref();
  }

  onModuleDestroy() {
    if (this.reloj) clearInterval(this.reloj);
  }

  /**
   * EL COSTO REAL DE CADA ARTÍCULO, para medir qué le hace una oferta a la
   * rentabilidad (3/12/2026, pedido del dueño: «al aplicar un descuento que me
   * salga la rentabilidad real con dicho descuento»).
   *
   * Es el MISMO costo que se congela en el renglón al vender (0072) y con el
   * que Métricas mide el margen: el neto real, con la parte sin factura entera;
   * el paquete fraccionado, el del kilo por su tamaño y la merma. Clave = la del
   * catálogo del POS (`p<producto>` el entero o suelto, `s<paquete>` el paquete).
   *
   * `margen30` es el margen real de lo vendido en los últimos 30 días con ventas (venta
   * sin IVA contra el costo congelado; las NC restan): lo que la oferta de % al
   * ticket le come a un ticket cualquiera.
   */
  async costos() {
    const [prods, provs, press, margen] = await Promise.all([
      this.db.select().from(productos).where(sql`${productos.estado} <> 'archivado'`),
      this.db.select().from(productoProveedores),
      this.db.select({ id: presentaciones.id, productoId: presentaciones.productoId, tamKg: presentaciones.tamKg }).from(presentaciones),
      this.db.execute(sql`
        select coalesce(sum(vi.subtotal * x.s) filter (where vi.costo_unitario is not null), 0)::float8 as venta,
               coalesce(sum(vi.cantidad * vi.costo_unitario * x.s), 0)::float8 as costo
          from venta_items vi
          join ventas v on v.id = vi.venta_id
          cross join lateral (select case when v.tipo::text like 'nota_credito%' then -1 else 1 end as s) x
         where v.estado in ('confirmada', 'pendiente_cae') and v.fecha >= (select max(fecha) from ventas where estado = 'confirmada') - interval '30 days'`),
    ]);
    const provsDe = new Map<number, (typeof provs)[number][]>();
    for (const f of provs) {
      const arr = provsDe.get(f.productoId);
      if (arr) arr.push(f); else provsDe.set(f.productoId, [f]);
    }
    const costoDe = new Map<number, { costo: number; merma: number }>();
    const costos: Record<string, number> = {};
    for (const p of prods) {
      const costo = costosFormato(formatoDeCosto(p, provsDe.get(p.id) ?? []) as any, p.iva).costoNetoUnitario;
      if (!(costo > 0)) continue;   // sin costo cargado no hay rentabilidad que medir
      costoDe.set(p.id, { costo, merma: Number(p.merma) || 0 });
      costos[`p${p.id}`] = r4(costo);
    }
    for (const pr of press) {
      const c = costoDe.get(pr.productoId);
      if (c) costos[`s${pr.id}`] = r4(c.costo * escalaPaquete(pr.tamKg, c.merma));
    }
    const m = (margen.rows as any[])[0] ?? {};
    const venta = Number(m.venta) || 0;
    return {
      costos,
      margen30: venta > 0 ? Math.round(((venta - (Number(m.costo) || 0)) / venta) * 10000) / 100 : null,
    };
  }

  /**
   * LA FOTO DEL STOCK AL EMPEZAR (0189): el disponible de cada artículo que la
   * oferta alcanza, en cada sucursal donde corre. Con eso Métricas dice «empezó
   * con 40, se vendieron 28 con la oferta». Se toma UNA vez por artículo y
   * sucursal (lo ya fotografiado no se pisa).
   *
   *   · sin `ids` (el reloj): las vigentes que todavía no tienen foto
   *     (`foto_stock_en` nulo) —las programadas que arrancaron, y las que ya
   *     corrían antes de la 0189—;
   *   · con `ids` (al crear o editar): además completa lo que se sumó al alcance.
   *
   * La de ticket no alcanza artículos: no lleva foto.
   */
  async fotografiarStock(ids?: number[]) {
    const ahora = new Date();
    const vigentes = (await this.listar()).filter((o) => o.tipo !== 'ticket'
      && (!ids || ids.includes(o.id)) && estadoOferta(o, ahora) === 'vigente');
    if (!vigentes.length) return 0;
    const aTomar = ids ? vigentes : vigentes.filter((o) => !o.fotoStockEn);
    if (!aTomar.length) return 0;
    const hechas = await this.db.select({
      ofertaId: ofertaStockInicial.ofertaId, productoId: ofertaStockInicial.productoId,
      presentacionId: ofertaStockInicial.presentacionId, sucursalId: ofertaStockInicial.sucursalId,
    }).from(ofertaStockInicial).where(inArray(ofertaStockInicial.ofertaId, aTomar.map((o) => o.id)));

    const clave = (o: number, p: number, pr: number, s: number) => `${o}|${p}|${pr}|${s}`;
    const ya = new Set(hechas.map((h) => clave(h.ofertaId, h.productoId, h.presentacionId, h.sucursalId)));
    const [prods, filas] = await Promise.all([
      productosParaAlcance(this.db),
      this.db.select({ productoId: stock.productoId, presentacionId: stock.presentacionId, sucursalId: stock.sucursalId, cantidad: stock.cantidad })
        .from(stock).where(eq(stock.estado, 'disponible')),
    ]);
    const porId = new Map(prods.map((p) => [p.id, p]));
    const nuevas = new Map<string, typeof ofertaStockInicial.$inferInsert>();
    for (const o of aTomar) {
      const inicio = inicioOferta(o);
      const alEmpezar = !!inicio && ahora.getTime() - inicio.getTime() <= MARGEN_AL_EMPEZAR_MS;
      for (const f of filas) {
        const prod = porId.get(f.productoId);
        if (!prod || !cubreSucursal(o, f.sucursalId) || !alcanzaProducto(o, prod, f.presentacionId)) continue;
        const k = clave(o.id, f.productoId, f.presentacionId ?? 0, f.sucursalId);
        if (ya.has(k)) continue;
        const previa = nuevas.get(k);
        if (previa) previa.cantidad = (previa.cantidad ?? 0) + f.cantidad;
        else {
          nuevas.set(k, {
            ofertaId: o.id, productoId: f.productoId, presentacionId: f.presentacionId ?? 0, sucursalId: f.sucursalId,
            cantidad: f.cantidad, tomadoEn: ahora, alEmpezar,
          });
        }
      }
    }
    const lote = [...nuevas.values()];
    await this.db.transaction(async (tx) => {
      for (let i = 0; i < lote.length; i += 500) {
        await tx.insert(ofertaStockInicial).values(lote.slice(i, i + 500)).onConflictDoNothing();
      }
      /* Sacada, aunque no haya dado filas: «empezó sin stock» no es «no hay foto». */
      const sinMarca = aTomar.filter((o) => !o.fotoStockEn).map((o) => o.id);
      if (sinMarca.length) await tx.update(ofertas).set({ fotoStockEn: ahora }).where(inArray(ofertas.id, sinMarca));
    });
    return lote.length;
  }

  /** Después de guardar: la foto no frena ni hace fallar el alta (el reloj la reintenta). */
  private async fotoDe(id: number) {
    await this.fotografiarStock([id]).catch((e) => this.log.warn(`foto del stock de la oferta ${id}: ${(e as Error).message}`));
  }

  /** Todas, con alcances, componentes y el nombre de quien la creó. El panel filtra en memoria. */
  async listar() {
    const [os, als, comps] = await Promise.all([
      this.db.select({ ...getTableColumns(ofertas), creadoPorNombre: usuarios.nombre })
        .from(ofertas).leftJoin(usuarios, eq(usuarios.id, ofertas.creadoPor)).orderBy(asc(ofertas.id)),
      this.db.select().from(ofertaAlcances),
      this.db.select().from(ofertaComponentes),
    ]);
    const lista = os.map((o) => ({
      ...o,
      alcances: als.filter((a) => a.ofertaId === o.id).map(({ tipo, refId }) => ({ tipo, refId })),
      componentes: comps.filter((c) => c.ofertaId === o.id).map(({ productoId, cantidad }) => ({ productoId, cantidad })),
    }));
    return this.conPreciosCantidad(lista);
  }

  /**
   * LA PROMO POR CANTIDAD VIAJA CON SUS PRECIOS (0259): por producto del grupo,
   * el minorista, el mayorista y el de la promo, cotizados hoy. Así la caja, la
   * venta y la tienda cobran el mismo número y un cambio de costo la mueve sola.
   * Sin promos por cantidad no se consulta nada.
   */
  private async conPreciosCantidad<T extends { tipo: string; porcentaje: number; precio: number; alcances: { tipo: string; refId: number }[] }>(lista: T[]) {
    const deCantidad = lista.filter((o) => o.tipo === 'cantidad');
    if (!deCantidad.length) return lista.map((o) => ({ ...o, preciosCantidad: null as Record<number, PrecioCantidad> | null }));
    const cotizar = await this.cotizadorCantidad(deCantidad.flatMap((o) => o.alcances.filter((a) => a.tipo === 'producto').map((a) => a.refId)));
    return lista.map((o) => ({
      ...o,
      preciosCantidad: o.tipo === 'cantidad' ? cotizar(o, o.alcances.filter((a) => a.tipo === 'producto').map((a) => a.refId)) : null,
    }));
  }

  /** Cotiza una vez los productos y devuelve con qué sacar los precios de una promo sobre ellos. */
  private async cotizadorCantidad(productoIds: number[]) {
    const ids = [...new Set(productoIds)];
    const [cat, cfg] = await Promise.all([this.listas.catalogo(), this.cfg.get('ventas')]);
    const arts = await cotizarArticulos(this.db, ids.map((productoId) => ({ productoId, presentacionId: null })), cat, cfg);
    const mayId = modalidadMayorista(cat, cfg)?.id ?? null;
    return (o: { porcentaje?: number; precio?: number }, suyos: number[]) => {
      const precios: Record<number, PrecioCantidad> = {};
      for (const id of suyos) {
        const pc = precioCantidad(o, arts.get(`${id}-0`), mayId);
        if (pc) precios[id] = pc;
      }
      return precios;
    };
  }

  /** Los precios de una promo por cantidad que se está armando: la pantalla los muestra antes de guardar. */
  async previaCantidad(dto: { productoIds?: number[]; porcentaje?: number; precio?: number }) {
    const ids = (dto.productoIds ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
    if (!ids.length) return {};
    return (await this.cotizadorCantidad(ids))({ porcentaje: Number(dto.porcentaje) || 0, precio: Number(dto.precio) || 0 }, ids);
  }

  /**
   * Lo que pide la promo por cantidad además de sus números: un grupo de
   * PRODUCTOS que se venden por unidad (no por kilo), y corre solo sobre la
   * lista minorista (la de mostrador), decisión del dueño.
   */
  private async prepararCantidad(fila: { tipo: string; listas: string; incluyeFraccionados: boolean }, alcances: { tipo: string; refId: number }[]) {
    if (fila.tipo !== 'cantidad') return;
    if (alcances.some((a) => a.tipo !== 'producto')) {
      throw new BadRequestException('La promo por cantidad se arma con productos: elegilos uno por uno (marca, categoría o paquete no).');
    }
    const ids = alcances.map((a) => a.refId);
    const porKilo = await this.db.select({ nombre: productos.nombre }).from(productos)
      .where(and(inArray(productos.id, ids), eq(productos.tipo, 'granel')));
    if (porKilo.length) {
      throw new BadRequestException(`${porKilo.map((p) => p.nombre).join(', ')} se vende${porKilo.length > 1 ? 'n' : ''} por kilo: la promo por cantidad es por unidades.`);
    }
    const cfg = await this.cfg.get('ventas');
    const base = Number(cfg.listaBaseId) || 0;
    if (!base) throw new BadRequestException('Falta la lista minorista (la de mostrador) en Ventas › Configuración: la promo corre solo sobre esa.');
    fila.listas = String(base);
    fila.incluyeFraccionados = false;
  }

  /**
   * EL USO DE CADA OFERTA (19/11/2026, Ventas › Ofertas): desde que existe,
   * cuántas unidades se vendieron con ella, en cuántos renglones, la venta neta,
   * el descuento que dio (sin IVA, las devoluciones restan) y el último día que
   * se usó. Sale de `metricas_oferta_dia` (al día cada 10 minutos). Va aparte de
   * `listar` porque esa la lee cualquier sesión (el POS) y esto es plata.
   */
  async uso() {
    const r: any = await this.db.execute(sql`
      select oferta_id as "ofertaId", sum(unidades)::float8 as unidades, sum(renglones)::int as renglones,
        sum(venta_neta)::float8 as neto, sum(descuento)::float8 as descuento, max(dia)::text as ultimo,
        sum(venta_costeada)::float8 as costeada, sum(costo)::float8 as costo, sum(descuento_costeado)::float8 as "descCosteado"
      from metricas_oferta_dia where oferta_id > 0 group by oferta_id`);
    const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
    /* La ganancia con la promo y la que habría dejado lo mismo a precio lleno (14/12/2026), sobre lo vendido con costo. */
    return (r.rows as any[]).map((x) => {
      const costeada = Number(x.costeada) || 0;
      const ganancia = costeada - (Number(x.costo) || 0);
      return {
        ofertaId: Number(x.ofertaId), unidades: Math.round(Number(x.unidades) * 1000) / 1000, renglones: Number(x.renglones),
        neto: r2(x.neto), descuento: r2(x.descuento), ultimo: x.ultimo,
        ganancia: r2(ganancia), margen: costeada > 0 ? r2((ganancia / costeada) * 100) : null,
        gananciaSinPromo: r2(ganancia + (Number(x.descCosteado) || 0)),
      };
    });
  }

  /**
   * Las que embarca el catálogo del POS: solo activas. La vigencia por fecha,
   * día y sucursal la evalúa el motor con SU reloj — el catálogo se cachea al
   * abrir la caja y una promo puede arrancar o vencer en el medio del turno.
   */
  async activas() {
    return (await this.listar()).filter((o) => o.activa);
  }

  /**
   * CSV de ids: sin repetidos, sin basura y ordenado.
   *
   * Ordenar no es cosmético — es lo que hace que "2,1" y "1,2" sean la misma
   * fila y que comparar dos ofertas no dependa del orden en que se tildaron los
   * chips. Los no numéricos se descartan en silencio a propósito: el campo lo
   * arma la pantalla y un id inventado no es un caso que valga un mensaje.
   */
  private idsCsv(csv?: string) {
    const ids = [...new Set((csv ?? '').split(',')
      .map((x) => parseInt(x.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0))];
    return ids.sort((a, b) => a - b).join(',');
  }

  /** Normaliza + valida según el tipo. Es la única puerta de escritura. */
  private normalizar(dto: UpsertOfertaDto) {
    const nombre = (dto.nombre || '').trim();
    if (!nombre) throw new BadRequestException('El nombre es obligatorio.');
    const regla = REGLAS_TIPO[dto.tipo];
    if (!regla) throw new BadRequestException('Tipo de oferta inválido.');

    const o = {
      nombre,
      tipo: dto.tipo,
      porcentaje: Number(dto.porcentaje) || 0,
      precio: Number(dto.precio) || 0,
      lleva: Number(dto.lleva) || 0,
      paga: Number(dto.paga) || 0,
      montoMinimo: Number(dto.montoMinimo) || 0,
      desde: dto.desde ? new Date(dto.desde) : null,
      hasta: dto.hasta ? new Date(dto.hasta) : null,
      dias: (dto.dias ?? '').trim(),
      sucursales: (dto.sucursales ?? '').trim(),
      /* Con qué se paga (3/12/2026: cualquier mecánica, no solo la de ticket).
       * '' = cualquier medio. Sin repetidos, solo medios conocidos y en el orden de la caja. */
      mediosPago: normalizarMedios((dto.mediosPago ?? '').split(',')).join(','),
      listas: this.idsCsv(dto.listas),
      incluyeFraccionados: dto.incluyeFraccionados ?? false,
      activa: dto.activa ?? true,
      porVencer: dto.porVencer ?? false,
    };
    const error = regla.check(o);
    if (error) throw new BadRequestException(error);
    if (o.desde && o.hasta && o.desde > o.hasta) {
      throw new BadRequestException('La vigencia termina antes de empezar.');
    }
    if (o.dias && !/^[01]{7}$/.test(o.dias)) {
      throw new BadRequestException('Los días van como máscara de 7 (lunes a domingo).');
    }
    if (o.dias === '0000000') throw new BadRequestException('La oferta no vale ningún día.');

    const alcances = (dto.alcances ?? [])
      .filter((a) => ALCANCES.includes(a.tipo as any) && Number(a.refId) > 0)
      .map((a) => ({ tipo: a.tipo as any, refId: Number(a.refId) }));
    if (regla.alcance && !alcances.length) {
      throw new BadRequestException('Elegí a qué productos, paquetes, marcas, categorías o etiquetas alcanza.');
    }

    const componentes = (dto.componentes ?? [])
      .filter((c) => Number(c.productoId) > 0 && Number(c.cantidad) > 0)
      .map((c) => ({ productoId: Number(c.productoId), cantidad: Number(c.cantidad) }));
    if (dto.tipo === 'combo' && componentes.length < 2) {
      throw new BadRequestException('El combo necesita al menos dos productos.');
    }

    return {
      fila: o,
      alcances: regla.alcance ? alcances : [],
      componentes: dto.tipo === 'combo' ? componentes : [],
    };
  }

  private async escribirHijas(tx: any, ofertaId: number, alcances: any[], componentes: any[]) {
    /* Lo de uso exclusivo de Coffit no se vende: tampoco va en oferta (19/10/2026). */
    await exigirNoExclusivoCoffit(tx, [
      ...alcances.filter((a) => a.tipo === 'producto').map((a) => a.refId),
      ...componentes.map((c) => c.productoId),
    ], 'poner en oferta');
    // Nadie referencia estas filas: reemplazarlas enteras es seguro acá.
    await tx.delete(ofertaAlcances).where(eq(ofertaAlcances.ofertaId, ofertaId));
    await tx.delete(ofertaComponentes).where(eq(ofertaComponentes.ofertaId, ofertaId));
    if (alcances.length) await tx.insert(ofertaAlcances).values(alcances.map((a) => ({ ...a, ofertaId })));
    if (componentes.length) await tx.insert(ofertaComponentes).values(componentes.map((c) => ({ ...c, ofertaId })));
  }

  /**
   * `auto` (0188): la arma la regla de vencimiento. Desde la pantalla siempre
   * es `false`: lo que crea o edita una persona es manual y la regla no lo toca.
   */
  async crear(dto: UpsertOfertaDto, usuarioId: number | null = null, auto = false) {
    const { fila, alcances, componentes } = this.normalizar(dto);
    await this.prepararCantidad(fila, alcances);
    const creada = await this.db.transaction(async (tx) => {
      const [o] = await tx.insert(ofertas).values({ ...fila, creadoPor: usuarioId, autoVencimiento: auto }).returning();
      await this.escribirHijas(tx, o.id, alcances, componentes);
      return o;
    });
    await this.fotoDe(creada.id);
    return creada;
  }

  async editar(id: number, dto: UpsertOfertaDto, auto = false) {
    const { fila, alcances, componentes } = this.normalizar(dto);
    await this.prepararCantidad(fila, alcances);
    const editada = await this.db.transaction(async (tx) => {
      const [o] = await tx.update(ofertas).set({ ...fila, autoVencimiento: auto }).where(eq(ofertas.id, id)).returning();
      if (!o) throw new NotFoundException('Oferta inexistente.');
      await this.escribirHijas(tx, id, alcances, componentes);
      return o;
    });
    /* Lo que se sumó al alcance se fotografía ahora (ya no «al empezar»). */
    await this.fotoDe(id);
    return editada;
  }

  /** Atada a un registro de vencimiento: es por vencimiento (0187). */
  async marcarPorVencer(id: number) {
    await this.db.update(ofertas).set({ porVencer: true }).where(eq(ofertas.id, id));
  }

  /** Usada en ventas → se desactiva (el ticket viejo la referencia). */
  async borrar(id: number) {
    const [usada] = await this.db.select({ n: sql<number>`count(*)` })
      .from(ventaItems).where(eq(ventaItems.ofertaId, id));
    if (Number(usada?.n) > 0) {
      const [o] = await this.db.update(ofertas).set({ activa: false })
        .where(eq(ofertas.id, id)).returning();
      if (!o) throw new NotFoundException('Oferta inexistente.');
      return { ok: true, desactivada: true };
    }
    await this.db.delete(ofertas).where(eq(ofertas.id, id));
    return { ok: true, desactivada: false };
  }

  /**
   * Para validar al confirmar: las ofertas del ticket que exigen medio de pago
   * (la de ticket y, desde 3/12/2026, cualquier mecánica), con sus medios ya leídos.
   */
  async conMedios(ids: number[]) {
    if (!ids.length) return [];
    // Solo las del ticket que se está cobrando: traer la tabla entera para
    // descartarla en memoria era gratis con diez promos y no lo es con mil.
    const suyas = await this.db.select().from(ofertas).where(inArray(ofertas.id, ids));
    return suyas
      .map((o) => ({ id: o.id, nombre: o.nombre, tipo: o.tipo, medios: normalizarMedios(o.mediosPago.split(',')) }))
      .filter((o) => o.medios.length > 0);
  }
}

/**
 * Crear una oferta es tocar el precio de TODAS las cajas del sistema: el
 * catálogo del POS se la lleva al abrir el turno. Sin permiso, una promo de
 * "100% en la categoría Aceites" quedaba activa hasta que alguien la notara.
 *
 * La lectura queda abierta a sesión válida: el POS y Vencimientos la consumen.
 */
@Controller('ofertas')
export class OfertasController {
  constructor(private readonly svc: OfertasService) {}

  @Get() listar() { return this.svc.listar(); }

  /** Cuánto se usó cada oferta (19/11/2026): solo quien administra ofertas. Antes de `:id`. */
  @Get('uso') @Permiso('ventas.ofertas', 'ofertas') uso() { return this.svc.uso(); }

  /**
   * El costo real de cada artículo, para la rentabilidad de la vista previa.
   * El costo es el dato más sensible: además de administrar ofertas, hay que
   * poder ver costos (como en la rentabilidad de Ventas); si no, no viaja.
   */
  @Get('costos') @Permiso('ventas.ofertas', 'ofertas')
  costos(@Auth() sesion: Sesion) {
    if (!tienePermiso(sesion?.permisos ?? [], ['precios', 'compras.productos'])) return { ocultos: true, costos: {}, margen30: null };
    return this.svc.costos();
  }

  /** Los precios de la promo por cantidad mientras se arma (0259). Antes de `:id`. */
  @Post('cantidad/precios') @Permiso('ventas.ofertas', 'ofertas')
  previaCantidad(@Body() dto: PreviaCantidadDto) { return this.svc.previaCantidad(dto); }

  @Post() @Permiso('ventas.ofertas', 'ofertas')
  crear(@Body() dto: UpsertOfertaDto, @Auth() sesion: Sesion) { return this.svc.crear(dto, sesion.usuarioId); }

  @Patch(':id') @Permiso('ventas.ofertas', 'ofertas')
  editar(@Param('id', ParseIntPipe) id: number, @Body() dto: UpsertOfertaDto) {
    return this.svc.editar(id, dto);
  }

  @Delete(':id') @Permiso('ventas.ofertas', 'ofertas')
  borrar(@Param('id', ParseIntPipe) id: number) { return this.svc.borrar(id); }
}

@Module({
  imports: [ConfiguracionModule, ListasModule],
  controllers: [OfertasController],
  providers: [OfertasService],
  exports: [OfertasService],
})
export class OfertasModule {}
