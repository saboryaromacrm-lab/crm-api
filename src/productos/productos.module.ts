import {
  Body, Controller, Delete, ForbiddenException, Get, Inject, Injectable, Module, BadRequestException,
  NotFoundException, Param, ParseIntPipe, Patch, Post, Put, Query, Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { and, arrayOverlaps, asc, eq, gt, inArray, ne, or, sql } from 'drizzle-orm';
import { MAX_CODIGOS_ANTERIORES, codigosAnteriores } from './codigos-anteriores';
import { ALICUOTAS_TEXTO, esAlicuotaValida } from '../common/iva';
import { DRIZZLE, Database } from '../db/drizzle';
import { Auth, Permiso, type Sesion } from '../auth/auth.decoradores';
import { esJefe, ocultaCostoUnitario, tienePermiso } from '../auth/auth.guard';
import { ConfiguracionModule, ConfiguracionService } from '../configuracion/configuracion.module';
import { ListasModule, ListasService, exigirUnaListaGranel } from '../listas/listas.module';
import { PreciosModule, HistorialPreciosService } from '../precios/precios.module';
import { CatalogosModule } from '../catalogos/catalogos.module';
import { AuditoriaModule, AuditoriaService, type CambioAuditado } from '../auditoria/auditoria.module';
import {
  categorias, coffitMovimientos, comprobanteItems, envioCafeteriaItems, etiquetas, incidencias, listasVenta, marcas,
  modalidadesVenta, movimientos, pedidoCafeteriaItems, presentaciones, presupuestoItems, productoEtiquetas, productoListas,
  productoProveedorCostos, productoProveedores, productos, proveedores, stock, subcategorias, sucursales,
  transferenciaItems, vencimientos, ventaItems,
} from '../db/schema';
import { sincronizarProveedorCoffit } from './proveedorCoffit';
import { planAgregarALista, type ProductoParaAgregar } from './agregar-a-lista';
import { fotoDeProducto, fotosDeProductos } from '../web/ruta-imagen';
import {
  costoNetoEntry, costoNetoPresentacion, costoPrecioEntry, costosFormato, displaysDe, formatoActivo, formatoDeCosto,
  precioVentaFila, type OpcionesPrecio,
} from '../inventario/pricing';
import { PREFIJOS_INTERNOS, armarEan13, esEan13, secuenciaDe } from './ean13';
import { exportarProductos } from './exportar';
import { fechaQr } from '../arca/fecha';
import { costoCafe, costoUltimaFactura, cupoCafe } from '../cafeteria/cuenta';

/*
 * Las alícuotas legales de IVA viven en `common/iva`: es una lista cerrada a
 * propósito —tipear 2.1 en vez de 21 no da error y descalabra los precios en
 * silencio— y la usan también los comprobantes de compra. Estaba solo acá, así
 * que el alta de un comprobante aceptaba cualquier número.
 */

/** Ver `estadoProductoEnum`: activo → discontinuado → archivado, y vuelta. */
const ESTADOS_PRODUCTO = ['activo', 'discontinuado', 'archivado'] as const;

/**
 * Estados de stock que representan mercadería VIVA: la que todavía se puede
 * vender o está por moverse. Lo vencido y lo defectuoso no están acá — ya
 * salieron de circulación, y exigir que estén en cero para archivar dejaría
 * productos imposibles de archivar para siempre.
 */
const ESTADOS_STOCK_VIVO = ['disponible', 'comprometido', 'retenido', 'en_transito'] as const;

class CambiarEstadoDto {
  @IsIn(ESTADOS_PRODUCTO as unknown as string[]) estado!: 'activo' | 'discontinuado' | 'archivado';
  /** Por qué se da de baja. Lo lee quien decide si vale reactivarlo. */
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
}

class ArchivarLoteDto {
  @IsArray() ids!: number[];
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
}

/* ACCIONES EN LOTE desde Almacén › Existencias (13/10/2026, pedido del dueño). */
const MAX_LOTE = 1000;
class BajaLoteDto {
  @IsArray() @ArrayMaxSize(MAX_LOTE) @IsInt({ each: true }) ids!: number[];
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
}
/** Ausente = no tocar. La subcategoría tiene que ser de la categoría (la nueva, o la que ya tiene cada producto si no se cambia). */
class ClasificarLoteDto {
  @IsArray() @ArrayMaxSize(MAX_LOTE) @IsInt({ each: true }) ids!: number[];
  @IsOptional() @IsInt() marcaId?: number;
  @IsOptional() @IsInt() categoriaId?: number;
  @IsOptional() @IsInt() subcategoriaId?: number;
}

class UpsertProductoDto {
  @IsString() nombre!: string;
  @IsOptional() @IsString() descripcion?: string;

  @IsOptional() @IsString() codigoPropio?: string;
  @IsOptional() @IsString() codigoBarras?: string;
  /** Los códigos de barras anteriores (0241): ausente = se conservan los que tenía. */
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_CODIGOS_ANTERIORES) @IsString({ each: true }) codigosAnteriores?: string[];
  @IsOptional() @IsString() dun?: string;
  @IsOptional() @IsNumber() unidadesPorBulto?: number;

  /* El texto del cartel de góndola (0083). Nullable con intención:
   *   ausente → no se toca lo que había
   *   null    → volver a usar la marca / el nombre del producto
   *   ''      → esa línea NO se imprime (el cartel de la marca sola) */
  @IsOptional() @IsString() @MaxLength(60) etiquetaMarca?: string | null;
  @IsOptional() @IsString() @MaxLength(80) etiquetaNombre?: string | null;

  @IsOptional() @IsInt() marcaId?: number | null;
  @IsOptional() @IsInt() categoriaId?: number | null;
  @IsOptional() @IsInt() subcategoriaId?: number | null;
  @IsOptional() @IsArray() etiquetas?: number[];

  @IsOptional() @IsNumber() iva?: number;
  /* Los mismos valores que la configuración general (26/9/2026): aceptaba
   * cualquier entero, y un redondeo de $5.000 dejaba la góndola en cualquier
   * lado. null = hereda el general. */
  @IsOptional() @IsIn([0, 1, 10, 50, 100], { message: 'El redondeo va de a 0, 1, 10, 50 o 100.' }) redondeo?: number | null;
  /** % de merma al fraccionar (0110): sube el costo de los paquetes. 0 a 50. */
  @IsOptional() @IsNumber() @Min(0, { message: 'La merma no puede ser negativa.' }) @Max(50, { message: 'La merma va de 0 a 50%.' }) merma?: number;
  @IsOptional() @IsNumber() stockMin?: number;

  @IsOptional() @IsBoolean() publicado?: boolean;
  @IsOptional() @IsString() idExterno?: string;

  /**
   * Granel que NO se vende suelto: existe solo para fraccionarse (el "SOLO
   * STOCK" del sistema viejo). El POS no lo ofrece suelto y la venta lo
   * rechaza; sus presentaciones se venden normal.
   */
  @IsOptional() @IsBoolean() soloFraccionar?: boolean;

  /**
   * Uso exclusivo de Cafetería (0089): no se vende en el mostrador — sale solo
   * por el envío de Almacén › Cafetería. El POS lo muestra bloqueado con el
   * motivo y la venta lo rechaza en el confirm.
   */
  @IsOptional() @IsBoolean() soloCafeteria?: boolean;
  /** Lo elabora la cafetería (0097): habilita que llegue por un envío de
   *  entrada, y su costo lo declara ella en cada envío. */
  @IsOptional() @IsBoolean() origenCafeteria?: boolean;

  /** Solo en el alta: después el tipo no se cambia (hay stock atado a él). */
  @IsOptional() @IsBoolean() esGranel?: boolean;

  /**
   * Solo en el alta: el proveedor con el que llega el producto. Crea la
   * relación producto/proveedor de entrada, así el producto ya aparece en el
   * buscador de la factura de ese proveedor — sin este campo, la relación
   * recién nacería al cargar el primer comprobante y el filtro lo ocultaría.
   * Para sumar más proveedores después está el Formato de Compra del producto.
   */
  @IsOptional() @IsInt() proveedorId?: number;
  /** Costo de lista de ese proveedor, si ya se conoce (opcional): el de SU bulto (`cantidadFormato`). */
  @IsOptional() @IsNumber() costoInicial?: number;
  /**
   * Cuántas unidades (o kg, en granel) trae el bulto con que factura ese
   * proveedor (solo alta, con proveedorId; 1 si no viene). Con la factura a la
   * vista se sabe de entrada (21/11/2026: crear el producto desde la carga).
   */
  @IsOptional() @IsNumber() @Min(0.001, { message: 'El bulto del proveedor tiene que ser mayor que cero.' }) cantidadFormato?: number;
  /**
   * La ficha comercial del formato inicial (solo alta, con proveedorId): el
   * código con el que ESE proveedor llama al producto, su escala de descuentos
   * en cascada y su flete. Son los mismos campos del Formato de Compra — el
   * alta en dos etapas los pide de entrada para que el producto nazca completo.
   */
  @IsOptional() @IsString() @MaxLength(60) codigoProveedor?: string;
  @IsOptional() @IsNumber() @Min(0) @Max(100) descuento?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) descuento2?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) descuento3?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) descuento4?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) flete?: number;
}

/**
 * SOLO EL CARTEL: lo que acepta `PATCH /productos/:id/cartel` (0083).
 *
 * Es su propio DTO y no un subconjunto del de arriba justamente para que no
 * pueda crecer: con `whitelist: true` en el ValidationPipe global, cualquier
 * otro campo del body se descarta antes de llegar al servicio. Un endpoint que
 * alcanza `ventas.cambios` no tiene por qué poder tocar costos ni códigos.
 */
class CartelDto {
  @IsOptional() @IsString() @MaxLength(60) etiquetaMarca?: string | null;
  @IsOptional() @IsString() @MaxLength(80) etiquetaNombre?: string | null;
}

/**
 * EL CONTROL DE STOCK DE UN PRODUCTO (0129). Obligatorio y de tres valores:
 * `true` controlar siempre, `false` no controlar, `null` como la configuración
 * general. Que falte es un error (no «dejar como estaba»): este endpoint no
 * hace otra cosa, y un pedido vacío que respondiera bien escondería un bug.
 */
class ControlStockDto {
  @IsIn([true, false, null], { message: 'El control de stock es «controlar», «no controlar» o «como la configuración general».' })
  controlStock!: boolean | null;
}
/** Lo de la tienda del producto (19/10/2026): lo que no viene, no se toca. */
class TiendaProductoDto {
  @IsOptional() @IsBoolean() destacado?: boolean;
  @IsOptional() @IsNumber() @Min(0) @Max(1_000_000) webStockMin?: number;
}

/**
 * IMPORTACIÓN MASIVA. El plan llega armado desde el navegador, que ya parseó
 * los archivos y mostró la vista previa: acá se valida contra la base y se
 * escribe. Las marcas y los rubros viajan por NOMBRE porque el que importa no
 * conoce los ids — el servidor reusa el que existe o lo crea.
 */
/** Tope de renglones por importación. Ver `importar()`. */
export const MAX_ITEMS_IMPORT = 3000;

class ImportarDto {
  @IsInt() proveedorId!: number;
  /*
   * SIN TOPE, esto era una transacción de decenas de miles de inserts
   * secuenciales con locks sobre `productos`, `marcas` y `categorias`: minutos
   * en los que nadie más puede guardar nada del catálogo. El límite del body son
   * 4 MB, que dan para unos 20.000 items. La masiva de precios ya se defiende con
   * un tope de 5000 filas; acá no había ninguno.
   *
   * 3000 es holgado: el catálogo entero del sistema viejo entró en 92 productos.
   */
  @IsArray() @ArrayMaxSize(MAX_ITEMS_IMPORT, {
    message: `Demasiados renglones en una sola importación (máximo ${MAX_ITEMS_IMPORT}). Partí el archivo.`,
  }) items!: any[];
}

/**
 * UN RENGLÓN DEL ARCHIVO DE COSTOS, sin nada del producto (23/9/2026). Es lo
 * que pidió el dueño: actualizar solo el formato de compra de un proveedor
 * sin volver a exportar ni a subir el listado de productos, que ya está
 * cargado. El único dato que identifica al producto es su código interno —
 * el mismo con el que ya existe en el catálogo.
 */
class CostoItemDto {
  @IsString() codigoPropio!: string;
  @IsOptional() @IsNumber() @Min(0) cantidad?: number;
  @IsOptional() @IsNumber() @Min(0) costo?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) descuento?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) descuento2?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) descuento3?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) descuento4?: number;
  @IsOptional() @IsNumber() @Min(0) flete?: number;
  @IsOptional() @IsIn(['lista', 'final']) modoCosto?: 'lista' | 'final';
  @IsOptional() @IsNumber() @Min(0) costoFinal?: number;
  @IsOptional() @IsString() @MaxLength(40) codigoProveedor?: string;
}

class ImportarCostosDto {
  @IsInt() proveedorId!: number;
  @IsArray() @ArrayMaxSize(MAX_ITEMS_IMPORT, {
    message: `Demasiados renglones en una sola importación (máximo ${MAX_ITEMS_IMPORT}). Partí el archivo.`,
  }) items!: CostoItemDto[];
}

/** Pasar artículos de una lista a otra (28/9/2026). */
/** Agregar productos a una lista de a muchos (ver `agregarALista`). */
class AgregarAListaDto {
  @IsInt() listaId!: number;
  @IsArray() @ArrayMaxSize(10000) @IsInt({ each: true }) productoIds!: number[];
  @IsNumber() @Min(0) @Max(10000) markup!: number;
  @IsNumber() @Min(0) @Max(100000) unidadesMinimas!: number;
  @IsOptional() @IsBoolean() pisar?: boolean;
  @IsOptional() @IsBoolean() simular?: boolean;
}

/** Sacar productos de una lista de a muchos (15/12/2026, pantalla ESPECIAL X3). */
class QuitarDeListaDto {
  @IsInt() listaId!: number;
  @IsArray() @ArrayMaxSize(10000) @IsInt({ each: true }) productoIds!: number[];
}

class MoverListaDto {
  @IsInt() origenId!: number;
  @IsInt() destinoId!: number;
  @IsArray() @ArrayMaxSize(10000) @IsInt({ each: true }) filaIds!: number[];
}

/** Una lista que la importación de formatos de venta tiene que CREAR. */
class ListaNuevaImportDto {
  @IsString() @MaxLength(60) clave!: string;
  @IsInt() modalidadId!: number;
  @IsInt() @Min(1) @Max(9999) numero!: number;
  @IsString() @MaxLength(80) nombre!: string;
}

/**
 * UN RENGLÓN DEL FORMATO DE VENTA A IMPORTAR (28/9/2026). El artículo llega
 * resuelto (la pantalla ya lo buscó, paquetes incluidos) y el servidor vuelve
 * a validar todo: existe, no está archivado, es del proveedor, el paquete es
 * de ese producto. La lista es `listaId` (existe) o `listaNueva` (la clave de
 * una de `listasNuevas`).
 */
class FormatoVentaImportDto {
  @IsInt() productoId!: number;
  @IsOptional() @IsInt() presentacionId?: number | null;
  @IsOptional() @IsInt() listaId?: number;
  @IsOptional() @IsString() @MaxLength(60) listaNueva?: string;
  @IsIn(['markup', 'precio']) modoPrecio!: 'markup' | 'precio';
  @IsOptional() @IsNumber() @Min(-99) @Max(100000) markup?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(1_000_000_000) precioFijo?: number;
  @IsOptional() @IsNumber() @Min(1) @Max(1_000_000) unidades?: number;
  @IsOptional() @IsString() @MaxLength(40) codigo?: string;
}

/** El archivo COMPLETO de formatos de venta trae ~7.000 renglones (29/9/2026). */
export const MAX_FORMATOS_VENTA = 10_000;

class ImportarFormatosVentaDto {
  /** Un proveedor… */
  @IsOptional() @IsInt() proveedorId?: number;
  /** …o el archivo completo, sin filtro de proveedor. Uno de los dos. */
  @IsOptional() @IsBoolean() todos?: boolean;
  @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => ListaNuevaImportDto)
  listasNuevas!: ListaNuevaImportDto[];
  @IsArray() @ArrayMaxSize(MAX_FORMATOS_VENTA, {
    message: `Demasiados renglones en una sola importación (máximo ${MAX_FORMATOS_VENTA}). Partí el archivo.`,
  }) @ValidateNested({ each: true }) @Type(() => FormatoVentaImportDto)
  items!: FormatoVentaImportDto[];
}

/**
 * UN RENGLÓN DEL ARCHIVO DE CLASIFICACIÓN (23/9/2026). Mismo espíritu que
 * `CostoItemDto`: el único dato que identifica al producto es su código
 * interno, y cada campo es OPCIONAL — una columna vacía significa "no tocar
 * esto", no "vaciarlo". Pensado para el ida y vuelta con el propio "Exportar
 * CSV": se exporta, se edita Categoría/Subcategoría/Etiquetas en la
 * planilla, y se vuelve a subir.
 */
class ClasificacionItemDto {
  @IsString() codigoPropio!: string;
  @IsOptional() @IsString() categoria?: string;
  @IsOptional() @IsString() subcategoria?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) etiquetas?: string[];
}

class ActualizarClasificacionDto {
  @IsArray() @ArrayMaxSize(MAX_ITEMS_IMPORT, {
    message: `Demasiados renglones en una sola importación (máximo ${MAX_ITEMS_IMPORT}). Partí el archivo.`,
  }) items!: ClasificacionItemDto[];
}

@Injectable()
export class ProductosService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly cfg: ConfiguracionService,
    private readonly listas: ListasService,
    private readonly evolucion: HistorialPreciosService,
    private readonly audit: AuditoriaService,
  ) {}

  /** Los productos elegidos, completos, para importar en otro ERP (ver exportar.ts). */
  exportar(ids: unknown, conFotos: boolean) {
    return exportarProductos(this.db, ids, conFotos);
  }

  /* ------------------------------ Armado ------------------------------ */

  /**
   * Arma N productos con SIETE consultas, no siete por producto. `list()` corre
   * cada vez que se abre Compras: con la versión anterior (una tanda de
   * consultas por fila) el catálogo se ponía más lento con cada alta.
   *
   * `get()` reusa esto mismo con un solo producto, así que hay una sola forma
   * de armar la respuesta y no pueden divergir.
   */
  /**
   * `verCostos`: si es false, la respuesta sale SIN los costos de compra ni los
   * márgenes. Ver el recorte al final de este método.
   */
  private async assembleMany(prods: any[], verCostos = true, ocultarUnitario = false) {
    if (!prods.length) return [];
    const ids = prods.map((p) => p.id);
    const solo = ids.length === 1 ? ids[0] : null;
    // Con un solo producto se filtra en la base; con todos, traer la tabla
    // entera y cruzar en memoria sale más barato que N consultas filtradas.
    const filtro = (col: any) => (solo != null ? eq(col, solo) : undefined);

    const [pres, provs, formato, etqs, cfg, cat, cats, fotos] = await Promise.all([
      this.db.select().from(presentaciones).where(filtro(presentaciones.productoId)),
      this.db.select().from(productoProveedores).where(filtro(productoProveedores.productoId)),
      solo != null ? this.listas.formatoDe(solo) : this.listas.formatoTodos(),
      this.db.select().from(productoEtiquetas).where(filtro(productoEtiquetas.productoId)),
      this.cfg.get('ventas'),
      this.listas.catalogo(),
      this.catalogoPlano(),
      fotosDeProductos(this.db, solo ?? undefined),
    ]);

    const activas = cat.listas.filter((l: any) => l.activa);
    const porListaId = new Map(activas.map((l: any) => [l.id, l]));
    const base = activas.find((l: any) => l.id === cfg.listaBaseId) || activas[0] || null;

    /** Agrupa por `productoId` una sola vez, para no filtrar la lista por fila. */
    const idx = (rows: any[]): Map<number, any[]> => {
      const m = new Map<number, any[]>();
      for (const r of rows) {
        const arr = m.get(r.productoId);
        if (arr) arr.push(r); else m.set(r.productoId, [r]);
      }
      return m;
    };
    const presDe = idx(pres);
    const provsDe = idx(provs);
    const formatoDe = idx(formato);
    const etqsDe = idx(etqs);
    /** Las filas de formato de venta de cada PAQUETE, aparte de las de su madre. */
    const formatoPresDe = new Map<number, any[]>();
    for (const f of formato) {
      if (!f.presentacionId) continue;
      const arr = formatoPresDe.get(f.presentacionId);
      if (arr) arr.push(f); else formatoPresDe.set(f.presentacionId, [f]);
    }

    /**
     * FORMATO DE VENTA hecho precio: las filas de algo que se vende, con la
     * identidad de su lista y los tres precios ya derivados.
     *
     * Lo usan la madre y cada paquete sin distinción — un paquete es la misma
     * cosa con otro costo (el del kilo × su tamaño). Que el armado sea uno es lo
     * que evita que la madre y sus hijos deriven el precio de dos maneras.
     */
    const armarFormato = (filas: any[], costo: number, opts: OpcionesPrecio) => filas
      .filter((f: any) => porListaId.has(f.listaId))
      .map((f: any) => {
        const l: any = porListaId.get(f.listaId);
        const pv = precioVentaFila(costo, f, opts);
        return {
          listaId: f.listaId,
          modalidadId: l.modalidadId, modalidad: l.modalidad,
          numero: l.numero, nombre: l.nombre, etiqueta: l.etiqueta, orden: l.orden,
          modoPrecio: f.modoPrecio,
          markup: f.markup,
          precioFijo: f.precioFijo,
          unidades: f.unidades,
          codigoBarras: f.codigoBarras,
          unidadesMinimas: f.unidadesMinimas,
          precio: pv.netoUnitario,
          precioFinalUnitario: pv.finalUnitario,
          precioFinalFormato: pv.finalFormato,
        };
      })
      .sort((a: any, b: any) => a.orden - b.orden);

    /** El piso: lo que se paga sin que el ticket habilite nada. */
    const filaPiso = (listas: any[]) => listas.find((l) => l.listaId === base?.id) ?? listas[listas.length - 1] ?? null;

    return prods.map((prod) => {
      const mios = provsDe.get(prod.id) ?? [];
      const active = formatoDeCosto(prod, mios) as any;
      /* Dos costos (0072): `costoNeto` es el REAL (pantallas y valuación);
       * `costoPrecio` la base del markup, con la parte sin factura ya sin el
       * IVA que el negocio absorbe. Todo facturado = el mismo número. */
      const costoNeto = costoNetoEntry(active, prod.iva);
      const costoPrecio = costoPrecioEntry(active, prod.iva);
      // El redondeo del producto pisa al de configuración; null = heredar.
      const opts = { iva: prod.iva, redondeo: prod.redondeo ?? cfg.redondeoPrecio };

      // FORMATO DE VENTA del producto SUELTO: las filas sin presentación. Las de
      // sus paquetes van con cada paquete — si entraran acá, la madre mostraría
      // como propios los precios de sus hijos.
      const listas = armarFormato((formatoDe.get(prod.id) ?? []).filter((f: any) => !f.presentacionId), costoPrecio, opts);

      const misEtq = (etqsDe.get(prod.id) ?? []).map((e: any) => e.etiquetaId);

      return {
        ...prod,
        // Nombres resueltos: la pantalla no tiene que cruzar catálogos, y las
        // vistas que ya usaban `marca`/`categoria` como texto siguen andando.
        marca: cats.marca.get(prod.marcaId) ?? '',
        categoria: cats.categoria.get(prod.categoriaId) ?? '',
        subcategoria: cats.subcategoria.get(prod.subcategoriaId) ?? '',
        etiquetas: misEtq,
        etiquetasNombres: misEtq.map((id: number) => cats.etiqueta.get(id)).filter(Boolean),
        /** La foto de la tienda: la subida manda, la URL externa es el plan B (igual que el sitio). '' = sin foto. */
        fotoUrl: fotoDeProducto(prod, fotos),
        costoNeto,
        /*
         * Cada paquete con SU formato de venta y su costo derivado. `precio` es
         * el del piso, y es NULL cuando el paquete todavía no tiene ninguna
         * lista cargada: no es cero, es "no tiene precio" — el POS lo bloquea y
         * la etiqueta avisa antes de imprimir. Un cero se vendería.
         */
        presentaciones: (presDe.get(prod.id) ?? []).map((pr: any) => {
          // Los DOS costos de la madre, escalados: el real muestra, el otro cotiza.
          const costoPaquete = costoNetoPresentacion(costoNeto, pr.tamKg, prod.merma);
          const suyas = armarFormato(formatoPresDe.get(pr.id) ?? [], costoNetoPresentacion(costoPrecio, pr.tamKg, prod.merma), opts);
          const piso = filaPiso(suyas);
          return {
            ...pr,
            costoNeto: costoPaquete,
            listas: suyas,
            sinFormato: suyas.length === 0,
            precio: piso ? piso.precio : null,
            precioFinal: piso ? piso.precioFinalUnitario : null,
          };
        }),
        /*
         * FORMATO DE COMPRA: cada uno con su cadena ya derivada (lista →
         * descuentos → flete → neto → IVA), para que la pantalla solo muestre.
         *
         * SE RECORTA SEGÚN QUIÉN PREGUNTA. Acá viajan el costo de compra, los
         * cuatro descuentos, el flete y el costo neto — o sea el MARGEN de cada
         * producto. Este listado lo lee todo el sistema (el POS necesita los
         * precios), así que quedaba abierto a cualquier sesión mientras
         * `/precios/historial` —el mismo tipo de dato— estaba cerrado con
         * permiso. Era la inconsistencia de abrir las lecturas: se cerró una
         * puerta y quedó la otra.
         */
        formatosCompra: mios.map((pv: any) => (verCostos
          ? {
            ...pv,
            ...costosFormato(pv, prod.iva),
            costoNeto: costoNetoEntry(pv, prod.iva),
          }
          /*
           * Sin permiso se recortan LOS IMPORTES, no la fila entera. Lo
           * sensible es cuánto se paga, no de quién se compra: vaciar el arreglo
           * rompía en silencio todo filtro por proveedor —el del listado de
           * productos y el del explorador del catálogo del pedido, que hace
           * `formatosCompra.some(e => e.proveedorId === X)` y habría devuelto
           * cero resultados sin decir por qué.
           */
          : {
            id: pv.id,
            productoId: pv.productoId,
            proveedorId: pv.proveedorId,
            /** El tamaño del bulto ("la bolsa es de 20 kg") no es un importe. */
            cantidad: pv.cantidad,
            usarParaPrecio: pv.usarParaPrecio,
            codigoProveedor: pv.codigoProveedor,
          })),
        listas: verCostos ? listas : listas.map((l: any) => ({ ...l, markup: null })),
      };
    }).map((p: any) => {
      /* Sin ni el costo unitario (ver `ocultaCostoUnitario`): solo el del café
       * viaja, que es el suyo. Los paquetes pierden también el markup. */
      if (!ocultarUnitario || p.origenCafeteria) return p;
      return {
        ...p,
        costoNeto: null,
        presentaciones: (p.presentaciones ?? []).map((pr: any) => ({
          ...pr, costoNeto: null, listas: (pr.listas ?? []).map((l: any) => ({ ...l, markup: null })),
        })),
      };
    });
  }

  /** Diccionarios id → nombre de los cuatro catálogos, para resolver sin joins. */
  private async catalogoPlano() {
    const [ms, cs, ss, es] = await Promise.all([
      this.db.select({ id: marcas.id, nombre: marcas.nombre }).from(marcas),
      this.db.select({ id: categorias.id, nombre: categorias.nombre }).from(categorias),
      this.db.select({ id: subcategorias.id, nombre: subcategorias.nombre }).from(subcategorias),
      this.db.select({ id: etiquetas.id, nombre: etiquetas.nombre }).from(etiquetas),
    ]);
    const mapa = (rows: { id: number; nombre: string }[]) => new Map(rows.map((r) => [r.id, r.nombre]));
    return { marca: mapa(ms), categoria: mapa(cs), subcategoria: mapa(ss), etiqueta: mapa(es) };
  }

  async list(verCostos = true, ocultarUnitario = false) {
    const rows = await this.db.select().from(productos).orderBy(productos.id);
    return this.assembleMany(rows, verCostos, ocultarUnitario);
  }

  async get(id: number, verCostos = true, ocultarUnitario = false) {
    const [p] = await this.db.select().from(productos).where(eq(productos.id, id)).limit(1);
    if (!p) throw new NotFoundException('Producto inexistente.');
    const [armado] = await this.assembleMany([p], verCostos, ocultarUnitario);
    return armado;
  }

  /* ---------------------------- Validaciones ---------------------------- */

  /**
   * Los tres códigos del producto (propio, de barras, DUN) más los de las
   * presentaciones tienen que ser únicos ENTRE TODOS. Si dos cosas responden al
   * mismo código, el escáner de la caja queda sin desempate y termina cobrando
   * cualquier cosa.
   *
   * Los índices de la base garantizan la unicidad dentro de cada tabla; el
   * cruce entre `productos` y `presentaciones` solo se puede validar acá.
   *
   * Los CÓDIGOS ANTERIORES (0241) también identifican al producto en la caja:
   * los suyos no pueden ser de otro, y ninguno de sus códigos puede ser un
   * anterior de otro producto.
   */
  private async validarCodigos(dto: UpsertProductoDto, exceptoId?: number, anteriores: string[] = []) {
    const campos: [string, string][] = [
      ['código propio', (dto.codigoPropio ?? '').trim()],
      ['código de barras', (dto.codigoBarras ?? '').trim()],
      ['DUN', (dto.dun ?? '').trim()],
    ];
    const usados = campos.filter(([, v]) => v !== '');
    if (!usados.length && !anteriores.length) return;

    // Repetidos dentro del mismo formulario.
    const vistos = new Map<string, string>();
    for (const [etq, val] of usados) {
      const previo = vistos.get(val);
      if (previo) throw new BadRequestException(`El ${etq} y el ${previo} no pueden ser iguales.`);
      vistos.set(val, etq);
    }

    const valores = [...usados.map(([, v]) => v), ...anteriores];
    const condProd = or(
      inArray(productos.codigoPropio, valores),
      inArray(productos.codigoBarras, valores),
      inArray(productos.dun, valores),
      arrayOverlaps(productos.codigosAnteriores, valores),
    );
    const [choqueProd, choquePres] = await Promise.all([
      this.db.select({
        id: productos.id, nombre: productos.nombre,
        propio: productos.codigoPropio, barras: productos.codigoBarras, dun: productos.dun,
      })
        .from(productos)
        .where(exceptoId ? and(ne(productos.id, exceptoId), condProd) : condProd)
        .limit(1),
      this.db.select({ id: presentaciones.id, productoId: presentaciones.productoId })
        .from(presentaciones)
        .where(inArray(presentaciones.codigoBarras, valores))
        .limit(1),
    ]);
    const otro = choqueProd[0];
    if (otro) {
      /* Si el choque es solo con un código ANTERIOR del otro, decirlo: en su ficha no se ve como el de barras. */
      if (!valores.some((v) => v === otro.propio || v === otro.barras || v === otro.dun)) {
        throw new BadRequestException(`Ese código es un código anterior del producto "${otro.nombre}": sacalo de su ficha primero.`);
      }
      throw new BadRequestException(`Ese código ya lo usa el producto "${otro.nombre}".`);
    }
    if (choquePres[0]) {
      throw new BadRequestException('Ese código ya lo usa una presentación de otro producto.');
    }
  }

  /** La subcategoría tiene que colgar de la categoría elegida. */
  private async validarClasificacion(dto: UpsertProductoDto) {
    if (!dto.subcategoriaId) return;
    const [sub] = await this.db.select().from(subcategorias)
      .where(eq(subcategorias.id, dto.subcategoriaId)).limit(1);
    if (!sub) throw new BadRequestException('Subcategoría inválida.');
    if (dto.categoriaId && sub.categoriaId !== dto.categoriaId) {
      throw new BadRequestException('La subcategoría no pertenece a esa categoría.');
    }
  }

  private validarIva(iva?: number) {
    if (iva == null) return;
    if (!esAlicuotaValida(iva)) {
      throw new BadRequestException(`Alícuota de IVA inválida. Las válidas son: ${ALICUOTAS_TEXTO}%.`);
    }
  }

  /**
   * TODOS los códigos que ya identifican algo, en un solo Set.
   *
   * Son TRES tablas y no una: el producto (su EAN, su código propio y el DUN
   * del bulto), la presentación fraccionada y el FORMATO DE VENTA (el EAN de la
   * caja). Las tres se escanean en la misma caja, así que un código repetido
   * entre ellas es una ambigüedad — y el único de la base no puede verlo porque
   * es por tabla.
   */
  private async codigosEnUso(): Promise<Set<string>> {
    const [prods, press, formatos] = await Promise.all([
      this.db.select({
        barras: productos.codigoBarras, propio: productos.codigoPropio, dun: productos.dun, anteriores: productos.codigosAnteriores,
      }).from(productos),
      this.db.select({ codigo: presentaciones.codigoBarras }).from(presentaciones),
      this.db.select({ codigo: productoListas.codigoBarras }).from(productoListas),
    ]);
    const set = new Set<string>();
    for (const p of prods) for (const c of [p.barras, p.propio, p.dun, ...(p.anteriores ?? [])]) if (c) set.add(c);
    for (const p of press) if (p.codigo) set.add(p.codigo);
    for (const f of formatos) if (f.codigo) set.add(f.codigo);
    return set;
  }

  /** Prefijo de la serie interna, salteando el que usa la balanza. */
  private async prefijoInterno() {
    let balanza = '20';
    try {
      const cfg: any = await this.cfg.get('ventas');
      balanza = String(cfg?.balanzaPrefijo || '20');
    } catch { /* sin config, el default de la balanza es 20 */ }
    return PREFIJOS_INTERNOS.find((p) => p !== balanza) ?? PREFIJOS_INTERNOS[0];
  }

  /**
   * Un EAN-13 propio LIBRE, para el botón "Generar" de la presentación.
   *
   * Sigue la secuencia de la serie (el mayor emitido + 1) en vez de sortear un
   * número: así los códigos internos quedan legibles y ordenados por antigüedad.
   * Igual se comprueba contra todos los códigos en uso antes de devolverlo — la
   * secuencia se puede haber saltado a mano, y dos altas al mismo tiempo pueden
   * pedir el mismo número (el único de la base es la última palabra).
   */
  async siguienteEan13(excluir: string[] = []) {
    const prefijo = await this.prefijoInterno();
    const usados = await this.codigosEnUso();
    // Los que ya están en la pantalla y todavía no se guardaron: sin esto,
    // agregar tres presentaciones de una daba el mismo código tres veces.
    for (const c of excluir) if (c) usados.add(String(c).trim());
    let ultima = 0;
    for (const c of usados) {
      const sec = secuenciaDe(c, prefijo);
      if (sec != null && sec > ultima) ultima = sec;
    }
    for (let i = 1; i <= 1000; i += 1) {
      const codigo = armarEan13(prefijo, ultima + i);
      if (!usados.has(codigo)) return { codigo, prefijo };
    }
    throw new BadRequestException('No encontré un código libre en la serie interna. Avisá: hay que ampliar el prefijo.');
  }

  /**
   * Siguiente código propio libre. Mira solo los que son puramente numéricos:
   * si alguien cargó "ALF-001" a mano, no rompe la secuencia ni la hereda.
   */
  async siguienteCodigo() {
    const [r] = await this.db
      .select({ max: sql<string>`coalesce(max("codigo_propio"::bigint), 0)` })
      .from(productos)
      .where(sql`"codigo_propio" ~ '^[0-9]+$'`);
    return { codigo: String((Number(r?.max) || 0) + 1) };
  }

  /* ------------------------------ Escritura ------------------------------ */

  /** Campos comunes al alta y a la edición, ya normalizados. */
  /**
   * Guarda SOLO el texto del cartel. Mismo criterio de `undefined` / `null` /
   * `''` que `valores()`: lo que no viene no se toca, `null` vuelve al dato del
   * producto y `''` apaga esa línea.
   */
  async guardarCartel(id: number, dto: CartelDto) {
    const [p] = await this.db.select().from(productos).where(eq(productos.id, id)).limit(1);
    if (!p) throw new NotFoundException('Producto inexistente.');
    const limpiar = (v: string | null | undefined) => (v === null ? null : String(v).trim());
    const patch: any = {};
    if (dto.etiquetaMarca !== undefined) patch.etiquetaMarca = limpiar(dto.etiquetaMarca);
    if (dto.etiquetaNombre !== undefined) patch.etiquetaNombre = limpiar(dto.etiquetaNombre);
    if (!Object.keys(patch).length) return p;
    const [n] = await this.db.update(productos).set(patch).where(eq(productos.id, id)).returning();
    return n;
  }

  /**
   * EL CONTROL DE STOCK DE UN PRODUCTO (0129, 3/10/2026, pedido del dueño).
   *
   * Endpoint propio y no parte de la ficha: guardar la ficha manda el
   * formulario entero, y el control de stock se cambia con un check desde el
   * detalle — si viajara con la ficha, una ficha abierta antes del cambio lo
   * pisaría al guardarse. Acá no se toca ninguna otra cosa del producto.
   *
   * Queda en la auditoría (quién, cuándo, antes → después) en la MISMA
   * transacción: este dato decide si la caja frena una venta. Cambiarlo al
   * mismo valor no escribe nada.
   */
  /**
   * LO DE LA TIENDA DEL PRODUCTO (19/10/2026, antes en Tienda online ›
   * Productos del sitio): `destacado` arma el carrusel de la portada y
   * `webStockMin` es el piso de stock para la venta online. Queda en la
   * auditoría de la ficha, como el control de stock.
   */
  async cambiarTienda(id: number, dto: TiendaProductoDto, usuarioId: number | null) {
    if (dto.destacado == null && dto.webStockMin == null) throw new BadRequestException('Nada para cambiar.');
    return this.db.transaction(async (tx) => {
      const [p] = await tx.select({ id: productos.id, nombre: productos.nombre, destacado: productos.destacado, webStockMin: productos.webStockMin })
        .from(productos).where(eq(productos.id, id)).for('update');
      if (!p) throw new NotFoundException('Producto inexistente.');
      const nuevo = { destacado: dto.destacado ?? p.destacado, webStockMin: dto.webStockMin ?? p.webStockMin };
      const cambios: CambioAuditado[] = [];
      if (nuevo.destacado !== p.destacado) cambios.push({ entidad: 'producto', entidadId: id, ambito: 'Ficha', detalle: p.nombre, campo: 'Destacado en la tienda', antes: p.destacado ? 'Sí' : 'No', despues: nuevo.destacado ? 'Sí' : 'No', usuarioId });
      if (nuevo.webStockMin !== p.webStockMin) cambios.push({ entidad: 'producto', entidadId: id, ambito: 'Ficha', detalle: p.nombre, campo: 'Mínimo web', antes: String(p.webStockMin), despues: String(nuevo.webStockMin), usuarioId });
      if (cambios.length) {
        await tx.update(productos).set(nuevo).where(eq(productos.id, id));
        await this.audit.registrar(cambios, tx);
      }
      return { id, ...nuevo };
    });
  }

  async cambiarControlStock(id: number, valor: boolean | null, usuarioId: number | null) {
    return this.db.transaction(async (tx) => {
      const [p] = await tx.select({ id: productos.id, nombre: productos.nombre, controlStock: productos.controlStock })
        .from(productos).where(eq(productos.id, id)).for('update');
      if (!p) throw new NotFoundException('Producto inexistente.');
      const antes = p.controlStock ?? null;
      if (antes === valor) return { id, controlStock: antes, cambio: false };
      await tx.update(productos).set({ controlStock: valor }).where(eq(productos.id, id));
      const texto = (v: boolean | null) => (v === true ? 'Controlar siempre' : v === false ? 'No controlar' : 'Como la configuración general');
      await this.audit.registrar([{
        entidad: 'producto', entidadId: id, ambito: 'Ficha', detalle: p.nombre,
        campo: 'Control de stock', antes: texto(antes), despues: texto(valor), usuarioId,
      }], tx);
      return { id, controlStock: valor, cambio: true };
    });
  }

  private valores(dto: UpsertProductoDto, previo?: any) {
    /*
     * LAS DOS MARCAS DE CAFETERÍA SON EXCLUYENTES y se validan acá, sobre el
     * valor RESUELTO: `soloCafeteria` es lo que la cafetería CONSUME (no se
     * vende en el mostrador) y `origenCafeteria` es lo que la cafetería
     * PRODUCE (no se compra a un proveedor). Un producto que es las dos cosas
     * no tiene sentido y rompe los dos circuitos: el POS lo bloquea y a la vez
     * el envío de entrada lo ofrece.
     *
     * Sobre el valor resuelto y no sobre el `dto` porque una edición parcial
     * manda una sola marca: prender "lo elabora" en un producto que ya era
     * exclusivo dejaba las dos prendidas sin que nada las mirara juntas.
     */
    const soloCafeteria = dto.soloCafeteria ?? previo?.soloCafeteria ?? false;
    const origenCafeteria = dto.origenCafeteria ?? previo?.origenCafeteria ?? false;
    if (soloCafeteria && origenCafeteria) {
      throw new BadRequestException(
        'Un producto no puede ser las dos cosas: "uso exclusivo de Coffit" es lo que ella consume '
        + 'y "lo elabora Coffit" es lo que ella produce. Dejá una sola marca.',
      );
    }
    return {
      nombre: dto.nombre.trim(),
      descripcion: (dto.descripcion ?? previo?.descripcion ?? '').trim(),
      codigoPropio: (dto.codigoPropio ?? previo?.codigoPropio ?? '').trim(),
      codigoBarras: (dto.codigoBarras ?? previo?.codigoBarras ?? '').trim(),
      dun: (dto.dun ?? previo?.dun ?? '').trim(),
      unidadesPorBulto: Number(dto.unidadesPorBulto ?? previo?.unidadesPorBulto ?? 1) || 1,
      /* MISMO PATRÓN QUE `redondeo` de abajo, y por el mismo motivo: acá `??`
       * no sirve. Un `''` a propósito —la línea que no se imprime— es un valor
       * válido, y `??` solo lo dejaría pasar de casualidad; pero un `null`
       * explícito ("volvé a usar el nombre del producto") caería en `previo` y
       * el borrado no tendría efecto. Hay que mirar `undefined`. */
      etiquetaMarca: dto.etiquetaMarca === undefined
        ? (previo?.etiquetaMarca ?? null)
        : (dto.etiquetaMarca === null ? null : String(dto.etiquetaMarca).trim()),
      etiquetaNombre: dto.etiquetaNombre === undefined
        ? (previo?.etiquetaNombre ?? null)
        : (dto.etiquetaNombre === null ? null : String(dto.etiquetaNombre).trim()),
      marcaId: dto.marcaId ?? null,
      categoriaId: dto.categoriaId ?? null,
      subcategoriaId: dto.subcategoriaId ?? null,
      iva: dto.iva ?? previo?.iva ?? 21,
      stockMin: Number(dto.stockMin ?? previo?.stockMin ?? 0) || 0,
      // `undefined` = no lo mandaron (queda como estaba); `null` = heredar.
      redondeo: dto.redondeo === undefined ? (previo?.redondeo ?? null) : dto.redondeo,
      merma: dto.merma === undefined ? (Number(previo?.merma) || 0) : Math.round(Number(dto.merma) * 100) / 100,
      publicado: dto.publicado ?? previo?.publicado ?? false,
      soloFraccionar: dto.soloFraccionar ?? previo?.soloFraccionar ?? false,
      soloCafeteria,
      origenCafeteria,
      idExterno: (dto.idExterno ?? previo?.idExterno ?? '').trim(),
    };
  }

  /**
   * Siguiente código interno: el mayor numérico existente + 1. TODO producto
   * tiene código interno — es el que el negocio usa para buscar y para las
   * planillas; si el alta no lo trae, se asigna solo y no quedan huecos.
   */
  private async proximoCodigoPropio(): Promise<string> {
    const rows = await this.db.select({ c: productos.codigoPropio }).from(productos);
    let max = 1000;
    for (const r of rows) {
      const n = parseInt(r.c, 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
    return String(max + 1);
  }

  async create(dto: UpsertProductoDto) {
    if (dto.soloFraccionar && !dto.esGranel) {
      throw new BadRequestException('"Solo para fraccionar" es para productos a granel.');
    }
    this.validarIva(dto.iva);
    await this.validarClasificacion(dto);
    const anteriores = codigosAnteriores({ pedidos: dto.codigosAnteriores, propios: [dto.codigoBarras, dto.codigoPropio, dto.dun] });
    await this.validarCodigos(dto, undefined, anteriores);

    // Se valida ANTES de insertar: un proveedor inválido no puede dejar el
    // producto creado a medias, sin la relación que el alta prometía.
    if (dto.proveedorId && dto.origenCafeteria) {
      throw new BadRequestException('Lo que elabora Coffit queda con proveedor COFFIT: no se le elige otro.');
    }
    let prov: any = null;
    if (dto.proveedorId) {
      [prov] = await this.db.select().from(proveedores).where(eq(proveedores.id, Number(dto.proveedorId))).limit(1);
      if (!prov) throw new BadRequestException('El proveedor elegido no existe.');
    }

    const valores = { ...this.valores(dto), codigosAnteriores: anteriores };
    if (!valores.codigoPropio) valores.codigoPropio = await this.proximoCodigoPropio();
    const bultoFormato = Number(dto.cantidadFormato) > 0 ? Number(dto.cantidadFormato) : 1;
    if (prov && !dto.esGranel && !Number.isInteger(bultoFormato)) {
      throw new BadRequestException('El bulto de un producto entero va en unidades enteras.');
    }
    /* El bulto de la ficha se completa con el del formato, con la misma regla
       que al guardar formatos (25/8): solo si está vacío y es entero. */
    if (prov && !dto.esGranel && bultoFormato > 1 && !(Number(valores.unidadesPorBulto) > 1)) {
      valores.unidadesPorBulto = bultoFormato;
    }

    const [p] = await this.db.insert(productos).values({
      ...valores,
      tipo: dto.esGranel ? 'granel' : 'entero',
    }).returning();

    if (dto.etiquetas?.length) await this.setEtiquetas(p.id, dto.etiquetas);

    // La relación nace con el producto. Es la primera, así que fija el precio
    // (misma regla que la recepción: sin alternativa, no hay nada que elegir).
    if (prov) {
      await this.db.insert(productoProveedores).values({
        productoId: p.id,
        proveedorId: prov.id,
        cantidad: bultoFormato,
        costo: Number(dto.costoInicial) || 0,
        descuento: Number(dto.descuento) || 0,
        descuento2: Number(dto.descuento2) || 0,
        descuento3: Number(dto.descuento3) || 0,
        descuento4: Number(dto.descuento4) || 0,
        flete: Number(dto.flete) || 0,
        codigoProveedor: (dto.codigoProveedor ?? '').trim(),
        usarParaPrecio: true,
      });
    }
    /* Lo que elabora Coffit nace con proveedor COFFIT (ver proveedorCoffit.ts). */
    if (valores.origenCafeteria) await sincronizarProveedorCoffit(this.db, [p.id]);
    return this.get(p.id);
  }

  /* ============================ IMPORTACIÓN MASIVA ============================ *
   * Un catálogo entero (un proveedor, cientos de productos) en UNA transacción:
   * o entra todo o no entra nada. Sin esto, un choque de código en el producto
   * 60 dejaba 59 a medias y el segundo intento duplicaba.
   *
   * El PLAN llega armado desde el navegador (que ya mostró la vista previa):
   * acá se valida contra la base, se resuelven marcas y rubros por NOMBRE
   * —creando los que falten— y se escribe. Es IDEMPOTENTE por código interno:
   * lo que ya existe se saltea y se informa, nunca se sobreescribe (actualizar
   * costos es trabajo de la factura, no de una importación).
   */
  async importar(dto: ImportarDto) {
    const items = dto.items || [];
    if (!items.length) throw new BadRequestException('No hay nada para importar.');

    const [prov] = await this.db.select().from(proveedores)
      .where(eq(proveedores.id, Number(dto.proveedorId))).limit(1);
    if (!prov) throw new BadRequestException('El proveedor elegido no existe.');

    const listasActivas = new Set((await this.listas.listasActivas()).map((l: any) => l.id));

    /* ---- Qué NO se puede crear: se descarta antes de abrir la transacción ---- */
    const codigosPropios = items.map((x) => (x.producto?.codigoPropio ?? '').trim()).filter(Boolean);
    const yaEnBase = codigosPropios.length
      ? await this.db.select({
        id: productos.id, codigoPropio: productos.codigoPropio, nombre: productos.nombre, estado: productos.estado,
      }).from(productos).where(inArray(productos.codigoPropio, codigosPropios))
      : [];
    const existentes = new Map(yaEnBase.map((p) => [p.codigoPropio, p]));

    /* Qué productos ya tienen formato de compra, y de qué proveedores. Es lo
     * que decide el destino de un producto que YA EXISTE (26/8, migración):
     * un mismo producto viene en el catálogo de VARIOS proveedores, y la
     * versión anterior lo salteaba entero — el catálogo del segundo proveedor
     * dejaba el producto sin su formato de compra y nadie avisaba. Ahora el
     * existente se VINCULA: se le agrega el formato de compra de este
     * proveedor, sin tocar el precio (el primero que lo cargó lo sigue
     * fijando; este entra como alternativa con `usarParaPrecio: false`). */
    const idsExistentes = yaEnBase.map((p) => p.id);
    const formatosDeExistentes = idsExistentes.length
      ? await this.db.select({ productoId: productoProveedores.productoId, proveedorId: productoProveedores.proveedorId })
        .from(productoProveedores).where(inArray(productoProveedores.productoId, idsExistentes))
      : [];
    const provsDeProducto = new Map<number, Set<number>>();
    for (const f of formatosDeExistentes) {
      (provsDeProducto.get(f.productoId) ?? provsDeProducto.set(f.productoId, new Set()).get(f.productoId)!)
        .add(f.proveedorId);
    }

    // Todos los códigos de barras que ya usa el sistema (producto, presentación
    // o formato de venta): uno no puede identificar dos cosas distintas.
    const [barrasProd, barrasPres, barrasFmt] = await Promise.all([
      this.db.select({ c: productos.codigoBarras, d: productos.dun, a: productos.codigosAnteriores }).from(productos),
      this.db.select({ c: presentaciones.codigoBarras }).from(presentaciones),
      this.db.select({ c: productoListas.codigoBarras }).from(productoListas),
    ]);
    const barrasUsadas = new Set([
      ...barrasProd.flatMap((x) => [x.c, x.d, ...(x.a ?? [])]),
      ...barrasPres.map((x) => x.c),
      ...barrasFmt.map((x) => x.c),
    ].filter(Boolean));

    const saltados: { codigo: string; nombre: string; motivo: string }[] = [];
    const aCrear: any[] = [];
    const aVincular: { productoId: number; nombre: string; codigo: string; esPrimero: boolean; it: any }[] = [];
    const vistosCodigo = new Set<string>();
    const vistosBarras = new Set<string>();

    for (const it of items) {
      const p = it.producto || {};
      const codigo = (p.codigoPropio ?? '').trim();
      const nombre = (p.nombre ?? '').trim();
      if (!nombre) { saltados.push({ codigo, nombre, motivo: 'sin nombre' }); continue; }
      if (!codigo) { saltados.push({ codigo, nombre, motivo: 'sin código interno' }); continue; }
      const existente = existentes.get(codigo);
      if (existente) {
        /* Un archivado no se vincula en silencio: primero hay que decidir si
         * revive. Y el que ya tiene el formato de ESTE proveedor no tiene nada
         * que agregar — la actualización de costos es trabajo de la factura. */
        if (existente.estado === 'archivado') {
          saltados.push({ codigo, nombre, motivo: `ya existe como "${existente.nombre}" — archivado, hay que reactivarlo` });
        } else if (provsDeProducto.get(existente.id)?.has(prov.id)) {
          saltados.push({ codigo, nombre, motivo: `ya existe como "${existente.nombre}" y ya tiene el formato de este proveedor` });
        } else if (vistosCodigo.has(codigo)) {
          saltados.push({ codigo, nombre, motivo: 'código repetido en el archivo' });
        } else {
          vistosCodigo.add(codigo);
          aVincular.push({
            productoId: existente.id,
            nombre: existente.nombre,
            codigo,
            // Sin ningún formato previo no hay quién fije el precio: este pasa a fijarlo.
            esPrimero: !(provsDeProducto.get(existente.id)?.size),
            it,
          });
        }
        continue;
      }
      if (vistosCodigo.has(codigo)) { saltados.push({ codigo, nombre, motivo: 'código repetido en el archivo' }); continue; }
      if (!esAlicuotaValida(p.iva)) {
        saltados.push({ codigo, nombre, motivo: `IVA inválido (${p.iva}%)` });
        continue;
      }
      // Los códigos de barras del producto y de sus presentaciones, juntos.
      const barras = [p.codigoBarras, ...(it.presentaciones || []).map((x: any) => x.codigoBarras)]
        .map((c) => (c ?? '').trim()).filter(Boolean);
      const choca = barras.find((c) => barrasUsadas.has(c) || vistosBarras.has(c));
      if (choca) { saltados.push({ codigo, nombre, motivo: `el código de barras ${choca} ya está en uso` }); continue; }

      vistosCodigo.add(codigo);
      barras.forEach((c) => vistosBarras.add(c));
      aCrear.push(it);
    }

    if (!aCrear.length && !aVincular.length) {
      return { ok: true, creados: 0, vinculados: [], saltados, marcasCreadas: [], rubrosCreados: [] };
    }

    /* ---- Marcas y rubros por nombre: se reusa lo que hay, se crea lo que falta ---- */
    const marcasCreadas: string[] = [];
    const rubrosCreados: string[] = [];
    const ids: number[] = [];

    await this.db.transaction(async (tx) => {
      const clave = (s: string) => s.trim().toLowerCase();
      const marcaPorNombre = new Map(
        (await tx.select().from(marcas)).map((m: any) => [clave(m.nombre), m.id]),
      );
      const catPorNombre = new Map(
        (await tx.select().from(categorias)).map((c: any) => [clave(c.nombre), c.id]),
      );
      const subPorNombre = new Map(
        (await tx.select().from(subcategorias)).map((s: any) => [clave(s.nombre), s.id]),
      );

      const idMarca = async (nombre?: string) => {
        const n = (nombre ?? '').trim();
        if (!n) return null;
        if (marcaPorNombre.has(clave(n))) return marcaPorNombre.get(clave(n))!;
        const [m] = await tx.insert(marcas).values({ nombre: n }).returning();
        marcaPorNombre.set(clave(n), m.id);
        marcasCreadas.push(n);
        return m.id;
      };
      const idCategoria = async (nombre?: string) => {
        const n = (nombre ?? '').trim() || 'Alimentos';
        if (catPorNombre.has(clave(n))) return catPorNombre.get(clave(n))!;
        const [c] = await tx.insert(categorias).values({ nombre: n }).returning();
        catPorNombre.set(clave(n), c.id);
        rubrosCreados.push(n);
        return c.id;
      };
      const idSub = async (nombre: string | undefined, categoriaId: number) => {
        const n = (nombre ?? '').trim();
        if (!n) return null;
        if (subPorNombre.has(clave(n))) return subPorNombre.get(clave(n))!;
        const [s] = await tx.insert(subcategorias).values({ nombre: n, categoriaId }).returning();
        subPorNombre.set(clave(n), s.id);
        rubrosCreados.push(n);
        return s.id;
      };

      for (const it of aCrear) {
        const p = it.producto;
        const categoriaId = await idCategoria(p.categoriaNombre);
        const [creado] = await tx.insert(productos).values({
          nombre: p.nombre.trim(),
          descripcion: (p.descripcion ?? '').trim(),
          codigoPropio: p.codigoPropio.trim(),
          codigoBarras: (p.codigoBarras ?? '').trim(),
          dun: '',
          unidadesPorBulto: Math.max(1, Number(p.unidadesPorBulto) || 1),
          marcaId: await idMarca(p.marcaNombre),
          categoriaId,
          subcategoriaId: await idSub(p.subcategoriaNombre, categoriaId),
          iva: Number(p.iva),
          tipo: p.esGranel ? 'granel' : 'entero',
          publicado: !!p.publicado,
          idExterno: String(p.idExterno ?? '').trim(),
        }).returning();
        ids.push(creado.id);

        const f = it.formatoCompra || {};
        await tx.insert(productoProveedores).values({
          productoId: creado.id,
          proveedorId: prov.id,
          cantidad: Number(f.cantidad) > 0 ? Number(f.cantidad) : 1,
          costo: Number(f.costo) || 0,
          descuento: Number(f.descuento) || 0,
          descuento2: Number(f.descuento2) || 0,
          descuento3: Number(f.descuento3) || 0,
          descuento4: Number(f.descuento4) || 0,
          flete: Number(f.flete) || 0,
          modoCosto: f.modoCosto === 'final' ? 'final' : 'lista',
          costoFinal: Number(f.costoFinal) || 0,
          usarParaPrecio: true, // es el único formato del producto recién creado
          codigoProveedor: (f.codigoProveedor ?? '').trim(),
        });

        /*
         * El formato de venta se escribe con ESTE tx, no con `setFormato`: ese
         * abre su propia transacción y las filas quedarían fuera del "todo o
         * nada" (y podrían bloquearse entre sí). Los formatos importados no
         * llevan código de barras propio —los códigos viven en el producto y en
         * sus presentaciones—, así que no hay nada más que validar acá.
         */
        const filasVenta = (crudas: any[], presId: number | null) => {
          const vistas = new Set<number>();
          return (crudas || [])
            .filter((l: any) => listasActivas.has(Number(l.listaId)))
            .filter((l: any) => (l.modoPrecio === 'precio' ? Number(l.precioFijo) > 0 : true))
            .filter((l: any) => {
              const id = Number(l.listaId);
              if (vistas.has(id)) return false;
              vistas.add(id);
              return true;
            })
            .map((l: any) => ({
              productoId: creado.id,
              presentacionId: presId,
              listaId: Number(l.listaId),
              modoPrecio: (l.modoPrecio === 'precio' ? 'precio' : 'markup') as 'markup' | 'precio',
              markup: Number(l.markup) || 0,
              precioFijo: Number(l.precioFijo) || 0,
              unidades: Math.max(1, Number(l.unidades) || 1),
              codigoBarras: '',
              unidadesMinimas: Math.max(0, Number(l.unidadesMinimas) || 0),
            }));
        };

        const delProducto = filasVenta(it.listas, null);
        if (delProducto.length) await tx.insert(productoListas).values(delProducto);
        if (p.esGranel && delProducto.length > 1) await exigirUnaListaGranel(tx, [creado.id]);

        /*
         * Las presentaciones son del granel: en un producto entero no existen.
         * Cada una entra con SU formato de venta, que el archivo del sistema
         * viejo ya trae — allá el markup era por presentación (el kilo al 48%, el
         * de 250 g al 66%). Antes eso se traducía a un `recargo` sobre la madre;
         * ahora el modelo es el mismo que el del sistema viejo y el markup del
         * paquete entra tal cual. Se insertan de a una para usar el id que
         * devuelve cada una, sin depender del orden del insert múltiple.
         */
        if (p.esGranel) {
          for (const x of (it.presentaciones || [])) {
            if (!(Number(x.tamKg) > 0)) continue;
            const [row] = await tx.insert(presentaciones).values({
              productoId: creado.id,
              tamKg: Number(x.tamKg),
              codigoBarras: (x.codigoBarras ?? '').trim(),
            }).returning();
            const suyas = filasVenta(x.listas, row.id);
            if (suyas.length) await tx.insert(productoListas).values(suyas);
          }
        }
      }

      /* ---- Los EXISTENTES que este proveedor también vende (26/8) ----
       * Solo se les agrega el formato de compra de este proveedor: ni la ficha
       * ni el precio de venta se tocan — eso ya lo administra quien lo cargó
       * primero. `usarParaPrecio` solo si el producto no tenía ningún formato
       * (huérfano de costo): ahí este pasa a fijar el precio porque no hay
       * alternativa. */
      for (const v of aVincular) {
        const f = v.it.formatoCompra || {};
        await tx.insert(productoProveedores).values({
          productoId: v.productoId,
          proveedorId: prov.id,
          cantidad: Number(f.cantidad) > 0 ? Number(f.cantidad) : 1,
          costo: Number(f.costo) || 0,
          descuento: Number(f.descuento) || 0,
          descuento2: Number(f.descuento2) || 0,
          descuento3: Number(f.descuento3) || 0,
          descuento4: Number(f.descuento4) || 0,
          flete: Number(f.flete) || 0,
          modoCosto: f.modoCosto === 'final' ? 'final' : 'lista',
          costoFinal: Number(f.costoFinal) || 0,
          usarParaPrecio: v.esPrimero,
          codigoProveedor: (f.codigoProveedor ?? '').trim(),
        });
      }
    });

    // El primer precio de cada producto queda en la evolución: un solo snapshot
    // para todos, no uno por producto (son cientos).
    if (ids.length) await this.evolucion.snapshot(ids, 'inicial');

    return {
      ok: true,
      creados: ids.length,
      vinculados: aVincular.map((v) => ({ codigo: v.codigo, nombre: v.nombre, fijaPrecio: v.esPrimero })),
      saltados,
      marcasCreadas,
      rubrosCreados,
    };
  }

  /**
   * ACTUALIZAR SOLO COSTOS DE UN PROVEEDOR (23/9/2026), sin el listado de
   * productos. El pedido del dueño: cuando el catálogo ya está cargado, volver
   * a exportar y subir el maestro entero para cambiar un precio de lista es
   * doble trabajo — acá alcanza con el código, que es el mismo que el producto
   * ya tiene.
   *
   * Regla fijada con el dueño: si el producto YA tenía el formato de compra de
   * este proveedor, el archivo nuevo LO PISA (costo, descuentos, flete, código
   * del proveedor) — es una lista de precios que reemplaza a la anterior, no
   * una alternativa más. Si no lo tenía, se lo agrega.
   *
   * Un código que no matchea ningún producto NO CREA NADA: sin el maestro no
   * hay nombre, marca ni categoría de dónde sacarlo, y una ficha a medias es
   * peor que no importarla. Se informa aparte para que se cargue el producto
   * primero, en Compras › Productos.
   */
  async importarCostos(dto: ImportarCostosDto, usuarioId: number | null) {
    const items = dto.items || [];
    if (!items.length) throw new BadRequestException('No hay nada para importar.');

    const [prov] = await this.db.select().from(proveedores)
      .where(eq(proveedores.id, Number(dto.proveedorId))).limit(1);
    if (!prov) throw new BadRequestException('El proveedor elegido no existe.');

    const codigos = [...new Set(items.map((it) => (it.codigoPropio ?? '').trim()).filter(Boolean))];
    const encontrados = codigos.length
      ? await this.db.select({ id: productos.id, codigoPropio: productos.codigoPropio, nombre: productos.nombre, estado: productos.estado })
        .from(productos).where(inArray(productos.codigoPropio, codigos))
      : [];
    const porCodigo = new Map(encontrados.map((p) => [p.codigoPropio, p]));

    const idsEncontrados = encontrados.map((p) => p.id);
    const formatosDeEstos = idsEncontrados.length
      ? await this.db.select({ id: productoProveedores.id, productoId: productoProveedores.productoId, proveedorId: productoProveedores.proveedorId })
        .from(productoProveedores).where(inArray(productoProveedores.productoId, idsEncontrados))
      : [];
    const formatoDe = new Map(
      formatosDeEstos.filter((f) => f.proveedorId === prov.id).map((f) => [f.productoId, f.id]),
    );
    const cantidadFormatos = new Map<number, number>();
    for (const f of formatosDeEstos) cantidadFormatos.set(f.productoId, (cantidadFormatos.get(f.productoId) ?? 0) + 1);

    const noEncontrados: { codigo: string; motivo: string }[] = [];
    const saltados: { codigo: string; nombre: string; motivo: string }[] = [];
    const aActualizar: { id: number; productoId: number; nombre: string; codigo: string; it: CostoItemDto }[] = [];
    const aAgregar: { productoId: number; nombre: string; codigo: string; esPrimero: boolean; it: CostoItemDto }[] = [];
    const vistos = new Set<string>();

    for (const it of items) {
      const codigo = (it.codigoPropio ?? '').trim();
      if (!codigo) { noEncontrados.push({ codigo: '', motivo: 'renglón sin código' }); continue; }
      if (vistos.has(codigo)) { saltados.push({ codigo, nombre: '', motivo: 'código repetido en el archivo' }); continue; }
      const prod = porCodigo.get(codigo);
      if (!prod) {
        noEncontrados.push({ codigo, motivo: 'no hay ningún producto con este código — cargalo primero en Compras › Productos' });
        continue;
      }
      if (prod.estado === 'archivado') {
        saltados.push({ codigo, nombre: prod.nombre, motivo: 'está archivado — reactivalo antes de cargarle un costo' });
        continue;
      }
      /* COSTO EN CERO NO PISA (28/9/2026): un renglón del archivo con costo $0
       * reemplazaba el costo real del formato por cero, y con él el precio de
       * góndola si va por margen. La pantalla ya no lo manda; esto es lo que
       * se acepta. */
      const costoIt = it.modoCosto === 'final' ? Number(it.costoFinal) : Number(it.costo);
      if (!(costoIt > 0)) {
        saltados.push({ codigo, nombre: prod.nombre, motivo: 'el archivo trae costo $0 — no se pisa el costo que tiene' });
        continue;
      }
      vistos.add(codigo);
      const formatoId = formatoDe.get(prod.id);
      if (formatoId) {
        aActualizar.push({ id: formatoId, productoId: prod.id, nombre: prod.nombre, codigo, it });
      } else {
        aAgregar.push({ productoId: prod.id, nombre: prod.nombre, codigo, esPrimero: !cantidadFormatos.get(prod.id), it });
      }
    }

    if (!aActualizar.length && !aAgregar.length) {
      return { ok: true, actualizados: 0, agregados: [], noEncontrados, saltados };
    }

    const valores = (it: CostoItemDto) => ({
      cantidad: Number(it.cantidad) > 0 ? Number(it.cantidad) : 1,
      costo: Number(it.costo) || 0,
      descuento: Number(it.descuento) || 0,
      descuento2: Number(it.descuento2) || 0,
      descuento3: Number(it.descuento3) || 0,
      descuento4: Number(it.descuento4) || 0,
      flete: Number(it.flete) || 0,
      modoCosto: (it.modoCosto === 'final' ? 'final' : 'lista') as 'lista' | 'final',
      costoFinal: Number(it.costoFinal) || 0,
      codigoProveedor: (it.codigoProveedor ?? '').trim(),
    });

    await this.db.transaction(async (tx) => {
      for (const v of aActualizar) {
        await tx.update(productoProveedores).set(valores(v.it)).where(eq(productoProveedores.id, v.id));
      }
      for (const v of aAgregar) {
        await tx.insert(productoProveedores).values({
          productoId: v.productoId, proveedorId: prov.id, usarParaPrecio: v.esPrimero, ...valores(v.it),
        });
      }
    });

    /*
     * LA EVOLUCIÓN SE FIRMA, y con TODOS los tocados — actualizados y nuevos.
     * Sin esto el cambio de costo mueve el precio (si la lista es por margen)
     * pero no queda registrado en ningún lado, y el aviso de cambio de
     * precios nunca le llega al cajero. Es el mismo snapshot que dispara
     * `setFormatosCompra`, con la misma firma de autor.
     */
    const idsTocados = [...new Set([...aActualizar.map((v) => v.productoId), ...aAgregar.map((v) => v.productoId)])];
    if (idsTocados.length) {
      await this.evolucion.snapshot(idsTocados, 'formato_compra', {
        usuarioId, detalle: `Importación de costos · ${prov.nombre}`,
      });
    }
    await this.anotarImportacion(prov.id, 'Costos', `${aActualizar.length} actualizado(s) · ${aAgregar.length} agregado(s)`, usuarioId);

    return {
      ok: true,
      proveedor: prov.nombre,
      actualizados: aActualizar.map((v) => ({ codigo: v.codigo, nombre: v.nombre })),
      agregados: aAgregar.map((v) => ({ codigo: v.codigo, nombre: v.nombre, fijaPrecio: v.esPrimero })),
      noEncontrados,
      saltados,
    };
  }

  /**
   * ACTUALIZAR FORMATOS DE VENTA DE UN PROVEEDOR (28/9/2026), el hermano de
   * `importarCostos`. Toca SOLO `producto_listas`: markup o precio fijo, y de a
   * cuántas unidades se vende. Reglas fijadas con el dueño:
   *
   *  · Se importan todas las listas; la que no existe se CREA. Nace AL FINAL
   *    del orden de preferencia: entre las listas que un renglón habilita gana
   *    la de orden menor, y una lista recién importada no puede empezar a
   *    ganarle el precio a Minorista o Mayorista sin que nadie lo decida.
   *  · Solo productos que tienen a ESTE proveedor en su formato de compra.
   *  · FUSIÓN, no reemplazo: la lista que el producto tiene y el archivo no
   *    trae queda como está. De la fila existente se conservan el código de la
   *    caja y el mínimo de unidades — el archivo no los trae.
   *
   * Todo en UNA transacción (listas nuevas incluidas): o entra entero o no
   * entra nada.
   */
  async importarFormatosVenta(dto: ImportarFormatosVentaDto, usuarioId: number | null) {
    const items = dto.items || [];
    /* UN PROVEEDOR o TODOS (archivo completo, 29/9/2026). El archivo de ventas
       no trae proveedor: en modo todos no se filtra, y la importación se anota
       en la guía de CADA proveedor cuyos productos se tocaron. */
    const todos = dto.todos === true;
    if (!todos && !dto.proveedorId) throw new BadRequestException('Elegí el proveedor, o importá el archivo completo.');
    const [prov] = todos ? [null] : await this.db.select().from(proveedores)
      .where(eq(proveedores.id, Number(dto.proveedorId))).limit(1);
    if (!todos && !prov) throw new BadRequestException('El proveedor elegido no existe.');
    const quien = prov?.nombre ?? 'todos los proveedores';

    /* EL ARCHIVO YA COINCIDÍA: no hay nada que escribir, pero el proveedor
       quedó revisado. Se anota igual — si no, la guía lo mostraría como
       pendiente para siempre. */
    if (!items.length) {
      if (prov) await this.anotarImportacion(prov.id, 'Formatos de venta', 'sin cambios: el archivo ya coincidía', usuarioId);
      return { ok: true, proveedor: quien, listasCreadas: [], actualizados: 0, agregados: 0, saltados: [], proveedoresAnotados: prov ? 1 : 0 };
    }

    /* ---- Las listas: las que existen y las que hay que crear ---- */
    const activas = new Set((await this.listas.listasActivas()).map((l) => l.id));
    const mods = new Set((await this.db.select({ id: modalidadesVenta.id }).from(modalidadesVenta)).map((m) => m.id));
    const nuevas = new Map<string, ListaNuevaImportDto>();
    for (const n of dto.listasNuevas || []) {
      const clave = n.clave.trim();
      if (!clave || nuevas.has(clave)) throw new BadRequestException('Lista nueva sin clave o repetida.');
      if (!mods.has(n.modalidadId)) throw new BadRequestException(`La modalidad de la lista «${n.nombre}» no existe.`);
      if (!n.nombre.trim()) throw new BadRequestException('Cada lista nueva necesita un nombre.');
      nuevas.set(clave, n);
    }
    /* Una lista "nueva" que ya existe (otra importación la creó, o dos
       pestañas a la vez) se REUSA: importar dos veces no duplica listas. Si
       existe pero está dada de baja, se frena — reactivarla es una decisión. */
    const existentesNuevas = new Map<string, number>();
    for (const [clave, n] of nuevas) {
      const [ya] = await this.db.select().from(listasVenta)
        .where(and(eq(listasVenta.modalidadId, n.modalidadId), eq(listasVenta.numero, n.numero))).limit(1);
      if (ya && !ya.activa) {
        throw new BadRequestException(`La lista ${n.numero} de esa modalidad existe pero está dada de baja: reactivala en Ventas › Configuración › Formato de venta, o elegí otro destino.`);
      }
      if (ya) existentesNuevas.set(clave, ya.id);
    }

    /* ---- Los artículos: todo en pocas consultas, no una por renglón ---- */
    const ids = [...new Set(items.map((it) => Number(it.productoId)))];
    const presIds = [...new Set(items.map((it) => Number(it.presentacionId)).filter((x) => x > 0))];
    const [prods, delProvFilas, presFilas] = await Promise.all([
      this.db.select({ id: productos.id, nombre: productos.nombre, estado: productos.estado })
        .from(productos).where(inArray(productos.id, ids)),
      prov
        ? this.db.select({ productoId: productoProveedores.productoId }).from(productoProveedores)
          .where(and(inArray(productoProveedores.productoId, ids), eq(productoProveedores.proveedorId, prov.id)))
        : Promise.resolve([] as { productoId: number }[]),
      presIds.length
        ? this.db.select({ id: presentaciones.id, productoId: presentaciones.productoId })
          .from(presentaciones).where(inArray(presentaciones.id, presIds))
        : Promise.resolve([] as { id: number; productoId: number }[]),
    ]);
    const porId = new Map(prods.map((p) => [p.id, p]));
    const delProv = new Set(delProvFilas.map((f) => f.productoId));
    const presDe = new Map(presFilas.map((x) => [x.id, x.productoId]));

    const saltados: { codigo: string; nombre: string; motivo: string }[] = [];
    type Aplicar = { productoId: number; presentacionId: number | null; lista: { id?: number; clave?: string }; it: FormatoVentaImportDto };
    const aAplicar: Aplicar[] = [];
    const vistos = new Set<string>();
    for (const it of items) {
      const p = porId.get(Number(it.productoId));
      const codigo = (it.codigo ?? '').trim();
      const saltar = (motivo: string) => saltados.push({ codigo, nombre: p?.nombre ?? '', motivo });
      if (!p) { saltar('el producto no existe'); continue; }
      if (p.estado === 'archivado') { saltar('está archivado'); continue; }
      if (prov && !delProv.has(p.id)) { saltar(`no tiene a ${prov.nombre} en su formato de compra`); continue; }
      const presentacionId = Number(it.presentacionId) > 0 ? Number(it.presentacionId) : null;
      if (presentacionId != null && presDe.get(presentacionId) !== p.id) { saltar('el paquete no es de este producto'); continue; }
      let lista: { id?: number; clave?: string };
      if (it.listaId != null) {
        if (!activas.has(Number(it.listaId))) { saltar('la lista no existe o está dada de baja'); continue; }
        lista = { id: Number(it.listaId) };
      } else if (it.listaNueva && nuevas.has(it.listaNueva.trim())) {
        const clave = it.listaNueva.trim();
        lista = existentesNuevas.has(clave) ? { id: existentesNuevas.get(clave)! } : { clave };
      } else { saltar('renglón sin lista'); continue; }
      if (it.modoPrecio === 'precio' && !(Number(it.precioFijo) > 0)) { saltar('precio definido en $0'); continue; }
      const k = `${p.id}:${presentacionId ?? ''}:${lista.id ?? `n${lista.clave}`}`;
      if (vistos.has(k)) { saltar('renglón repetido'); continue; }
      vistos.add(k);
      aAplicar.push({ productoId: p.id, presentacionId, lista, it });
    }
    if (!aAplicar.length) return { ok: true, proveedor: quien, listasCreadas: [], actualizados: 0, agregados: 0, saltados, proveedoresAnotados: 0 };

    const listasCreadas: { id: number; nombre: string; numero: number }[] = [];
    let actualizados = 0;
    let agregados = 0;
    const LOTE = 1000;
    await this.db.transaction(async (tx) => {
      /* Las nuevas, al final del orden, de a 10 como las carga la pantalla. */
      const idDeClave = new Map<string, number>();
      const usadas = [...new Set(aAplicar.map((a) => a.lista.clave).filter(Boolean))] as string[];
      if (usadas.length) {
        const [{ max }] = await tx.select({ max: sql<number>`coalesce(max(${listasVenta.orden}), 0)` }).from(listasVenta);
        let orden = Number(max) || 0;
        for (const clave of usadas) {
          const n = nuevas.get(clave)!;
          orden += 10;
          const [l] = await tx.insert(listasVenta).values({
            modalidadId: n.modalidadId, numero: n.numero, nombre: n.nombre.trim(), orden, activa: true,
          }).returning();
          idDeClave.set(clave, l.id);
          listasCreadas.push({ id: l.id, nombre: n.nombre.trim(), numero: n.numero });
        }
      }

      /* LAS FILAS QUE YA EXISTEN, en una sola lectura (29/9/2026): antes era
         una consulta por renglón, y con el archivo completo eran miles. */
      const previas = await tx.select().from(productoListas)
        .where(inArray(productoListas.productoId, [...new Set(aAplicar.map((a) => a.productoId))]));
      const previaDe = new Map(previas.map((f) => [`${f.productoId}:${f.presentacionId ?? ''}:${f.listaId}`, f]));

      const aActualizar: { id: number; modo: string; markup: number; pf: number; u: number; cb: string }[] = [];
      const aInsertar: (typeof productoListas.$inferInsert)[] = [];
      for (const a of aAplicar) {
        const listaId = a.lista.id ?? idDeClave.get(a.lista.clave!)!;
        const previa = previaDe.get(`${a.productoId}:${a.presentacionId ?? ''}:${listaId}`);
        const unidades = Math.max(1, Number(a.it.unidades) || 1);
        const modo = a.it.modoPrecio === 'precio' ? 'precio' : 'markup';
        const markup = modo === 'precio' ? (previa?.markup ?? 0) : Number(a.it.markup) || 0;
        const precioFijo = modo === 'precio' ? Number(a.it.precioFijo) || 0 : (previa?.precioFijo ?? 0);
        if (previa) {
          /* El código propio es el de la CAJA: si el formato pasa a vender de
             a 1, ese código sería un segundo código del mismo artículo (la
             regla de `guardarFormato`). Se suelta. */
          aActualizar.push({ id: previa.id, modo, markup, pf: precioFijo, u: unidades, cb: unidades > 1 ? previa.codigoBarras : '' });
        } else {
          aInsertar.push({
            productoId: a.productoId, presentacionId: a.presentacionId, listaId,
            modoPrecio: modo as any, markup, precioFijo, unidades, codigoBarras: '', unidadesMinimas: 0,
          });
        }
      }
      for (let k = 0; k < aActualizar.length; k += LOTE) {
        const valores = sql.join(aActualizar.slice(k, k + LOTE).map((f) => sql`(${f.id}::int, ${f.modo}::text, ${f.markup}::double precision, ${f.pf}::double precision, ${f.u}::double precision, ${f.cb}::text)`), sql`, `);
        await tx.execute(sql`
          UPDATE producto_listas AS t
          SET modo_precio = v.modo::modo_precio, markup = v.markup, precio_fijo = v.pf, unidades = v.u, codigo_barras = v.cb
          FROM (VALUES ${valores}) AS v(id, modo, markup, pf, u, cb)
          WHERE t.id = v.id
        `);
      }
      for (let k = 0; k < aInsertar.length; k += LOTE) {
        await tx.insert(productoListas).values(aInsertar.slice(k, k + LOTE));
      }
      // Un granel con su fila de madre en otra lista quedaría con dos: se rechaza todo el archivo con los nombres.
      await exigirUnaListaGranel(tx, aInsertar.filter((x) => x.presentacionId == null).map((x) => x.productoId));
      actualizados = aActualizar.length;
      agregados = aInsertar.length;
    });

    // Markup nuevo = precio nuevo: queda en la evolución, firmada. (Los
    // paquetes todavía no tienen historial propio — ver `setListasPresentacion`.)
    const idsTocados = [...new Set(aAplicar.filter((a) => a.presentacionId == null).map((a) => a.productoId))];
    if (idsTocados.length) {
      await this.evolucion.snapshot(idsTocados, 'formato_venta', {
        usuarioId, detalle: `Importación de formatos de venta · ${quien}`,
      });
    }
    const resumen = `${actualizados} actualizado(s) · ${agregados} agregado(s)${listasCreadas.length ? ` · ${listasCreadas.length} lista(s) nueva(s)` : ''}`;
    let proveedoresAnotados = 0;
    if (prov) {
      await this.anotarImportacion(prov.id, 'Formatos de venta', resumen, usuarioId);
      proveedoresAnotados = 1;
    } else {
      /* Archivo completo: queda en la guía de cada proveedor tocado, con
         cuántos productos suyos entraron — así la guía los da por importados. */
      const porProv = await this.db.select({
        proveedorId: productoProveedores.proveedorId,
        n: sql<number>`count(distinct ${productoProveedores.productoId})::int`,
      }).from(productoProveedores)
        .where(inArray(productoProveedores.productoId, [...new Set(aAplicar.map((a) => a.productoId))]))
        .groupBy(productoProveedores.proveedorId);
      await this.audit.registrar(porProv.map((x) => ({
        entidad: 'proveedor', entidadId: x.proveedorId, ambito: 'Importación', campo: 'Formatos de venta',
        antes: '', despues: `archivo completo · ${x.n} producto(s) suyos`, usuarioId,
      })));
      proveedoresAnotados = porProv.length;
    }
    return { ok: true, proveedor: quien, listasCreadas, actualizados, agregados, saltados, proveedoresAnotados };
  }

  /**
   * PASAR ARTÍCULOS DE UNA LISTA A OTRA (28/9/2026, pedido del dueño). Reglas
   * fijadas con él:
   *
   *  · MOVER, no copiar: la fila del formato de venta cambia de lista y se
   *    lleva todo lo suyo (markup o precio fijo, unidades, código de la caja,
   *    mínimo). El artículo sale de la lista de origen.
   *  · SI YA ESTABA EN EL DESTINO, MANDA EL DESTINO: esa fila no se toca, y la
   *    del origen se borra (igual sale de la lista de origen).
   *
   * Candados: la lista BASE no se vacía desde acá — es el precio de góndola, y
   * sacarle artículos cambiaría la vidriera de golpe —; el destino tiene que
   * estar activo; y solo se mueven filas que DE VERDAD son de la lista de
   * origen (un id ajeno se ignora y se informa). Todo en una transacción.
   */
  async moverLista(dto: MoverListaDto, usuarioId: number | null) {
    const origenId = Number(dto.origenId);
    const destinoId = Number(dto.destinoId);
    if (origenId === destinoId) throw new BadRequestException('La lista de origen y la de destino son la misma.');
    const ids = [...new Set((dto.filaIds || []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
    if (!ids.length) throw new BadRequestException('No elegiste ningún artículo para mover.');

    const listas = await this.db.select().from(listasVenta).orderBy(asc(listasVenta.orden), asc(listasVenta.id));
    const origen = listas.find((l) => l.id === origenId);
    const destino = listas.find((l) => l.id === destinoId);
    if (!origen) throw new BadRequestException('La lista de origen no existe.');
    if (!destino || !destino.activa) throw new BadRequestException('La lista de destino no existe o está dada de baja.');
    const cfg: any = await this.cfg.get('ventas');
    const baseId = Number(cfg?.listaBaseId) || listas.filter((l) => l.activa)[0]?.id;
    if (origenId === baseId) {
      throw new BadRequestException('La lista base es el precio de góndola: no se vacía desde acá. Si querés cambiar cuál es la base, hacelo en Ventas › Configuración.');
    }
    const nombre = (l: any) => l.nombre || `lista ${l.numero}`;

    let movidos = 0;
    let yaEstaban = 0;
    let ignorados = 0;
    const productosTocados = new Set<number>();
    await this.db.transaction(async (tx) => {
      const filas = await tx.select().from(productoListas).where(inArray(productoListas.id, ids));
      const delOrigen = filas.filter((f) => f.listaId === origenId);
      ignorados = ids.length - delOrigen.length;
      if (!delOrigen.length) return;
      const prodIds = [...new Set(delOrigen.map((f) => f.productoId))];
      const enDestino = await tx.select({ productoId: productoListas.productoId, presentacionId: productoListas.presentacionId })
        .from(productoListas)
        .where(and(eq(productoListas.listaId, destinoId), inArray(productoListas.productoId, prodIds)));
      const yaEsta = new Set(enDestino.map((f) => `${f.productoId}:${f.presentacionId ?? ''}`));
      const aBorrar: number[] = [];
      const aMover: number[] = [];
      for (const f of delOrigen) {
        if (yaEsta.has(`${f.productoId}:${f.presentacionId ?? ''}`)) aBorrar.push(f.id); else aMover.push(f.id);
        productosTocados.add(f.productoId);
      }
      if (aBorrar.length) await tx.delete(productoListas).where(inArray(productoListas.id, aBorrar));
      if (aMover.length) {
        await tx.update(productoListas).set({ listaId: destinoId }).where(inArray(productoListas.id, aMover));
      }
      movidos = aMover.length;
      yaEstaban = aBorrar.length;
      await this.audit.registrar([{
        entidad: 'lista', entidadId: origenId, ambito: 'Formato de venta',
        detalle: `${nombre(origen)} → ${nombre(destino)}`, campo: 'Artículos movidos de lista',
        antes: `${delOrigen.length} fila(s) en ${nombre(origen)}`,
        despues: `${movidos} movida(s) a ${nombre(destino)} · ${yaEstaban} ya estaban ahí (se respetó el destino)`,
        usuarioId,
      }], tx);
    });
    if (productosTocados.size) {
      await this.evolucion.snapshot([...productosTocados], 'formato_venta', {
        usuarioId, detalle: `Movidos de ${nombre(origen)} a ${nombre(destino)}`,
      });
    }
    return { ok: true, movidos, yaEstaban, ignorados, origen: nombre(origen), destino: nombre(destino) };
  }

  /**
   * AGREGAR PRODUCTOS A UNA LISTA DE A MUCHOS (15/12/2026): la «venta de a 3»
   * de Lucas. Ver `agregar-a-lista.ts`. Con `simular` solo devuelve el plan
   * (la vista previa); sin él, graba en una transacción lo que el MISMO plan
   * dice. La lista base no se toca (es el precio de góndola) y el granel no
   * entra (se vende con una sola lista).
   */
  async agregarALista(dto: AgregarAListaDto, usuarioId: number | null) {
    const listaId = Number(dto.listaId);
    const markup = Number(dto.markup);
    const unidadesMinimas = Number(dto.unidadesMinimas) || 0;
    const pisar = dto.pisar === true;
    const ids = [...new Set((dto.productoIds || []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
    if (!ids.length) throw new BadRequestException('No hay productos para agregar.');
    if (!Number.isFinite(markup) || markup < 0) throw new BadRequestException('El markup tiene que ser un número de 0 en adelante.');

    const [lista] = await this.db.select().from(listasVenta).where(eq(listasVenta.id, listaId)).limit(1);
    if (!lista || !lista.activa) throw new BadRequestException('La lista no existe o está dada de baja.');
    const cfg: any = await this.cfg.get('ventas');
    const activas = await this.db.select().from(listasVenta).where(eq(listasVenta.activa, true)).orderBy(asc(listasVenta.orden), asc(listasVenta.id));
    const baseId = Number(cfg?.listaBaseId) || activas[0]?.id;
    if (listaId === baseId) {
      throw new BadRequestException('Esa es la lista base (el precio de góndola): no se carga de a muchos desde acá.');
    }
    const nombreLista = lista.nombre || `lista ${lista.numero}`;

    const leer = async (tx: any) => {
      const prods: any[] = [];
      const provs: any[] = [];
      const filas: any[] = [];
      for (let k = 0; k < ids.length; k += 2000) {
        const tramo = ids.slice(k, k + 2000);
        const [ps, pv, fs] = await Promise.all([
          tx.select().from(productos).where(inArray(productos.id, tramo)),
          tx.select().from(productoProveedores).where(inArray(productoProveedores.productoId, tramo)),
          tx.select().from(productoListas)
            .where(and(inArray(productoListas.productoId, tramo), sql`${productoListas.presentacionId} IS NULL`, inArray(productoListas.listaId, [listaId, baseId]))),
        ]);
        prods.push(...ps); provs.push(...pv); filas.push(...fs);
      }
      const marcasPorId = new Map((await tx.select({ id: marcas.id, nombre: marcas.nombre }).from(marcas)).map((m: any) => [m.id, m.nombre]));
      const items: ProductoParaAgregar[] = prods.map((p) => {
        const costoPrecio = costoPrecioEntry(formatoDeCosto(p, provs.filter((x) => x.productoId === p.id)) as any, p.iva);
        const opts = { iva: p.iva, redondeo: p.redondeo ?? cfg.redondeoPrecio };
        const suya = filas.find((f) => f.productoId === p.id && f.listaId === listaId) ?? null;
        const piso = filas.find((f) => f.productoId === p.id && f.listaId === baseId) ?? null;
        return {
          id: p.id, nombre: p.nombre, marca: (marcasPorId.get(p.marcaId) as string) ?? '', tipo: p.tipo, costoPrecio, opts,
          mostrador: piso ? precioVentaFila(costoPrecio, piso, opts).finalUnitario : null,
          actual: suya ? {
            id: suya.id,
            modoPrecio: suya.modoPrecio, markup: suya.markup, precioFijo: suya.precioFijo, unidadesMinimas: suya.unidadesMinimas,
            precioFinal: precioVentaFila(costoPrecio, suya, opts).finalUnitario,
          } as any : null,
        };
      });
      items.sort((a, b) => a.marca.localeCompare(b.marca) || a.nombre.localeCompare(b.nombre));
      return items;
    };

    if (dto.simular) {
      const plan = planAgregarALista(await leer(this.db), { markup, pisar });
      return { ok: true, lista: nombreLista, plan };
    }

    let agregados = 0;
    let actualizados = 0;
    const tocados: number[] = [];
    await this.db.transaction(async (tx) => {
      const items = await leer(tx);
      const plan = planAgregarALista(items, { markup, pisar });
      const nuevos = plan.filter((f) => f.estado === 'nuevo');
      const aPisar = plan.filter((f) => f.estado === 'actualiza');
      if (nuevos.length) {
        await tx.insert(productoListas).values(nuevos.map((f) => ({
          productoId: f.productoId, presentacionId: null, listaId, unidades: 1, codigoBarras: '',
          modoPrecio: 'markup' as const, markup, precioFijo: 0, unidadesMinimas,
        })));
      }
      for (const f of aPisar) {
        await tx.update(productoListas)
          .set({ modoPrecio: 'markup', markup, unidadesMinimas, unidades: 1 })
          .where(eq(productoListas.id, (f.actual as any).id));
      }
      agregados = nuevos.length;
      actualizados = aPisar.length;
      tocados.push(...nuevos.map((f) => f.productoId), ...aPisar.map((f) => f.productoId));
      if (!tocados.length) return;
      const marcasTxt = [...new Set(plan.map((f) => f.marca).filter(Boolean))];
      await this.audit.registrar([{
        entidad: 'lista', entidadId: listaId, ambito: 'Formato de venta',
        detalle: `${nombreLista} · ${marcasTxt.slice(0, 8).join(', ')}${marcasTxt.length > 8 ? ` y ${marcasTxt.length - 8} más` : ''}`,
        campo: 'Productos agregados de a muchos',
        antes: '',
        despues: `${agregados} agregado(s)${actualizados ? ` · ${actualizados} actualizado(s)` : ''} al ${markup}% · desde ${unidadesMinimas} u.`,
        usuarioId,
      }], tx);
    });
    if (tocados.length) {
      await this.evolucion.snapshot(tocados, 'formato_venta', { usuarioId, detalle: `Agregados a ${nombreLista} al ${markup}%` });
    }
    return { ok: true, agregados, actualizados, lista: nombreLista };
  }

  /**
   * SACAR PRODUCTOS DE UNA LISTA DE A MUCHOS (15/12/2026, pantalla ESPECIAL X3).
   * Solo la fila del producto (no la de sus paquetes) y nunca de la lista base:
   * sin la base el producto se queda sin precio de góndola.
   */
  async quitarDeLista(dto: QuitarDeListaDto, usuarioId: number | null) {
    const listaId = Number(dto.listaId);
    const ids = [...new Set((dto.productoIds || []).map(Number).filter((x) => Number.isInteger(x) && x > 0))];
    if (!ids.length) throw new BadRequestException('No elegiste ningún producto para sacar.');
    const [lista] = await this.db.select().from(listasVenta).where(eq(listasVenta.id, listaId)).limit(1);
    if (!lista) throw new BadRequestException('La lista no existe.');
    const cfg: any = await this.cfg.get('ventas');
    const activas = await this.db.select().from(listasVenta).where(eq(listasVenta.activa, true)).orderBy(asc(listasVenta.orden), asc(listasVenta.id));
    const baseId = Number(cfg?.listaBaseId) || activas[0]?.id;
    if (listaId === baseId) throw new BadRequestException('Esa es la lista base (el precio de góndola): no se vacía desde acá.');
    const nombreLista = lista.nombre || `lista ${lista.numero}`;

    let quitados = 0;
    const tocados: number[] = [];
    await this.db.transaction(async (tx) => {
      const filas = await tx.select({ id: productoListas.id, productoId: productoListas.productoId }).from(productoListas)
        .where(and(eq(productoListas.listaId, listaId), inArray(productoListas.productoId, ids), sql`${productoListas.presentacionId} IS NULL`));
      if (!filas.length) return;
      await tx.delete(productoListas).where(inArray(productoListas.id, filas.map((f) => f.id)));
      quitados = filas.length;
      tocados.push(...new Set(filas.map((f) => f.productoId)));
      await this.audit.registrar([{
        entidad: 'lista', entidadId: listaId, ambito: 'Formato de venta', detalle: nombreLista,
        campo: 'Productos sacados de a muchos', antes: `${quitados} producto(s) en ${nombreLista}`, despues: 'Sacados de la lista', usuarioId,
      }], tx);
    });
    if (tocados.length) {
      await this.evolucion.snapshot(tocados, 'formato_venta', { usuarioId, detalle: `Sacados de ${nombreLista}` });
    }
    return { ok: true, quitados, lista: nombreLista };
  }

  /**
   * LA GUÍA DE IMPORTACIONES POR PROVEEDOR (28/9/2026, pedido del dueño: "son
   * muchos proveedores y me voy a perder"). Cada importación de costos o de
   * formatos de venta deja una fila en la AUDITORÍA del proveedor — la misma
   * tabla que ya lista su pestaña Auditoría, así que no hizo falta una tabla
   * nueva — y acá se lee la última de cada tipo.
   *
   * Lo importado ANTES de que existiera la anotación se reconstruye de la
   * evolución de precios, que ya firmaba "Importación de … · <proveedor>".
   * Es la mejor evidencia que hay: una importación que no movió ningún
   * precio no dejó rastro ahí, y por eso esa fuente se marca aparte.
   */
  private async anotarImportacion(proveedorId: number, campo: 'Costos' | 'Formatos de venta', resumen: string, usuarioId: number | null) {
    await this.audit.registrar([{
      entidad: 'proveedor', entidadId: proveedorId, ambito: 'Importación', campo, antes: '', despues: resumen, usuarioId,
    }]);
  }

  async importacionesPorProveedor() {
    const anotadas = await this.db.execute(sql`
      SELECT DISTINCT ON (a.entidad_id, a.campo) a.entidad_id AS proveedor_id, a.campo, to_json(a.fecha) #>> '{}' AS fecha, a.despues AS resumen, u.nombre AS usuario
      FROM auditoria a LEFT JOIN usuarios u ON u.id = a.usuario_id
      WHERE a.entidad = 'proveedor' AND a.ambito = 'Importación'
      ORDER BY a.entidad_id, a.campo, a.fecha DESC
    `);
    const deHistorial = await this.db.execute(sql`
      SELECT p.id AS proveedor_id,
             CASE WHEN h.detalle LIKE 'Importación de costos · %' THEN 'Costos' ELSE 'Formatos de venta' END AS campo,
             to_json(max(h.fecha)) #>> '{}' AS fecha
      FROM precio_historial h
      JOIN proveedores p ON h.detalle IN ('Importación de costos · ' || p.nombre, 'Importación de formatos de venta · ' || p.nombre)
      GROUP BY 1, 2
    `);
    const porProv = new Map<number, any>();
    const lugar = (id: number) => {
      if (!porProv.has(id)) porProv.set(id, { proveedorId: id, costos: null, formatos: null });
      return porProv.get(id);
    };
    const clave = (campo: string) => (campo === 'Costos' ? 'costos' : 'formatos');
    for (const r of deHistorial.rows as any[]) {
      lugar(Number(r.proveedor_id))[clave(r.campo)] = { fecha: r.fecha, usuario: null, resumen: '', fuente: 'historial' };
    }
    // La anotación manda sobre el historial: es la importación en sí.
    for (const r of anotadas.rows as any[]) {
      const l = lugar(Number(r.proveedor_id));
      const previa = l[clave(r.campo)];
      if (!previa || previa.fuente === 'historial' || new Date(r.fecha) >= new Date(previa.fecha)) {
        l[clave(r.campo)] = { fecha: r.fecha, usuario: r.usuario ?? null, resumen: r.resumen ?? '', fuente: 'importacion' };
      }
    }
    return [...porProv.values()];
  }

  /**
   * ACTUALIZAR CATEGORÍA Y ETIQUETAS DE MUCHOS PRODUCTOS, SIN EL MAESTRO
   * (23/9/2026). El pedido del dueño después de "Actualizar costos": no
   * quería reexportar el catálogo entero del sistema viejo para retocar
   * cómo están clasificados. Pensado para el mismo archivo que ya genera
   * "Exportar CSV" — se exporta, se editan las columnas Categoría,
   * Subcategoría y Etiquetas en la planilla, y se vuelve a subir.
   *
   * Igual que `importarCostos`: matchea por código interno contra lo que ya
   * existe y NO CREA PRODUCTOS — un código sin match queda en
   * `noEncontrados` para cargarlo primero en Compras › Productos.
   *
   * Cada columna es independiente y OPCIONAL: una celda vacía significa "no
   * tocar este campo", nunca "vaciarlo". Mandar categoría sin etiquetas deja
   * las etiquetas como estaban, y viceversa — así una planilla que solo
   * trae la columna Etiquetas llena no le pisa la categoría a nadie.
   *
   * Etiquetas SÍ reemplaza el juego completo del producto cuando la columna
   * viene con algo: es la misma semántica que ya tiene el selector de la
   * ficha (`setEtiquetas`), y una fusión aditiva sorprendería más de lo que
   * ayudaría (¿cómo se saca una etiqueta por planilla, si no?).
   *
   * Categoría y etiqueta que no existen se CREAN por nombre, igual que hace
   * el alta de un producto nuevo — es lo que evita que la primera vez que
   * alguien tipeó "Sin TACC" en la ficha y ahora escribe "sin tacc" en la
   * planilla, tenga que ir a buscar el nombre exacto.
   */
  async actualizarClasificacion(dto: ActualizarClasificacionDto) {
    const items = dto.items || [];
    if (!items.length) throw new BadRequestException('No hay nada para importar.');

    const codigos = [...new Set(items.map((it) => (it.codigoPropio ?? '').trim()).filter(Boolean))];
    const encontrados = codigos.length
      ? await this.db.select({ id: productos.id, codigoPropio: productos.codigoPropio, nombre: productos.nombre, estado: productos.estado })
        .from(productos).where(inArray(productos.codigoPropio, codigos))
      : [];
    const porCodigo = new Map(encontrados.map((p) => [p.codigoPropio, p]));

    const noEncontrados: { codigo: string; motivo: string }[] = [];
    const saltados: { codigo: string; nombre: string; motivo: string }[] = [];
    const aAplicar: { productoId: number; nombre: string; codigo: string; it: ClasificacionItemDto }[] = [];
    const vistos = new Set<string>();

    for (const it of items) {
      const codigo = (it.codigoPropio ?? '').trim();
      if (!codigo) { noEncontrados.push({ codigo: '', motivo: 'renglón sin código' }); continue; }
      if (vistos.has(codigo)) { saltados.push({ codigo, nombre: '', motivo: 'código repetido en el archivo' }); continue; }
      const prod = porCodigo.get(codigo);
      if (!prod) {
        noEncontrados.push({ codigo, motivo: 'no hay ningún producto con este código — cargalo primero en Compras › Productos' });
        continue;
      }
      if (prod.estado === 'archivado') {
        saltados.push({ codigo, nombre: prod.nombre, motivo: 'está archivado — reactivalo antes de reclasificarlo' });
        continue;
      }
      const tocaAlgo = (it.categoria ?? '').trim() || (it.subcategoria ?? '').trim() || (it.etiquetas ?? []).some((e) => e.trim());
      if (!tocaAlgo) { saltados.push({ codigo, nombre: prod.nombre, motivo: 'sin categoría, subcategoría ni etiquetas en el renglón' }); continue; }
      vistos.add(codigo);
      aAplicar.push({ productoId: prod.id, nombre: prod.nombre, codigo, it });
    }

    if (!aAplicar.length) return { ok: true, actualizados: [], categoriasCreadas: [], etiquetasCreadas: [], noEncontrados, saltados };

    const categoriasCreadas: string[] = [];
    const etiquetasCreadas: string[] = [];
    const clave = (s: string) => s.trim().toLowerCase();

    await this.db.transaction(async (tx) => {
      const catPorNombre = new Map((await tx.select().from(categorias)).map((c: any) => [clave(c.nombre), c]));
      const subPorNombre = new Map((await tx.select().from(subcategorias)).map((s: any) => [`${s.categoriaId}:${clave(s.nombre)}`, s]));
      const etqPorNombre = new Map((await tx.select().from(etiquetas)).map((e: any) => [clave(e.nombre), e]));

      const idCategoria = async (nombre: string) => {
        const k = clave(nombre);
        if (catPorNombre.has(k)) return catPorNombre.get(k)!.id;
        const [c] = await tx.insert(categorias).values({ nombre: nombre.trim() }).returning();
        catPorNombre.set(k, c);
        categoriasCreadas.push(c.nombre);
        return c.id;
      };
      const idSubcategoria = async (nombre: string, categoriaId: number) => {
        const k = `${categoriaId}:${clave(nombre)}`;
        if (subPorNombre.has(k)) return subPorNombre.get(k)!.id;
        const [s] = await tx.insert(subcategorias).values({ nombre: nombre.trim(), categoriaId }).returning();
        subPorNombre.set(k, s);
        return s.id;
      };
      const idEtiqueta = async (nombre: string) => {
        const k = clave(nombre);
        if (etqPorNombre.has(k)) return etqPorNombre.get(k)!.id;
        const [e] = await tx.insert(etiquetas).values({ nombre: nombre.trim() }).returning();
        etqPorNombre.set(k, e);
        etiquetasCreadas.push(e.nombre);
        return e.id;
      };

      for (const v of aAplicar) {
        const catNombre = (v.it.categoria ?? '').trim();
        const subNombre = (v.it.subcategoria ?? '').trim();
        const patch: Record<string, unknown> = {};
        if (catNombre) {
          const categoriaId = await idCategoria(catNombre);
          patch.categoriaId = categoriaId;
          // La subcategoría solo se puede resolver colgada de UNA categoría:
          // si el renglón no trae categoría, no hay de dónde colgarla y se
          // ignora en silencio antes que adivinar mal.
          if (subNombre) patch.subcategoriaId = await idSubcategoria(subNombre, categoriaId);
        }
        if (Object.keys(patch).length) {
          await tx.update(productos).set(patch).where(eq(productos.id, v.productoId));
        }

        const nombresEtq = (v.it.etiquetas ?? []).map((e) => e.trim()).filter(Boolean);
        if (nombresEtq.length) {
          const ids = new Set<number>();
          for (const n of nombresEtq) ids.add(await idEtiqueta(n));
          await tx.delete(productoEtiquetas).where(eq(productoEtiquetas.productoId, v.productoId));
          await tx.insert(productoEtiquetas).values([...ids].map((etiquetaId) => ({ productoId: v.productoId, etiquetaId })));
        }
      }
    });

    return {
      ok: true,
      actualizados: aAplicar.map((v) => ({ codigo: v.codigo, nombre: v.nombre })),
      categoriasCreadas,
      etiquetasCreadas,
      noEncontrados,
      saltados,
    };
  }

  async update(id: number, dto: UpsertProductoDto, usuarioId?: number | null) {
    const [p] = await this.db.select().from(productos).where(eq(productos.id, id)).limit(1);
    if (!p) throw new NotFoundException('Producto inexistente.');

    // "Solo para fraccionar" es un candado sobre la venta SUELTA: en un
    // producto entero no significa nada y aceptarlo sería guardar ruido.
    if (dto.soloFraccionar && p.tipo !== 'granel') {
      throw new BadRequestException('"Solo para fraccionar" es para productos a granel.');
    }

    this.validarIva(dto.iva);
    await this.validarClasificacion(dto);
    const base = this.valores(dto, p);
    /* Cambiar el código de barras deja el que tenía como anterior (0241): la tanda vieja se sigue encontrando. */
    const valores = {
      ...base,
      codigosAnteriores: codigosAnteriores({
        pedidos: dto.codigosAnteriores, previos: p.codigosAnteriores, barrasAntes: p.codigoBarras,
        propios: [base.codigoBarras, base.codigoPropio, base.dun],
      }),
    };
    await this.validarCodigos(dto, id, valores.codigosAnteriores);

    await this.db.transaction(async (tx) => {
      await tx.update(productos).set(valores).where(eq(productos.id, id));
      if (dto.soloCafeteria === true && !p.soloCafeteria) await this.cobrarStockAlMarcarExclusivo(tx, p, usuarioId);
      /* Cambió «lo elabora Coffit»: gana o pierde el proveedor COFFIT en la misma transacción. */
      if (valores.origenCafeteria !== !!p.origenCafeteria) await sincronizarProveedorCoffit(tx, [id]);
    });
    if (dto.etiquetas) await this.setEtiquetas(id, dto.etiquetas);
    return this.get(id);
  }

  /**
   * MARCAR «USO EXCLUSIVO DE COFFIT» UN ARTÍCULO QUE YA TIENE STOCK (0120,
   * acordado en la conciliación entre los dos negocios). Desde ese momento los
   * envíos lo mandan sin cobrar —es de Coffit—, así que el stock que había (de
   * la distribuidora) se le cobra ACÁ, una vez, al costo de la última factura
   * y a PRECIO FINAL (0176: Coffit paga con IVA y percepciones).
   * Lo que Coffit ya había pagado en facturas (su cupo) no se cobra de nuevo.
   * El movimiento guarda la cantidad: si mañana se desmarca, esas unidades
   * siguen siendo suyas (suman a su cupo).
   */
  private async cobrarStockAlMarcarExclusivo(tx: any, p: any, usuarioId?: number | null) {
    const filas = await tx.select({ cantidad: stock.cantidad, tamKg: presentaciones.tamKg })
      .from(stock).leftJoin(presentaciones, eq(presentaciones.id, stock.presentacionId))
      .where(and(eq(stock.productoId, p.id), eq(stock.estado, 'disponible'), gt(stock.cantidad, 0)));
    const enStock = filas.reduce((a: number, f: any) => a + Number(f.cantidad) * (f.tamKg != null ? Number(f.tamKg) : 1), 0);
    if (enStock <= 1e-6) return;
    const yaPagado = Math.max(0, (await cupoCafe(tx, [p.id])).get(p.id) ?? 0);
    const cantidad = Math.round((enStock - yaPagado) * 1e6) / 1e6;
    if (cantidad <= 1e-6) return;
    const ultima = await costoUltimaFactura(tx, [p.id]);
    const provs = ultima.has(p.id) ? [] : await tx.select().from(productoProveedores).where(eq(productoProveedores.productoId, p.id));
    const costo = costoCafe(p, formatoActivo(provs), ultima).final;
    const importe = Math.round(cantidad * (Number(costo) || 0) * 100) / 100;
    if (importe < 0.01) return;
    const unidad = p.tipo === 'granel' ? 'kg' : 'u.';
    await tx.insert(coffitMovimientos).values({
      tipo: 'marca_exclusivo', aFavor: 'sya', importe, productoId: p.id, cantidad, usuarioId: usuarioId ?? null,
      descripcion: `${p.nombre} pasó a uso exclusivo de Coffit con ${cantidad} ${unidad} en stock, a ${Math.round(Number(costo) * 100) / 100} por ${unidad}`,
    });
  }

  /* ==================== CICLO DE VIDA ====================
   *
   * El producto NO se borra: se da de baja y se puede reactivar. Eliminar de
   * verdad queda SOLO para el que no dejó ninguna huella (un duplicado del
   * importador, un alta con el dedo) — y cuando no se puede, el mensaje dice
   * cuál es la huella y qué hacer en su lugar.
   */

  /**
   * Todo lo que ata al producto a la historia del negocio. Cada entrada dice
   * cómo se llama en la pantalla, así el mensaje de error es entendible sin
   * saber nada de tablas.
   */
  private async huellas(id: number) {
    const cuenta = async (tabla: any, columna: any) => {
      const [r] = await this.db.select({ n: sql<number>`count(*)::int` })
        .from(tabla).where(eq(columna, id));
      return Number(r?.n) || 0;
    };
    const [ventas, compras, presup, movs, transf, incid, vencs, enviosCafe, pedidosCafe] = await Promise.all([
      cuenta(ventaItems, ventaItems.productoId),
      cuenta(comprobanteItems, comprobanteItems.productoId),
      cuenta(presupuestoItems, presupuestoItems.productoId),
      cuenta(movimientos, movimientos.productoId),
      cuenta(transferenciaItems, transferenciaItems.productoId),
      cuenta(incidencias, incidencias.productoId),
      cuenta(vencimientos, vencimientos.productoId),
      cuenta(envioCafeteriaItems, envioCafeteriaItems.productoId),
      cuenta(pedidoCafeteriaItems, pedidoCafeteriaItems.productoId),
    ]);
    const lista: string[] = [];
    if (ventas) lista.push(`${ventas} venta(s)`);
    if (compras) lista.push(`${compras} renglón(es) de compra`);
    if (presup) lista.push(`${presup} presupuesto(s)`);
    if (transf) lista.push(`${transf} transferencia(s)`);
    if (incid) lista.push(`${incid} incidencia(s)`);
    if (vencs) lista.push(`${vencs} registro(s) de vencimiento`);
    if (enviosCafe) lista.push(`${enviosCafe} envío(s) a Coffit`);
    if (pedidosCafe) lista.push(`${pedidosCafe} pedido(s) de Coffit`);
    if (movs) lista.push(`${movs} movimiento(s) de stock`);
    return lista;
  }

  /**
   * Cambia el estado del ciclo de vida. Los candados que importan:
   *   · Archivar exige que no quede stock (lo que hay en góndola no se puede
   *     vender si el producto está archivado: sería plata muerta). Se avisa
   *     dónde está para liquidarlo o darlo de baja por merma antes.
   *   · Archivar una madre de fraccionados exige que sus paquetes tampoco
   *     tengan stock — mismo criterio que borrar una presentación con stock.
   */
  async cambiarEstado(id: number, dto: CambiarEstadoDto) {
    const [p] = await this.db.select().from(productos).where(eq(productos.id, id)).limit(1);
    if (!p) throw new NotFoundException('Producto inexistente.');
    const estado = dto.estado;
    if (p.estado === estado) return this.get(id);

    if (estado === 'archivado') {
      /* Solo la mercadería VIVA frena el archivado: lo vencido y lo defectuoso
       * ya está fuera de circulación (nadie lo va a vender) y bloquear por eso
       * dejaría productos imposibles de archivar para siempre. Lo comprometido
       * y lo que viaja SÍ frenan: se van a mover.
       * Sin filtro de presentación a propósito: el stock de los fraccionados
       * cuenta igual — archivar la madre y dejar sus paquetes sin poder
       * venderse es el mismo problema, visto desde el otro lado. */
      const filas = await this.db.select({
        cantidad: stock.cantidad, sucursalId: stock.sucursalId, presentacionId: stock.presentacionId,
      }).from(stock).where(and(
        eq(stock.productoId, id),
        gt(stock.cantidad, 1e-9),
        inArray(stock.estado, [...ESTADOS_STOCK_VIVO]),
      ));
      if (filas.length) {
        const sucs = await this.db.select().from(sucursales);
        const detalle = filas.slice(0, 4).map((f) => {
          const suc = sucs.find((s) => s.id === f.sucursalId)?.nombre ?? `sucursal ${f.sucursalId}`;
          return `${f.cantidad} en ${suc}${f.presentacionId ? ' (fraccionado)' : ''}`;
        }).join(', ');
        throw new BadRequestException(
          `Todavía queda stock: ${detalle}. Archivado no se puede vender — liquidalo primero (una oferta) o dalo de baja por merma. Mientras tanto podés dejarlo "discontinuado": deja de comprarse pero se sigue vendiendo hasta agotar.`,
        );
      }
    }

    const [out] = await this.db.update(productos).set({
      estado,
      estadoDesde: new Date(),
      motivoBaja: estado === 'activo' ? '' : (dto.motivo ?? '').trim(),
      /* Cambiado a mano: ya no lo maneja la marca (al habilitarla no se toca). */
      bajaPorMarca: false,
    }).where(eq(productos.id, id)).returning();
    return { ...(await this.get(out.id)) };
  }

  /**
   * LOS DISCONTINUADOS QUE YA SE AGOTARON: candidatos a archivar.
   *
   * Es una SUGERENCIA, no un automatismo, y la diferencia importa. Archivar en
   * el acto en que se vende la última unidad rompería cosas reales: el catálogo
   * del POS se carga al abrir la caja, así que un cajero con el ticket ya
   * armado vería "está archivado" sobre algo que tenía en pantalla; y una
   * devolución o la anulación de ese mismo ticket devuelve el stock. Por eso
   * decide una persona (y el camino de vuelta sí es automático:
   * `despertarArchivado` en el inventario).
   *
   * Los tres filtros, cada uno por una razón:
   *   · sin stock VIVO en NINGUNA sucursal — incluido `en_transito`: lo que
   *     está arriba de un camión todavía va a llegar a algún lado;
   *   · sin movimientos en los últimos `DIAS_GRACIA` días — recién agotado, una
   *     devolución es probable y sugerir archivarlo el mismo día es ruido;
   *   · discontinuado, obviamente: el activo no se toca.
   */
  async sugerenciasArchivado() {
    const DIAS_GRACIA = 30;
    const corte = new Date();
    corte.setDate(corte.getDate() - DIAS_GRACIA);

    const filas = await this.db.select({
      id: productos.id,
      nombre: productos.nombre,
      codigoPropio: productos.codigoPropio,
      motivoBaja: productos.motivoBaja,
      estadoDesde: productos.estadoDesde,
      ultimoMovimiento: sql<string | null>`(
        select max(m.fecha) from movimientos m where m.producto_id = ${productos.id}
      )`,
    }).from(productos)
      .where(and(
        eq(productos.estado, 'discontinuado'),
        // Sin una sola unidad viva, en ninguna sucursal ni presentación.
        sql`not exists (
          select 1 from stock s
           where s.producto_id = ${productos.id}
             and s.cantidad > 1e-9
             and s.estado in ('disponible', 'comprometido', 'retenido', 'en_transito')
        )`,
        // Quieto hace rato: sin movimientos recientes (o sin ninguno nunca).
        sql`not exists (
          select 1 from movimientos m
           where m.producto_id = ${productos.id} and m.fecha >= ${corte}
        )`,
      ))
      .orderBy(asc(productos.nombre));

    return { diasGracia: DIAS_GRACIA, productos: filas };
  }

  /**
   * Archiva varios de una. Cada uno se revalida con `cambiarEstado` (el estado
   * pudo cambiar entre que se mostró la sugerencia y el clic: una devolución lo
   * despertó, alguien lo reactivó). Lo que no se pudo, se informa — nunca se
   * archiva a medias en silencio.
   */
  async archivarLote(ids: number[], motivo?: string) {
    const limpios = [...new Set((ids || []).map(Number).filter(Number.isInteger))];
    if (!limpios.length) throw new BadRequestException('No hay productos para archivar.');
    const archivados: string[] = [];
    const omitidos: { nombre: string; razon: string }[] = [];
    for (const id of limpios) {
      const [p] = await this.db.select({ nombre: productos.nombre }).from(productos)
        .where(eq(productos.id, id)).limit(1);
      try {
        await this.cambiarEstado(id, {
          estado: 'archivado',
          motivo: (motivo ?? '').trim() || 'Discontinuado y sin stock',
        } as CambiarEstadoDto);
        archivados.push(p?.nombre ?? String(id));
      } catch (e: any) {
        omitidos.push({ nombre: p?.nombre ?? String(id), razon: e?.message ?? 'no se pudo' });
      }
    }
    return { archivados, omitidos };
  }

  /**
   * DAR DE BAJA EN LOTE (13/10/2026, pedido del dueño): la regla de la marca
   * inhabilitada (0135), producto por producto y en una sola transacción. Con
   * stock vivo → discontinuado (se vende hasta agotar); sin stock →
   * archivado. No toca el stock. El que ya está así (o archivado) no cambia.
   * Si después le vuelve a entrar stock a un archivado, `despertarArchivado`
   * lo pasa solo a discontinuado.
   */
  async bajaLote(dto: BajaLoteDto, usuarioId: number | null) {
    const ids = [...new Set(dto.ids)];
    if (!ids.length) throw new BadRequestException('Elegí al menos un producto.');
    const motivo = (dto.motivo ?? '').trim() || 'Dado de baja en lote';
    return this.db.transaction(async (tx) => {
      const filas = await tx.select({ id: productos.id, nombre: productos.nombre, estado: productos.estado })
        .from(productos).where(inArray(productos.id, ids));
      const conStock = new Set((await tx.selectDistinct({ id: stock.productoId }).from(stock).where(and(
        inArray(stock.productoId, ids), gt(stock.cantidad, 1e-9), inArray(stock.estado, [...ESTADOS_STOCK_VIVO]),
      ))).map((r) => r.id));
      const destino = (id: number) => (conStock.has(id) ? 'discontinuado' : 'archivado') as 'discontinuado' | 'archivado';
      const cambian = filas.filter((p) => p.estado !== 'archivado' && p.estado !== destino(p.id));
      const ahora = new Date();
      for (const estado of ['discontinuado', 'archivado'] as const) {
        const ids2 = cambian.filter((p) => destino(p.id) === estado).map((p) => p.id);
        if (ids2.length) {
          await tx.update(productos).set({ estado, estadoDesde: ahora, motivoBaja: motivo, bajaPorMarca: false })
            .where(inArray(productos.id, ids2));
        }
      }
      await this.audit.registrar(cambian.map((p) => ({
        entidad: 'producto', entidadId: p.id, ambito: 'Ficha', detalle: p.nombre,
        campo: 'Estado', antes: p.estado, despues: `${destino(p.id)} (baja en lote: ${motivo})`, usuarioId,
      })), tx);
      return {
        discontinuados: cambian.filter((p) => destino(p.id) === 'discontinuado').map((p) => p.nombre),
        archivados: cambian.filter((p) => destino(p.id) === 'archivado').map((p) => p.nombre),
        sinCambio: filas.length - cambian.length,
      };
    });
  }

  /**
   * MARCA / CATEGORÍA EN LOTE (13/10/2026). Solo marcas, categorías y
   * subcategorías habilitadas. Cambiar la categoría sin elegir subcategoría
   * le saca la subcategoría al que cambia de categoría (sería de otra); el que
   * ya estaba en esa categoría la conserva. Cada cambio queda en la auditoría.
   */
  async clasificarLote(dto: ClasificarLoteDto, usuarioId: number | null) {
    const ids = [...new Set(dto.ids)];
    if (!ids.length) throw new BadRequestException('Elegí al menos un producto.');
    const { marcaId, subcategoriaId } = dto;
    let { categoriaId } = dto;
    if (marcaId == null && categoriaId == null && subcategoriaId == null) throw new BadRequestException('Elegí la marca, la categoría o la subcategoría.');
    const [marca] = marcaId != null ? await this.db.select().from(marcas).where(eq(marcas.id, marcaId)).limit(1) : [null];
    if (marcaId != null && !marca?.activa) throw new BadRequestException('Esa marca no existe o está inhabilitada.');
    const [sub] = subcategoriaId != null ? await this.db.select().from(subcategorias).where(eq(subcategorias.id, subcategoriaId)).limit(1) : [null];
    if (subcategoriaId != null && !sub?.activa) throw new BadRequestException('Esa subcategoría no existe o está inactiva.');
    if (sub && categoriaId != null && sub.categoriaId !== categoriaId) throw new BadRequestException('La subcategoría no es de esa categoría.');
    if (sub) categoriaId = sub.categoriaId;
    const [cat] = categoriaId != null ? await this.db.select().from(categorias).where(eq(categorias.id, categoriaId)).limit(1) : [null];
    if (categoriaId != null && !cat?.activa) throw new BadRequestException('Esa categoría no existe o está inactiva.');

    return this.db.transaction(async (tx) => {
      const filas = await tx.select({
        id: productos.id, nombre: productos.nombre, marcaId: productos.marcaId,
        categoriaId: productos.categoriaId, subcategoriaId: productos.subcategoriaId,
      }).from(productos).where(inArray(productos.id, ids));
      const nombres = async (t: any, lista: (number | null)[]) => {
        const xs = [...new Set(lista.filter((x): x is number => x != null))];
        return new Map<number, string>(xs.length ? (await tx.select({ id: t.id, nombre: t.nombre }).from(t).where(inArray(t.id, xs))).map((r: any) => [r.id, r.nombre]) : []);
      };
      const [nMarca, nCat, nSub] = await Promise.all([
        nombres(marcas, [...filas.map((f) => f.marcaId), marcaId ?? null]),
        nombres(categorias, [...filas.map((f) => f.categoriaId), categoriaId ?? null]),
        nombres(subcategorias, [...filas.map((f) => f.subcategoriaId), subcategoriaId ?? null]),
      ]);
      const txt = (m: Map<number, string>, id: number | null) => (id == null ? '(sin)' : m.get(id) ?? `#${id}`);
      const cambios: CambioAuditado[] = [];
      /* Los que quedan igual (misma marca, categoría y subcategoría) van en un solo UPDATE. */
      const grupos = new Map<string, { valores: { marcaId: number | null; categoriaId: number | null; subcategoriaId: number | null }; ids: number[] }>();
      for (const f of filas) {
        const nuevo = {
          marcaId: marcaId ?? f.marcaId,
          categoriaId: categoriaId ?? f.categoriaId,
          /* Con subcategoría elegida, esa; si cambia de categoría sin elegirla, ninguna (la vieja es de otra). */
          subcategoriaId: subcategoriaId ?? (categoriaId != null && categoriaId !== f.categoriaId ? null : f.subcategoriaId),
        };
        const campos = ([['marcaId', 'Marca', nMarca], ['categoriaId', 'Categoría', nCat], ['subcategoriaId', 'Subcategoría', nSub]] as const)
          .filter(([k]) => nuevo[k] !== f[k]);
        if (!campos.length) continue;
        const clave = `${nuevo.marcaId}|${nuevo.categoriaId}|${nuevo.subcategoriaId}`;
        const g = grupos.get(clave) ?? { valores: nuevo, ids: [] };
        g.ids.push(f.id);
        grupos.set(clave, g);
        for (const [k, campo, m] of campos) {
          cambios.push({ entidad: 'producto', entidadId: f.id, ambito: 'Ficha (en lote)', detalle: f.nombre, campo, antes: txt(m, f[k]), despues: txt(m, nuevo[k]), usuarioId });
        }
      }
      for (const g of grupos.values()) await tx.update(productos).set(g.valores).where(inArray(productos.id, g.ids));
      await this.audit.registrar(cambios, tx);
      const actualizados = [...grupos.values()].reduce((n, g) => n + g.ids.length, 0);
      return { actualizados, sinCambio: filas.length - actualizados };
    });
  }

  async remove(id: number) {
    const [p] = await this.db.select().from(productos).where(eq(productos.id, id)).limit(1);
    if (!p) throw new NotFoundException('Producto inexistente.');

    const conStock = await this.db.select().from(stock)
      .where(and(eq(stock.productoId, id), gt(stock.cantidad, 1e-9))).limit(1);
    if (conStock[0]) {
      throw new BadRequestException(
        'No se puede eliminar: el producto tiene stock. Si ya no se trae más, dalo de baja (se sigue vendiendo hasta agotar) en lugar de borrarlo.',
      );
    }

    const huellas = await this.huellas(id);
    if (huellas.length) {
      throw new BadRequestException(
        `No se puede eliminar: el producto ya tiene historia (${huellas.join(', ')}). Borrarlo dejaría documentos viejos incompletos. Dalo de baja: deja de aparecer y se puede reactivar cuando vuelvas a traerlo, conservando precios e historial.`,
      );
    }

    /* Sin huella: se puede borrar de verdad. Las filas de stock en CERO se
     * limpian primero — no son información y la FK es `restrict` desde la
     * 0051 (antes un cascade se llevaba existencias en silencio). */
    await this.db.transaction(async (tx) => {
      await tx.delete(stock).where(eq(stock.productoId, id));
      await tx.delete(productos).where(eq(productos.id, id));
    });
    return { ok: true };
  }

  /** Reemplaza el juego de etiquetas del producto. */
  async setEtiquetas(id: number, ids: number[]) {
    const limpios = [...new Set((ids || []).map(Number).filter(Number.isInteger))];
    await this.db.transaction(async (tx) => {
      await tx.delete(productoEtiquetas).where(eq(productoEtiquetas.productoId, id));
      if (limpios.length) {
        await tx.insert(productoEtiquetas)
          .values(limpios.map((etiquetaId) => ({ productoId: id, etiquetaId })));
      }
    });
  }

  /** Reemplaza las presentaciones del producto (granel). */
  async setPresentaciones(id: number, items: any[]) {
    const [p] = await this.db.select().from(productos).where(eq(productos.id, id)).limit(1);
    if (!p) throw new NotFoundException('Producto inexistente.');
    if (p.tipo !== 'granel') throw new BadRequestException('Solo los productos a granel tienen presentaciones.');

    const valid = (items || []).filter((x) => Number(x.tamKg) > 0).map((x) => ({
      id: Number(x.id) || null,
      productoId: id,
      tamKg: Number(x.tamKg),
      codigoBarras: (x.codigoBarras ?? '').trim(),
    }));

    /*
     * EL CÓDIGO NUEVO TIENE QUE SER UN EAN-13 DE VERDAD.
     *
     * Se exige solo en los códigos que NACEN O CAMBIAN acá. Los que ya estaban
     * pasan intactos aunque no cumplan: en la base hay 71 heredados del sistema
     * viejo (13 con el verificador mal y 58 que no llegan a 13 dígitos), y
     * rechazarlos dejaría esas presentaciones sin poder guardar ni un cambio de
     * recargo. Se arreglan de a uno, con el botón Generar, cuando toque.
     *
     * Vaciar el código SÍ se permite: es un acto deliberado para sacar uno malo.
     * Lo que no se permite es que una presentación NUEVA nazca sin código —
     * sería un paquete que la caja no puede escanear.
     */
    const previas = await this.db.select().from(presentaciones).where(eq(presentaciones.productoId, id));
    const codigoPrevio = new Map(previas.map((p: any) => [p.id, p.codigoBarras || '']));
    const comoDice = (tamKg: number) => (tamKg < 1 ? `${Math.round(tamKg * 1000)} g` : `${tamKg} kg`);
    for (const v of valid) {
      const antes = v.id ? (codigoPrevio.get(v.id) ?? '') : null;
      if (antes === v.codigoBarras) continue;  // no lo tocó: no se juzga
      if (!v.codigoBarras) {
        if (antes === null) {
          throw new BadRequestException(
            `La presentación de ${comoDice(v.tamKg)} necesita un código de barras: es el que la caja escanea en el paquete. Con el botón "Generar" sale uno propio.`,
          );
        }
        continue;  // se lo saca a propósito
      }
      if (!esEan13(v.codigoBarras)) {
        throw new BadRequestException(
          `El código "${v.codigoBarras}" de la presentación de ${comoDice(v.tamKg)} no es un EAN-13 válido: son 13 dígitos y el último es el verificador. Copiá el del fabricante o usá "Generar".`,
        );
      }
    }

    // Mismo criterio que en el producto: un código no puede identificar dos
    // cosas. Se valida contra las otras presentaciones y contra los productos.
    const codigos = valid.map((v) => v.codigoBarras).filter(Boolean);
    if (new Set(codigos).size !== codigos.length) {
      throw new BadRequestException('Hay dos presentaciones con el mismo código de barras.');
    }
    if (codigos.length) {
      const [ajeno] = await this.db.select({ id: productos.id, nombre: productos.nombre })
        .from(productos)
        .where(or(
          inArray(productos.codigoPropio, codigos),
          inArray(productos.codigoBarras, codigos),
          inArray(productos.dun, codigos),
          arrayOverlaps(productos.codigosAnteriores, codigos),
        )).limit(1);
      if (ajeno) throw new BadRequestException(`Ese código ya lo usa el producto "${ajeno.nombre}".`);

      const [otra] = await this.db.select({ id: presentaciones.id, tamKg: presentaciones.tamKg, nombre: productos.nombre })
        .from(presentaciones)
        .innerJoin(productos, eq(productos.id, presentaciones.productoId))
        .where(and(ne(presentaciones.productoId, id), inArray(presentaciones.codigoBarras, codigos)))
        .limit(1);
      if (otra) {
        throw new BadRequestException(
          `Ese código ya lo usa la presentación de ${comoDice(otra.tamKg)} de "${otra.nombre}".`,
        );
      }

      /*
       * La TERCERA puerta, que faltaba: el código del FORMATO DE VENTA (el EAN
       * de la caja). El POS también busca por ahí, así que un código repetido
       * entre un paquete fraccionado y una caja hace que escanear cargue
       * cualquiera de los dos. El único de la base no lo ve: es por tabla.
       */
      const [formato] = await this.db.select({ nombre: productos.nombre, unidades: productoListas.unidades })
        .from(productoListas)
        .innerJoin(productos, eq(productos.id, productoListas.productoId))
        .where(inArray(productoListas.codigoBarras, codigos))
        .limit(1);
      if (formato) {
        throw new BadRequestException(
          `Ese código ya lo usa el formato de venta de "${formato.nombre}" (×${formato.unidades}).`,
        );
      }
    }

    /*
     * ACTUALIZA POR ID, no borra-y-reinserta. No es estilo: `stock` cascadea
     * por `presentacion_id`, así que el reemplazo total borraba EL STOCK de
     * todos los fraccionados en cada guardado de la pestaña — aunque no se
     * hubiera sacado ninguna. (La misma lección que `setFormatosCompra` con su
     * historial de costos.) Solo se borra lo que el usuario sacó de la lista,
     * y sacar una presentación CON STOCK se rechaza: ese stock son paquetes
     * reales en el depósito, no un renglón de configuración.
     */
    await this.db.transaction(async (tx) => {
      const actuales = await tx.select().from(presentaciones)
        .where(eq(presentaciones.productoId, id));
      const vigentes = new Set(valid.map((v) => v.id).filter(Boolean));

      for (const vieja of actuales) {
        if (vigentes.has(vieja.id)) continue;
        const [conStock] = await tx.select({ id: stock.id }).from(stock)
          .where(and(eq(stock.presentacionId, vieja.id), gt(stock.cantidad, 1e-9)))
          .limit(1);
        if (conStock) {
          const tam = vieja.tamKg < 1 ? `${Math.round(vieja.tamKg * 1000)} g` : `${vieja.tamKg} kg`;
          throw new BadRequestException(
            `La presentación de ${tam} tiene paquetes en stock: no se puede borrar. Vendé o ajustá ese stock primero.`,
          );
        }
        await tx.delete(presentaciones).where(eq(presentaciones.id, vieja.id));
      }

      const porId = new Map(actuales.map((a: any) => [a.id, a]));
      for (const v of valid) {
        if (v.id && porId.has(v.id)) {
          /*
           * EL TAMAÑO NO SE CAMBIA CON PAQUETES EN STOCK.
           *
           * Borrar una presentación con stock ya estaba cerrado tres líneas más
           * arriba; cambiarle el tamaño no, y es peor, porque no falla: pasa en
           * silencio y reescribe el pasado. Con 500 paquetes de 0,5 kg cargados,
           * guardar 5 kg convierte 250 kg de mercadería en 2.500 al instante —
           * el costo del paquete se multiplica por diez (`costoNetoPresentacion`),
           * la valorización del stock y el reporte de pérdidas mienten en la
           * misma proporción, y corregir un fraccionado devuelve al granel diez
           * veces los kilos que salieron.
           *
           * Un tamaño mal cargado se arregla creando la presentación correcta y
           * dando de baja la equivocada, que es lo que deja rastro.
           */
          const vieja: any = porId.get(v.id);
          if (Math.abs(Number(vieja.tamKg) - Number(v.tamKg)) > 1e-9) {
            const [conStock] = await tx.select({ id: stock.id }).from(stock)
              .where(and(eq(stock.presentacionId, v.id), gt(stock.cantidad, 1e-9)))
              .limit(1);
            if (conStock) {
              const tam = vieja.tamKg < 1 ? `${Math.round(vieja.tamKg * 1000)} g` : `${vieja.tamKg} kg`;
              throw new BadRequestException(
                `La presentación de ${tam} tiene paquetes en stock: no se le puede cambiar el tamaño `
                + '(cambiaría el costo y la equivalencia en granel de lo que ya está cargado). '
                + 'Creá la presentación con el tamaño correcto y dale de baja a esta.',
              );
            }
          }
          await tx.update(presentaciones)
            .set({ tamKg: v.tamKg, codigoBarras: v.codigoBarras })
            .where(eq(presentaciones.id, v.id));
        } else {
          await tx.insert(presentaciones).values({
            productoId: id, tamKg: v.tamKg, codigoBarras: v.codigoBarras,
          });
        }
      }
    });
    return this.get(id);
  }

  /**
   * Reemplaza el FORMATO DE COMPRA del producto: en qué presentaciones se
   * compra, a qué costo y cuál de todas fija el precio de venta.
   *
   * Actualiza POR ID en vez de borrar e insertar. No es un detalle de estilo:
   * el historial de costos referencia estas filas con `ON DELETE CASCADE`, así
   * que borrarlas todas en cada guardado —como se hacía antes— vaciaba en
   * silencio la auditoría entera del producto. Solo se borra lo que el usuario
   * sacó de verdad de la lista.
   */
  /*
   * EL «SIN FACTURA %» DEL PROVEEDOR A TODOS SUS PRODUCTOS (9/10/2026, pedido
   * del dueño). El de la ficha solo precarga los formatos NUEVOS; cada producto
   * guarda el suyo, que es el que parte el costo (y con él la góndola). Cuando
   * el proveedor cambia de verdad su forma de facturar, esto los pone a todos
   * en el % de la ficha, de una vez, con auditoría por producto y la evolución
   * de precios firmada. `sinFacturaDeProveedor` es la vista previa.
   */
  async sinFacturaDeProveedor(proveedorId: number) {
    const [prov] = await this.db.select({ id: proveedores.id, nombre: proveedores.nombre, porc: proveedores.porcSinFactura })
      .from(proveedores).where(eq(proveedores.id, proveedorId)).limit(1);
    if (!prov) throw new NotFoundException('Ese proveedor no existe.');
    const filas = await this.db.select({ productoId: productoProveedores.productoId, porc: productoProveedores.porcSinFactura })
      .from(productoProveedores).where(eq(productoProveedores.proveedorId, proveedorId));
    const porcFicha = Number(prov.porc) || 0;
    const porPorc = new Map<number, Set<number>>();
    for (const f of filas) {
      const p = Number(f.porc) || 0;
      if (!porPorc.has(p)) porPorc.set(p, new Set());
      porPorc.get(p)!.add(f.productoId);
    }
    return {
      proveedor: prov.nombre,
      porcFicha,
      productos: new Set(filas.map((f) => f.productoId)).size,
      cambian: new Set(filas.filter((f) => Math.abs((Number(f.porc) || 0) - porcFicha) > 1e-9).map((f) => f.productoId)).size,
      porcentajes: [...porPorc].map(([porc, ids]) => ({ porc, productos: ids.size })).sort((a, b) => b.productos - a.productos),
    };
  }

  async aplicarSinFacturaProveedor(proveedorId: number, usuarioId: number | null) {
    const [prov] = await this.db.select({ id: proveedores.id, nombre: proveedores.nombre, porc: proveedores.porcSinFactura })
      .from(proveedores).where(eq(proveedores.id, proveedorId)).limit(1);
    if (!prov) throw new NotFoundException('Ese proveedor no existe.');
    const porcFicha = Number(prov.porc) || 0;
    const aCambiar = await this.db.select({
      fila: productoProveedores, nombre: productos.nombre, iva: productos.iva,
    }).from(productoProveedores).innerJoin(productos, eq(productos.id, productoProveedores.productoId))
      .where(and(eq(productoProveedores.proveedorId, proveedorId), sql`abs(${productoProveedores.porcSinFactura} - ${porcFicha}) > 0.000000001`));
    if (!aCambiar.length) return { productos: 0, porcFicha };
    /*
     * EL COSTO NETO DE LA MERCADERÍA NO CAMBIA: cambia cómo se factura.
     *
     * En modo «lista» el % solo reparte el costo cargado: alcanza con cambiarlo.
     * En modo «precio final» lo cargado es el DESEMBOLSO del bulto con los
     * papeles del reparto viejo, y el neto se deriva de él con el % (ver
     * `costosFormato`). Cambiar solo el % reinterpretaría el mismo desembolso
     * con otro reparto y bajaría (o subiría) el neto sin que la mercadería haya
     * cambiado de precio. Así que se conserva el neto y se recalcula el
     * desembolso con el reparto nuevo: neto × ((1−q')·(1+IVA) + q'). Ese cambio
     * de costo queda en el historial de costos, como cualquier otro.
     */
    const desembolso = (q: number, iva: number) => (1 - q / 100) * (1 + iva / 100) + q / 100;
    const lote = `S${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const motivo = `Sin factura % de ${prov.nombre} → ${porcFicha}% (aplicado desde la ficha; se conserva el costo neto)`;
    await this.db.transaction(async (tx) => {
      for (const { fila: f, iva } of aCambiar) {
        const reparteFinal = f.modoCosto === 'final' && Number(f.costoFinal) > 0;
        const costoFinal = reparteFinal
          ? Math.round((Number(f.costoFinal) / desembolso(Number(f.porcSinFactura) || 0, Number(iva) || 0)) * desembolso(porcFicha, Number(iva) || 0) * 100) / 100
          : f.costoFinal;
        await tx.update(productoProveedores).set({ porcSinFactura: porcFicha, costoFinal }).where(eq(productoProveedores.id, f.id));
        if (reparteFinal && Math.abs(costoFinal - Number(f.costoFinal)) >= 0.005) {
          await tx.insert(productoProveedorCostos).values({
            productoProveedorId: f.id,
            costoAnterior: f.costo, descuentoAnterior: f.descuento, fleteAnterior: f.flete,
            costo: f.costo, descuento: f.descuento, flete: f.flete,
            costoFinalAnterior: f.costoFinal, costoFinal,
            origen: 'masiva', motivo, lote, usuarioId,
          });
        }
      }
      await this.audit.registrar(aCambiar.map(({ fila: f, nombre }) => ({
        entidad: 'proveedor', entidadId: prov.id, ambito: 'Formato de compra', detalle: nombre,
        campo: 'Sin factura %', antes: `${Number(f.porcSinFactura) || 0}%`, despues: `${porcFicha}% (aplicado desde la ficha)`, usuarioId,
      })), tx);
    });
    const ids = [...new Set(aCambiar.map(({ fila }) => fila.productoId))];
    await this.evolucion.snapshot(ids, 'formato_compra', { usuarioId, detalle: motivo });
    return { productos: ids.length, porcFicha };
  }

  /**
   * «COMISIÓN % A TODOS SUS PRODUCTOS» (11/10/2026, pedido del dueño). La
   * comisión que el proveedor cobra aparte y sin factura (la de fin de mes) va
   * a la COMISIÓN de todos sus formatos de compra —en los dos modos—, sin tocar
   * el flete. Entra al costo (ver `conComision` en pricing.ts) y de ahí a la
   * góndola; las facturas nuevas no la pisan. `comisionDeProveedor` es la vista previa.
   */
  async comisionDeProveedor(proveedorId: number) {
    const prov = await this.proveedorDe(proveedorId);
    const filas = await this.db.select({ productoId: productoProveedores.productoId, comision: productoProveedores.comision })
      .from(productoProveedores).where(eq(productoProveedores.proveedorId, proveedorId));
    const porComision = new Map<number, Set<number>>();
    for (const f of filas) {
      const k = Number(f.comision) || 0;
      if (!porComision.has(k)) porComision.set(k, new Set());
      porComision.get(k)!.add(f.productoId);
    }
    return {
      proveedor: prov.nombre,
      productos: new Set(filas.map((f) => f.productoId)).size,
      comisiones: [...porComision].map(([comision, ids]) => ({ comision, productos: ids.size })).sort((a, b) => b.productos - a.productos),
    };
  }

  async aplicarComisionProveedor(proveedorId: number, crudo: unknown, usuarioId: number | null) {
    const comision = Math.round(Number(crudo) * 100) / 100;
    if (crudo === '' || crudo == null || !Number.isFinite(comision) || comision < 0 || comision > 100) {
      throw new BadRequestException('La comisión va de 0 a 100 %.');
    }
    const prov = await this.proveedorDe(proveedorId);
    const aCambiar = await this.db.select({ fila: productoProveedores, nombre: productos.nombre })
      .from(productoProveedores).innerJoin(productos, eq(productos.id, productoProveedores.productoId))
      .where(and(eq(productoProveedores.proveedorId, proveedorId), sql`abs(${productoProveedores.comision} - ${comision}) >= 0.005`));
    if (!aCambiar.length) return { productos: 0, comision };
    const lote = `K${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const motivo = `Comisión de ${prov.nombre} → ${comision} % (a todos sus productos, desde la ficha)`;
    await this.db.transaction(async (tx) => {
      await tx.update(productoProveedores).set({ comision })
        .where(inArray(productoProveedores.id, aCambiar.map(({ fila }) => fila.id)));
      /* El historial de costos, como cualquier cambio de costo: se ve y se deshace por lote. */
      await tx.insert(productoProveedorCostos).values(aCambiar.map(({ fila: f }) => ({
        productoProveedorId: f.id,
        costoAnterior: f.costo, descuentoAnterior: f.descuento, fleteAnterior: f.flete,
        costo: f.costo, descuento: f.descuento, flete: f.flete,
        comisionAnterior: f.comision, comision,
        origen: 'masiva' as const, motivo, lote, usuarioId,
      })));
      await this.audit.registrar(aCambiar.map(({ fila: f, nombre }) => ({
        entidad: 'proveedor', entidadId: prov.id, ambito: 'Formato de compra', detalle: nombre,
        campo: 'Comisión %', antes: `${Number(f.comision) || 0}%`, despues: `${comision}% (a todos sus productos)`, usuarioId,
      })), tx);
    });
    const ids = [...new Set(aCambiar.map(({ fila }) => fila.productoId))];
    await this.evolucion.snapshot(ids, 'formato_compra', { usuarioId, detalle: motivo });
    return { productos: ids.length, comision };
  }

  private async proveedorDe(id: number) {
    const [prov] = await this.db.select({ id: proveedores.id, nombre: proveedores.nombre }).from(proveedores)
      .where(eq(proveedores.id, id)).limit(1);
    if (!prov) throw new NotFoundException('Ese proveedor no existe.');
    return prov;
  }

  async setFormatosCompra(id: number, filas: any[], usuarioAudit?: number | null) {
    const [p] = await this.db.select().from(productos).where(eq(productos.id, id)).limit(1);
    if (!p) throw new NotFoundException('Producto inexistente.');

    const validas = (filas || []).filter((e) => Number(e.proveedorId));
    for (const f of validas) {
      if (!(Number(f.cantidad) > 0)) {
        throw new BadRequestException('La cantidad por bulto tiene que ser mayor a cero.');
      }
      /* El display (0203) es optativo, de los enteros, y tiene que dar justo:
       * 144 u. con displays de 12 son 12 displays; con displays de 10 no hay bulto posible. */
      if (Number(f.porDisplay) > 0 && p.tipo !== 'granel' && !displaysDe(f)) {
        throw new BadRequestException(
          `El display de ${f.porDisplay} u. no entra justo en el bulto de ${f.cantidad} u.: revisá las unidades por display (y que el bulto traiga al menos 2).`,
        );
      }
    }

    // Uno y solo uno fija el precio: sin esto, `formatoActivo()` elegiría el
    // primero que encuentre y el costo del producto dependería del orden de
    // las filas, que no es una decisión de nadie.
    let activo = validas.findIndex((f) => f.usarParaPrecio);
    if (activo < 0) activo = 0;

    const existentes = await this.db.select().from(productoProveedores)
      .where(eq(productoProveedores.productoId, id));
    const porId = new Map(existentes.map((e) => [e.id, e]));
    const enviados = new Set(validas.map((f) => Number(f.id)).filter((n) => porId.has(n)));

    /*
     * PISOS Y TECHOS DEL FORMATO DE COMPRA.
     *
     * Entraban con `Number(x) || 0` pelado, y de acá sale la cascada que fija el
     * PRECIO DE GÓNDOLA: un `costo: -5000` o un `descuento: 150` daban costo
     * neto negativo y el producto quedaba con precio bajo cero en la caja. No hay
     * clamp más abajo en la cadena, así que el único lugar donde se puede cortar
     * es la puerta.
     *
     * `plata` también filtra Infinity: `Number("1e999")` da Infinity y
     * sobrevive a un `|| 0`, y en una columna `double precision` Postgres lo
     * acepta — envenenando todo total que lo toque, sin vuelta atrás.
     */
    const plata = (v: unknown, tope = 1_000_000_000) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return Math.min(n, tope);
    };
    /** Un descuento es un porcentaje: fuera de 0–100 no significa nada. */
    const pct = (v: unknown) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return Math.min(n, 100);
    };

    const valores = (f: any, i: number) => ({
      productoId: id,
      proveedorId: Number(f.proveedorId),
      cantidad: plata(f.cantidad, 1_000_000) || 1,
      porDisplay: p.tipo !== 'granel' && Number(f.porDisplay) > 0 ? Number(f.porDisplay) : null,
      costo: plata(f.costo),
      descuento: pct(f.descuento),
      descuento2: pct(f.descuento2),
      descuento3: pct(f.descuento3),
      descuento4: pct(f.descuento4),
      flete: plata(f.flete),
      comision: pct(f.comision),
      modoCosto: (f.modoCosto === 'final' ? 'final' : 'lista') as 'lista' | 'final',
      costoFinal: plata(f.costoFinal),
      // Qué parte viene sin factura (0072). `pct` la acota a 0–100: un 170
      // tipeado dejaría la base del precio negativa.
      porcSinFactura: pct(f.porcSinFactura),
      usarParaPrecio: i === activo,
      codigoProveedor: (f.codigoProveedor ?? '').trim(),
    });

    /* AUDITORÍA (0086): estos números definen el costo y arrastran la góndola,
     * y hasta acá se pisaban sin firma. La foto legible de cada formato se
     * compara campo a campo; el alta y la baja dejan una fila resumen. El
     * registro cuelga del PROVEEDOR (es su condición comercial) con el
     * producto como detalle — así la pestaña Auditoría del proveedor lo lista. */
    const dinero = (n: number) => `$ ${(Number(n) || 0).toLocaleString('es-AR', { maximumFractionDigits: 2 })}`;
    const textoDisplay = (v: any) => {
      const d = displaysDe(v);
      return d ? `${d.displays} displays × ${d.porDisplay} u.` : 'Sin display';
    };
    const fotoFormato = (v: any): Record<string, string> => ({
      cantidad: `${Number(v.cantidad) || 1} u.`,
      display: textoDisplay(v),
      costo: v.modoCosto === 'final' ? dinero(v.costoFinal) : dinero(v.costo),
      modoCosto: v.modoCosto === 'final' ? 'Costo final — se le quitan los descuentos' : 'Costo de lista — el sistema descuenta',
      descuentos: [v.descuento, v.descuento2, v.descuento3, v.descuento4]
        .map((d: any) => Number(d) || 0).filter((d: number) => d > 0).map((d: number) => `${d}%`).join(' + ') || 'Sin descuentos',
      flete: `${Number(v.flete) || 0}%`,
      comision: `${Number(v.comision) || 0}%`,
      porcSinFactura: `${Number(v.porcSinFactura) || 0}%`,
      usarParaPrecio: v.usarParaPrecio ? 'Sí' : 'No',
      codigoProveedor: v.codigoProveedor || '',
    });
    const CAMPOS_FORMATO = {
      cantidad: 'Unidades por bulto', display: 'Display', costo: 'Costo del bulto', modoCosto: 'Cómo se carga el costo',
      descuentos: 'Descuentos', flete: 'Flete %', comision: 'Comisión %', porcSinFactura: 'Sin factura %',
      usarParaPrecio: 'Fija el precio', codigoProveedor: 'Código del proveedor',
    };
    const resumenFormato = (v: any) => {
      const foto = fotoFormato(v);
      return `bulto ${foto.cantidad} · ${foto.costo} · flete ${foto.flete} · comisión ${foto.comision} · sin factura ${foto.porcSinFactura}`;
    };
    const cambiosAudit: CambioAuditado[] = [];
    const baseAudit = (proveedorId: number) => ({
      entidad: 'proveedor', entidadId: proveedorId, ambito: 'Formato de compra',
      detalle: p.nombre, usuarioId: usuarioAudit,
    });

    await this.db.transaction(async (tx) => {
      for (const e of existentes) {
        if (!enviados.has(e.id)) {
          cambiosAudit.push({ ...baseAudit(e.proveedorId), campo: 'Formato', antes: resumenFormato(e), despues: '(quitado)' });
          await tx.delete(productoProveedores).where(eq(productoProveedores.id, e.id));
        }
      }
      for (let i = 0; i < validas.length; i += 1) {
        const f = validas[i];
        const fid = Number(f.id);
        const v = valores(f, i);
        /* «PRECIO FINAL» CON OTRO % SIN FACTURA (9/10/2026, pedido del dueño):
         * si cambió el % y no el desembolso cargado, el neto de la mercadería se
         * conserva y se recalcula lo que se paga con el reparto nuevo (la misma
         * regla que «Aplicar a todos sus productos»). La pantalla ya lo hace en
         * vivo; esto cubre a cualquier otro que guarde. */
        const ant: any = porId.get(fid);
        if (ant && ant.modoCosto === 'final' && v.modoCosto === 'final' && Number(ant.costoFinal) > 0
          && Math.abs(v.porcSinFactura - (Number(ant.porcSinFactura) || 0)) > 1e-9
          && Math.abs(v.costoFinal - Number(ant.costoFinal)) < 0.005) {
          const factor = (q: number) => (1 - q / 100) * (1 + (Number(p.iva) || 0) / 100) + q / 100;
          v.costoFinal = Math.round((Number(ant.costoFinal) / factor(Number(ant.porcSinFactura) || 0)) * factor(v.porcSinFactura) * 100) / 100;
        }
        if (porId.has(fid)) {
          cambiosAudit.push(...this.audit.diferencias(
            baseAudit(v.proveedorId), fotoFormato(porId.get(fid)), fotoFormato(v), CAMPOS_FORMATO,
          ));
          await tx.update(productoProveedores).set(v)
            .where(eq(productoProveedores.id, fid));
        } else {
          cambiosAudit.push({ ...baseAudit(v.proveedorId), campo: 'Formato', antes: '(no estaba)', despues: resumenFormato(v) });
          await tx.insert(productoProveedores).values(v);
        }
      }
      await this.audit.registrar(cambiosAudit, tx);

      /*
       * EL BULTO DE LA FICHA SE COMPLETA SOLO (25/8). `productos.
       * unidades_por_bulto` es lo que hace que el pedido ofrezca "por caja",
       * y el formato de compra recién guardado ya trae ese mismo bulto físico
       * cargado mirando la factura. Misma regla que el script db:bulto, acá
       * para que el hueco no se vuelva a abrir con cada producto nuevo:
       * SOLO RELLENA LO VACÍO (nunca pisa lo cargado a mano), solo enteros,
       * y solo si todos los formatos declaran EL MISMO bulto — con dos
       * proveedores en desacuerdo no hay respuesta única y elegir sería
       * inventar: ese caso queda para el ojo humano, como en el script.
       */
      if (p.tipo === 'entero' && !(Number(p.unidadesPorBulto) > 1)) {
        const bultos = [...new Set(validas.map((f) => plata(f.cantidad, 1_000_000) || 1).filter((c) => c > 1))];
        if (bultos.length === 1) {
          await tx.update(productos).set({ unidadesPorBulto: bultos[0] })
            .where(eq(productos.id, id));
        }
      }
    });
    // El costo pudo cambiar → el precio también. Queda en la evolución, FIRMADA:
    // el cartel que le salta al cajero dice de quién vino el precio nuevo.
    await this.evolucion.snapshot([id], 'formato_compra', { usuarioId: usuarioAudit ?? null });
    return this.get(id);
  }

  /**
   * Reemplaza el FORMATO DE VENTA del producto: en qué listas se vende, con qué
   * markup y desde cuántas unidades. La lista aporta solo su identidad; el
   * precio lo define esta tabla.
   */
  async setListas(id: number, items: any[], usuarioId?: number | null) {
    const [p] = await this.db.select().from(productos).where(eq(productos.id, id)).limit(1);
    if (!p) throw new NotFoundException('Producto inexistente.');
    await this.listas.setFormato(id, items || []);
    /*
     * Markup nuevo o lista nueva = precio nuevo. Queda en la evolución, y
     * FIRMADA (23/9/2026): esta es LA puerta por la que se cambia un precio a
     * mano, y el historial la guardaba sin autor. El cartel del cajero decía
     * "actualizó un precio" —así, huérfano— cuando lo que necesita es saber a
     * quién preguntarle: "Ana actualizó un precio".
     */
    await this.evolucion.snapshot([id], 'formato_venta', { usuarioId: usuarioId ?? null });
    return this.get(id);
  }

  /**
   * El formato de venta de UN PAQUETE fraccionado (0053).
   *
   * Devuelve el producto MADRE completo: el paquete no es una entidad separada
   * para la pantalla —vive dentro de su madre, con su stock y sus movimientos—
   * así que quien guardó recibe todo el árbol actualizado de una.
   *
   * No dispara `evolucion.snapshot`: el historial de precios es por (producto,
   * lista) y todavía no distingue paquetes, así que llamarlo daría la impresión
   * de auditoría sin auditar nada. Está anotado como pendiente en /info.
   */
  async setListasPresentacion(presId: number, items: any[]) {
    const [pr] = await this.db.select().from(presentaciones)
      .where(eq(presentaciones.id, presId)).limit(1);
    if (!pr) throw new NotFoundException('Presentación inexistente.');
    await this.listas.setFormatoPresentacion(presId, items || []);
    return this.get(pr.productoId);
  }
}

@Controller('productos')
export class ProductosController {
  constructor(private readonly svc: ProductosService) {}

  /* El «Sin factura %» de la ficha a todos los productos del proveedor: mueve
   * costos y góndola de golpe, así que es de un jefe (y la ficha lo ofrece solo a ellos). */
  @Permiso('compras.productos')
  @Get('sin-factura-proveedor/:proveedorId')
  sinFacturaDeProveedor(@Param('proveedorId', ParseIntPipe) proveedorId: number, @Auth() sesion: Sesion) {
    if (!esJefe(sesion)) throw new ForbiddenException('Lo aplica un administrador.');
    return this.svc.sinFacturaDeProveedor(proveedorId);
  }

  @Permiso('compras.productos')
  @Get('comision-proveedor/:proveedorId')
  comisionDeProveedor(@Param('proveedorId', ParseIntPipe) proveedorId: number, @Auth() sesion: Sesion) {
    if (!esJefe(sesion)) throw new ForbiddenException('Lo aplica un administrador.');
    return this.svc.comisionDeProveedor(proveedorId);
  }

  @Permiso('compras.productos')
  @Post('comision-proveedor/:proveedorId')
  aplicarComisionProveedor(@Param('proveedorId', ParseIntPipe) proveedorId: number, @Body() body: any, @Auth() sesion: Sesion) {
    if (!esJefe(sesion)) throw new ForbiddenException('Lo aplica un administrador.');
    return this.svc.aplicarComisionProveedor(proveedorId, body?.comision, sesion?.usuarioId ?? null);
  }

  @Permiso('compras.productos')
  @Post('sin-factura-proveedor/:proveedorId')
  aplicarSinFacturaProveedor(@Param('proveedorId', ParseIntPipe) proveedorId: number, @Auth() sesion: Sesion) {
    if (!esJefe(sesion)) throw new ForbiddenException('Lo aplica un administrador.');
    return this.svc.aplicarSinFacturaProveedor(proveedorId, sesion?.usuarioId ?? null);
  }

  /*
   * El catálogo lo lee todo el sistema, así que la LECTURA sigue abierta — pero
   * los costos de compra y los márgenes solo viajan a quien tiene permiso para
   * verlos. Sin esto, un cajero leía el margen de cada producto con el mismo
   * token que le da su propio login.
   */
  @Get() list(@Auth() auth: Sesion) {
    return this.svc.list(tienePermiso(auth.permisos, ['precios', 'compras.productos']), ocultaCostoUnitario(auth.permisos));
  }
  /** Antes de `:id`, si no "siguiente-codigo" entra como id y revienta. */
  @Get('siguiente-codigo') siguienteCodigo() { return this.svc.siguienteCodigo(); }
  /**
   * Un EAN-13 propio libre para el botón "Generar" de la presentación.
   * `excluir` son los códigos que la pantalla tiene sin guardar todavía.
   */
  @Get('siguiente-ean') siguienteEan(@Query('excluir') excluir?: string) {
    return this.svc.siguienteEan13(String(excluir || '').split(',').filter(Boolean));
  }
  /** La guía de importaciones por proveedor. Antes de `:id`, igual que las de arriba. */
  @Permiso('compras.productos')
  @Get('importaciones-por-proveedor') importaciones() { return this.svc.importacionesPorProveedor(); }
  @Get(':id') get(@Param('id', ParseIntPipe) id: number, @Auth() auth: Sesion) {
    return this.svc.get(id, tienePermiso(auth.permisos, ['precios', 'compras.productos']), ocultaCostoUnitario(auth.permisos));
  }

  @Permiso('compras.productos')
  @Post() create(@Body() dto: UpsertProductoDto) { return this.svc.create(dto); }
  /** Catálogo completo de un proveedor, en una sola transacción. */
  @Permiso('compras.productos')
  @Post('importar') importar(@Body() dto: ImportarDto) { return this.svc.importar(dto); }
  /**
   * Los productos elegidos, completos, en un archivo para importar en otro ERP
   * (24/10/2026). Lleva costos y proveedores: solo el superadmin.
   */
  @Permiso('compras.productos')
  @Post('exportar')
  async exportar(@Body() body: any, @Auth() sesion: Sesion, @Res({ passthrough: true }) res: Response) {
    if (!sesion?.permisos?.includes('*')) throw new ForbiddenException('Exportar productos es exclusivo del superadmin.');
    const archivo = await this.svc.exportar(body?.ids, body?.fotos === true);
    res.setHeader('Content-Disposition', `attachment; filename="productos-${fechaQr(new Date(archivo.exportadoEn))}.json"`);
    return archivo;
  }

  /** Solo costos, sin el maestro: ver el comentario del servicio. */
  @Permiso('compras.productos')
  @Post('importar-costos')
  importarCostos(@Body() dto: ImportarCostosDto, @Auth() sesion: Sesion) {
    return this.svc.importarCostos(dto, sesion?.usuarioId ?? null);
  }
  /** Pasar artículos de una lista a otra: misma llave que editar un formato de venta. */
  @Permiso('precios', 'ventas.listas')
  @Post('mover-lista')
  moverLista(@Body() dto: MoverListaDto, @Auth() sesion: Sesion) {
    return this.svc.moverLista(dto, sesion?.usuarioId ?? null);
  }
  /** Agregar productos a una lista de a muchos: misma llave que mover. */
  @Permiso('precios', 'ventas.listas')
  @Post('agregar-a-lista')
  agregarALista(@Body() dto: AgregarAListaDto, @Auth() sesion: Sesion) {
    return this.svc.agregarALista(dto, sesion?.usuarioId ?? null);
  }
  /** Sacar productos de una lista de a muchos (la ESPECIAL X3): misma llave. */
  @Permiso('precios', 'ventas.listas')
  @Post('quitar-de-lista')
  quitarDeLista(@Body() dto: QuitarDeListaDto, @Auth() sesion: Sesion) {
    return this.svc.quitarDeLista(dto, sesion?.usuarioId ?? null);
  }
  /** Formatos de venta de un proveedor: misma llave que editar el de un producto. */
  @Permiso('precios', 'ventas.listas')
  @Post('importar-formatos-venta')
  importarFormatosVenta(@Body() dto: ImportarFormatosVentaDto, @Auth() sesion: Sesion) {
    return this.svc.importarFormatosVenta(dto, sesion?.usuarioId ?? null);
  }

  /** Solo categoría y etiquetas, sin el maestro: ver el comentario del servicio. */
  @Permiso('compras.productos')
  @Post('actualizar-clasificacion')
  actualizarClasificacion(@Body() dto: ActualizarClasificacionDto) {
    return this.svc.actualizarClasificacion(dto);
  }

  @Permiso('compras.productos')
  @Patch(':id') update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpsertProductoDto, @Auth() sesion: Sesion) {
    return this.svc.update(id, dto, sesion?.usuarioId ?? null);
  }

  /**
   * EL TEXTO DEL CARTEL DE GÓNDOLA, y nada más (0083).
   *
   * Endpoint aparte en vez de mandarlo por el `PATCH` de arriba, por dos
   * motivos. **Quién**: los carteles los rehace el que maneja precios, y ese
   * puede no tener `compras.productos` —que habilita editar costos, códigos y
   * dar de baja un producto—; darle el update completo para que pueda escribir
   * dos líneas de texto sería abrir de más. **Qué**: este endpoint no puede
   * tocar ninguna otra cosa del producto ni aunque le manden el body entero.
   *
   * Desde el 21/9/2026 acepta además `ventas.carteles`, que es de fábrica para
   * todos los roles: rehacer el cartel de un estante es trabajo de mostrador.
   * Abrirlo es seguro justamente por el **qué** de arriba — de acá no sale
   * ningún precio ni ningún dato del producto, solo el texto del cartel.
   */
  @Permiso('compras.productos', 'ventas.cambios', 'ventas.carteles')
  @Patch(':id/cartel') cartel(@Param('id', ParseIntPipe) id: number, @Body() dto: CartelDto) {
    return this.svc.guardarCartel(id, dto);
  }
  /** Lo de la tienda (19/10/2026): destacado y mínimo web, con la llave de la ficha. */
  @Permiso('compras.productos')
  @Patch(':id/tienda')
  tienda(@Param('id', ParseIntPipe) id: number, @Body() dto: TiendaProductoDto, @Auth() sesion: Sesion) {
    return this.svc.cambiarTienda(id, dto, sesion?.usuarioId ?? null);
  }
  /** El control de stock del producto (0129): misma llave que editar la ficha. */
  @Permiso('compras.productos')
  @Patch(':id/control-stock')
  controlStock(@Param('id', ParseIntPipe) id: number, @Body() dto: ControlStockDto, @Auth() sesion: Sesion) {
    return this.svc.cambiarControlStock(id, dto.controlStock, sesion?.usuarioId ?? null);
  }
  @Permiso('compras.productos')
  @Delete(':id') remove(@Param('id', ParseIntPipe) id: number) { return this.svc.remove(id); }

  /** Dar de baja (discontinuado / archivado) y reactivar: el mismo endpoint. */
  @Permiso('compras.productos')
  @Post(':id/estado')
  cambiarEstado(@Param('id', ParseIntPipe) id: number, @Body() dto: CambiarEstadoDto) {
    return this.svc.cambiarEstado(id, dto);
  }

  /* Los discontinuados que ya se agotaron: sugerencia, no automatismo. */
  @Get('sugerencias/archivado') sugerenciasArchivado() { return this.svc.sugerenciasArchivado(); }
  @Permiso('compras.productos')
  @Post('archivar-lote') archivarLote(@Body() dto: ArchivarLoteDto) {
    return this.svc.archivarLote(dto.ids, dto.motivo);
  }
  /* Acciones en lote de Almacén › Existencias: la misma llave que editar la ficha y dar de baja. */
  @Permiso('compras.productos')
  @Post('baja-lote') bajaLote(@Body() dto: BajaLoteDto, @Auth() sesion: Sesion) {
    return this.svc.bajaLote(dto, sesion?.usuarioId ?? null);
  }
  @Permiso('compras.productos')
  @Post('clasificar-lote') clasificarLote(@Body() dto: ClasificarLoteDto, @Auth() sesion: Sesion) {
    return this.svc.clasificarLote(dto, sesion?.usuarioId ?? null);
  }

  @Permiso('compras.productos')
  @Put(':id/presentaciones')
  setPresentaciones(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.svc.setPresentaciones(id, body?.presentaciones ?? body);
  }

  @Permiso('compras.productos')
  @Put(':id/formatos-compra')
  setFormatosCompra(@Param('id', ParseIntPipe) id: number, @Body() body: any, @Auth() sesion: Sesion) {
    return this.svc.setFormatosCompra(id, body?.formatos ?? body?.proveedores ?? body, sesion?.usuarioId ?? null);
  }

  @Permiso('precios', 'ventas.listas')
  @Put(':id/listas')
  setListas(@Param('id', ParseIntPipe) id: number, @Body() body: any, @Auth() sesion: Sesion) {
    return this.svc.setListas(id, body?.listas ?? body?.listasPrecio ?? body, sesion?.usuarioId ?? null);
  }

  /**
   * El formato de venta de un PAQUETE fraccionado. Va por su propia ruta y no
   * por la de la madre: son dos cosas que se cotizan por separado, y mezclarlas
   * en un mismo PUT haría que guardar una pudiera borrar la otra.
   */
  @Permiso('precios', 'ventas.listas')
  @Put('presentaciones/:presId/listas')
  setListasPresentacion(@Param('presId', ParseIntPipe) presId: number, @Body() body: any) {
    return this.svc.setListasPresentacion(presId, body?.listas ?? body);
  }
}

@Module({
  imports: [ConfiguracionModule, ListasModule, CatalogosModule, PreciosModule, AuditoriaModule],
  controllers: [ProductosController],
  providers: [ProductosService],
  exports: [ProductosService],
})
export class ProductosModule {}
