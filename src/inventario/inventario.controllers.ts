/**
 * LOS CONTROLLERS DEL ALMACÉN — permisos, sucursal y validación
 * ============================================================================
 * Hasta acá estos 26 endpoints eran la puerta más abierta del sistema: **cero
 * `@Permiso`, cero `@Auth()` y `@Body() any` en los ocho POST**. El catálogo de
 * permisos que los describe existe desde siempre (`usuarios.module.ts`) y lo
 * miraba **únicamente el navegador**: el rol Cafetería —que ve una sola
 * pantalla— copiaba su token y con un POST daba de baja 300 kg como merma, o
 * los inventaba.
 *
 * Tres reglas, y las tres estaban escritas en otro lado:
 *
 *  1. LA LLAVE. Sección (`almacen.*`) para mirar, acción para operar. Cuando la
 *     acción es más fuerte que la pantalla —dar de baja mercadería, fraccionar,
 *     preparar un pedido— va sola en el método: las claves de un mismo
 *     `@Permiso` se evalúan con O, así que ponerla al lado de la sección sería
 *     lo mismo que no ponerla.
 *
 *  2. LA SUCURSAL sale de la sesión. `sucursalDeOperacion` para lo que se
 *     GRABA, `soloSuSucursal` para lo que se TOCA. Esto no era un ataque de
 *     consola: el desplegable del panel listaba todas las sucursales sin mirar
 *     el rol, así que el repositor de Fontana elegía "Express 2" y le bajaba el
 *     stock a un local donde no pisa.
 *
 *  3. LOS NÚMEROS. `@Body() any` deja pasar `cantidad: 1e999`, que es
 *     `Infinity`, que es `> 0` y por lo tanto pasa el guard del servicio. La
 *     fila de stock queda en `Infinity` PARA SIEMPRE —`Infinity − 300` sigue
 *     siendo `Infinity`— y solo se arregla con un UPDATE a mano.
 *
 * LAS TRANSFERENCIAS tienen su propia regla, decidida por el dueño (13/8): cada
 * sucursal PREPARA lo que sale de ella (`origenId`) y PIDE y RECIBE lo que
 * llega a ella (`destinoId`). El único pedido que prepara alguien que no es su
 * dueño es el de la Cafetería, y ese va por otro circuito (`cafeteria/`).
 */
import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Inject, NotFoundException, Param,
  ParseIntPipe, Patch, Post, Put, Query, Req, Res,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString,
  Matches, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';
import { Auth, Permiso, Sesion } from '../auth/auth.decoradores';
import { esJefe, ocultaCostoUnitario, soloSuSucursal, sucursalDeOperacion, tienePermiso } from '../auth/auth.guard';

/** Quién ve el detalle de compra en la carga inicial (ver `bootstrapCatalogo`). */
const verCostos = (sesion: Sesion) => tienePermiso(sesion?.permisos ?? [], ['precios', 'compras.productos']);
import { InventarioService } from './inventario.service';
import { DRIZZLE, Database } from '../db/drizzle';
import { productosSinMovimiento } from './sin-movimiento';
import { datosBajosStock } from './bajos-stock';
import { coherenciaStock, kardexProducto } from './kardex-consulta';
import { sinStockDesde } from './sin-stock-desde';
import { ConfiguracionService } from '../configuracion/configuracion.module';
import { desc, eq, sql } from 'drizzle-orm';
import {
  pedidosProveedorEnviados, productos as productosT, proveedores as proveedoresT, sucursales as sucursalesT, ultimoPedidoProveedor, usuarios as usuariosT,
} from '../db/schema';

/*
 * TOPES. Cien mil unidades es más de lo que entra en cualquier depósito de este
 * negocio, y ese es el punto: lo que hay que impedir no es la carga grande sino
 * la imposible. `@Max` además rechaza `Infinity` (class-validator lo compara), y
 * `@IsNumber()` por sí solo ya rechaza `NaN` — que es lo que dejaba 200 kg
 * varados en `en_transito` sin salida cuando llegaba `cantidadRecibida: "x"`.
 */
const MAX_CANT = 100_000;
const MAX_ITEMS = 300;

/**
 * QUÉ MOVIMIENTOS SE PUEDEN CARGAR A MANO.
 *
 * `TIPOS_MOV` del servicio tiene once y el endpoint los aceptaba todos, pero
 * seis de ellos son la firma de un documento: `compra` la pone la factura,
 * `venta_granel` y `venta_fraccionada` el ticket, `transferencia` el remito,
 * `fraccionamiento` su propia operación y `envio_cafeteria` el envío. Cargarlos
 * a mano es inventar un documento que no existe — con `venta_granel` se
 * descuenta stock sin ticket ni caja, que es la forma prolija de tapar un
 * faltante, y el arqueo no lo ve nunca.
 *
 * Quedan los cinco que SON del almacén: los que corrigen la realidad contra el
 * papel, y que por eso mismo cada uno pide su propia llave.
 */
const TIPOS_MANUALES = ['devolucion', 'ajuste', 'merma', 'vencido', 'defectuoso'] as const;

/** Las bajas por pérdida tienen llave propia; el resto va con `inventario`. */
const LLAVE_DE_TIPO: Record<string, string> = {
  merma: 'merma',
  vencido: 'merma',
  defectuoso: 'defectuoso',
};

/*
 * SIN CompraDto: el ingreso de mercadería a mano se cerró el 18/8/2026 (pedido
 * del dueño). La mercadería entra por la FACTURA de Compras, que es la que trae
 * el costo, el proveedor y la deuda; el motor (`inv.opCompra`) sigue existiendo
 * porque lo usan la factura y los seeds, pero ya no hay puerta HTTP propia.
 */


class RenglonFraccionadoDto {
  @IsInt() productoId!: number;
  @IsInt() presId!: number;
  /* En castellano (26/9/2026): el mensaje por defecto era "items.0.cant must
   * be an integer number", y eso le llegaba tal cual a quien fraccionaba. */
  @IsInt({ message: 'La cantidad de paquetes tiene que ser un número entero.' })
  @Min(1, { message: 'Cada renglón lleva al menos 1 paquete.' })
  @Max(MAX_CANT, { message: `No se registran más de ${MAX_CANT} paquetes en un renglón.` })
  cant!: number;
}

/** Registrar fraccionado: la cabecera y los renglones de la tanda (0102). */
class FraccionarRegistroDto {
  @IsOptional() @IsInt() sucursalId?: number;
  @IsOptional() @IsInt() operadorId?: number;
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
  /** Para asentar un fraccionado que se olvidó cargar: el día y el turno en que se hizo. */
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) dia?: string;
  @IsOptional() @IsIn(['manana', 'tarde']) turno?: 'manana' | 'tarde';
  /** Cargado desde un pedido de fraccionado de la Distribuidora (0169): se cierra en la misma transacción. */
  @IsOptional() @IsInt() pedidoId?: number;
  @IsArray() @ArrayMaxSize(MAX_ITEMS) @ValidateNested({ each: true }) @Type(() => RenglonFraccionadoDto)
  items!: RenglonFraccionadoDto[];
}

class CorregirFraccionadoDto {
  @IsInt() productoId!: number;
  @IsOptional() @IsInt() sucursalId?: number;
  @IsInt() presId!: number;
  /*
   * CUÁNTOS PAQUETES HAY DE VERDAD, no la diferencia contra lo cargado.
   *
   * El DTO decía `diferencia` y el servicio lee `cantidadReal` — el modal manda
   * `cantidadReal`. Con `whitelist: true` el pipe borra lo que el DTO no
   * declara, así que al servicio le llegaba `undefined`, `Math.round(Number(
   * undefined))` daba NaN y la pantalla contestaba "La cantidad real no puede
   * ser negativa" hiciera lo que hiciera: la corrección de fraccionado no se
   * podía usar. El nombre lo manda el servicio, que es el que decide la cuenta.
   */
  @IsNumber() @Min(0) @Max(MAX_CANT) cantidadReal!: number;
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
  @IsOptional() @IsInt() operadorId?: number;
  /** Al BAJAR paquetes, qué pasó con los que faltan (ver `opCorregirFraccionado`). */
  @IsOptional() @IsIn(['conteo', 'faltante']) causa?: 'conteo' | 'faltante';
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) dia?: string;
  @IsOptional() @IsIn(['manana', 'tarde']) turno?: 'manana' | 'tarde';
}

class MovimientoDto {
  @IsInt() productoId!: number;
  @IsOptional() @IsInt() sucursalId?: number;
  @IsOptional() @IsInt() presId?: number | null;
  @IsIn(TIPOS_MANUALES as unknown as string[]) tipo!: string;
  @IsNumber() @Min(0.001) @Max(MAX_CANT) cantidad!: number;
  /** Solo lo miran los tipos de dirección 0 (`ajuste`): +1 suma, cualquier otro resta. */
  @IsOptional() @IsInt() signo?: number;
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
}

/* Los `usuarioId` de los DTOs de este archivo se fueron el 25/8/2026: el autor
 * de cada operación sale de la SESIÓN (como en Ventas y Cobranzas), no de lo
 * que mande el cliente — una traza que elige el cliente no prueba nada. Los
 * frontends viejos que todavía lo manden no rompen: `whitelist` lo descarta. */
class DescartarEstadoDto {
  @IsInt() productoId!: number;
  @IsOptional() @IsInt() sucursalId?: number;
  @IsOptional() @IsInt() presId?: number | null;
  @IsIn(['vencido', 'defectuoso'], { message: 'Solo se descarta lo vencido o lo defectuoso: lo disponible que se tiró es una merma.' }) estado!: 'vencido' | 'defectuoso';
  @IsNumber() @Min(0.001) @Max(MAX_CANT) cantidad!: number;
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
}

class AbrirBorradorDto {
  @IsInt() origenId!: number;
  @IsOptional() @IsInt() destinoId?: number;
}

class ItemBorradorDto {
  @IsInt() productoId!: number;
  @IsOptional() @IsInt() presId?: number | null;
  @IsNumber() @Min(0) @Max(MAX_CANT) cantidad!: number;
}

class GuardarBorradorDto {
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_ITEMS) @ValidateNested({ each: true }) @Type(() => ItemBorradorDto)
  items?: ItemBorradorDto[];
  @IsOptional() @IsString() @MaxLength(500) observaciones?: string;
}

class CrearEnvioDto {
  @IsInt() destinoId!: number;
  @IsOptional() @IsInt() origenId?: number;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MAX_ITEMS) @ValidateNested({ each: true }) @Type(() => ItemBorradorDto)
  items!: ItemBorradorDto[];
  @IsOptional() @IsString() @MaxLength(500) observaciones?: string;
}

class AvanzarDto {
  @IsOptional() @IsString() desde?: string;
}

class EditarItemDto {
  @IsOptional() @IsNumber() @Min(0) @Max(MAX_CANT) cantidadPreparada?: number;
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
}

class AgregarItemDto {
  @IsInt() productoId!: number;
  @IsOptional() @IsInt() presId?: number | null;
  @IsNumber() @Min(0.001) @Max(MAX_CANT) cantidad!: number;
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
}

class OperadorRenglonDto {
  @IsInt() itemId!: number;
  @IsInt() operadorId!: number;
}

class ConfirmarListaDto {
  @IsIn(['enteros', 'granel']) tipo!: 'enteros' | 'granel';
  @IsBoolean() listo!: boolean;
  /** Solo lo mira la lista de granel, y solo si confirmar tiene que fraccionar: quién armó TODA la lista. */
  @IsOptional() @IsInt() operadorId?: number;
  /** Los productos que armó otra persona (6/11/2026): pisan a `operadorId` en ese renglón. */
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_ITEMS) @ValidateNested({ each: true }) @Type(() => OperadorRenglonDto)
  operadores?: OperadorRenglonDto[];
}

class ItemRecibidoDto {
  @IsInt() itemId!: number;
  /* `@IsNumber()` rechaza NaN: con `cantidadRecibida: "x"` los dos `if` de la
   * recepción daban falso y la mercadería no entraba al destino, no volvía al
   * origen y no generaba incidencia — quedaba en `en_transito` con el remito ya
   * cerrado, y no hay ningún camino en el código que la saque de ahí. */
  @IsNumber() @Min(0) @Max(MAX_CANT) cantidadRecibida!: number;
}

class RecibirDto {
  @IsOptional() @IsArray() @ArrayMaxSize(MAX_ITEMS) @ValidateNested({ each: true }) @Type(() => ItemRecibidoDto)
  items?: ItemRecibidoDto[];
  @IsOptional() @IsString() @MaxLength(500) observaciones?: string;
}

class CrearIncidenciaDto {
  @IsInt() productoId!: number;
  @IsOptional() @IsInt() sucursalId?: number;
  @IsOptional() @IsInt() presId?: number | null;
  @IsString() @MaxLength(40) tipo!: string;
  @IsNumber() @Min(0.001) @Max(MAX_CANT) cantidad!: number;
  /** A quién se le ATRIBUYE el faltante. NO es el autor: ese sale de la sesión. */
  @IsOptional() @IsInt() responsableId?: number;
  @IsOptional() @IsString() @MaxLength(300) motivo?: string;
}

class ResolverIncidenciaDto {
  @IsString() @MaxLength(40) resolucion!: string;
  /**
   * Cuántas unidades hay EN LA GÓNDOLA, para la resolución `ajustado` de una
   * venta sin stock (0096). El stock queda en este número — no se le suma lo
   * que faltaba: entre la venta y este momento pudo entrar mercadería.
   */
  @IsOptional() @IsNumber() @Min(0) @Max(MAX_CANT) contado?: number;
}

class CerrarAnterioresDto {
  /** Solo las de esta sucursal; sin ella, todas. */
  @IsOptional() @IsInt() sucursalId?: number;
}

/* ------------------------------ Lecturas ------------------------------ */

@Controller('stock')
export class StockController {
  constructor(private readonly inv: InventarioService) {}

  @Get()
  @Permiso('almacen.existencias', 'compras.productos')
  existencias(@Auth() sesion: Sesion) {
    return this.inv.existencias(soloSuSucursal(sesion));
  }

  /** Cuánto granel quedó en negativo: lo que hay que contar antes de prender el control (1/10/2026). */
  @Get('granel-negativo')
  @Permiso('ventas.configuracion', 'almacen.configuracion', 'almacen.existencias')
  granelNegativo() {
    return this.inv.granelNegativo('granel');
  }

  /** Lo mismo para los enteros. */
  @Get('enteros-negativo')
  @Permiso('ventas.configuracion', 'almacen.configuracion', 'almacen.existencias')
  enterosNegativo() {
    return this.inv.granelNegativo('entero');
  }
}

/** Cuándo arrancó este proceso de la API: entra en el ETag del bootstrap (ver `parte`). */
const ARRANQUE = Date.now().toString(36);

@Controller('bootstrap')
export class BootstrapController {
  constructor(private readonly inv: InventarioService) {}

  /**
   * Snapshot completo del inventario. QUEDA ABIERTO a cualquier sesión válida, y
   * es una decisión, no un olvido: lo llama el sidebar de **todos** los módulos
   * para los contadores del menú, así que un `@Permiso` acá le deja el menú roto
   * a quien solo tiene Ventas. Lo que sí hay que recortar es su CONTENIDO —hoy
   * viaja el catálogo con costos y márgenes—, y eso queda anotado en /info
   * porque toca lo que consumen cuatro pantallas.
   */
  @Get()
  bootstrap(@Auth() sesion: Sesion) {
    return this.inv.bootstrap(soloSuSucursal(sesion), verCostos(sesion), ocultaCostoUnitario(sesion?.permisos ?? []));
  }

  /*
   * LAS TRES PARTES, cada una con su versión (ver el encabezado de
   * `bootstrap` en el servicio). Es HTTP de libro: la respuesta lleva un
   * `ETag` con la versión y `Cache-Control: private, no-cache`, que quiere
   * decir "guardalo, pero preguntame siempre antes de usarlo". El navegador
   * guarda el cuerpo y en la próxima manda `If-None-Match` solo; si la versión
   * es la misma, se le contesta 304 sin cuerpo y él reutiliza el suyo — y eso
   * sobrevive a un F5, porque vive en la caché del navegador y no en la
   * memoria de la pestaña.
   *
   * LA VERSIÓN SE LEE ANTES DE ARMAR NADA. Es lo que hace que un 304 cueste
   * una consulta a tres secuencias en vez de veinte consultas y 10 MB. Y se
   * lee antes y no después por lo que explica `versiones()`: la versión no
   * puede ser más nueva que el contenido que viaja con ella.
   */
  /*
   * LA VERSIÓN LLEVA A QUIÉN SE LE ARMÓ (25/9/2026). Desde que base y catálogo
   * dependen de la sesión (pedidos de su sucursal, detalle de compra según la
   * llave), el mismo número de versión ya no alcanza para decir "es la misma
   * respuesta": la variante va en el ETag, y un navegador que cambia de
   * usuario no reutiliza lo que se le armó al anterior.
   */
  @Get('base')
  base(@Req() req: any, @Res() res: any, @Auth() sesion: Sesion) {
    const suc = soloSuSucursal(sesion);
    return this.parte(req, res, 'base', `s${suc ?? 'todas'}`, () => this.inv.bootstrapBase(suc));
  }

  @Get('catalogo')
  catalogo(@Req() req: any, @Res() res: any, @Auth() sesion: Sesion) {
    const ve = verCostos(sesion);
    const nada = ocultaCostoUnitario(sesion?.permisos ?? []);
    return this.parte(req, res, 'catalogo', ve ? 'costos' : (nada ? 'sin-costo-unitario' : 'sin-costos'),
      () => this.inv.bootstrapCatalogo(ve, nada));
  }

  @Get('stock')
  stock(@Req() req: any, @Res() res: any) {
    return this.parte(req, res, 'stock', 'todos', () => this.inv.bootstrapStock());
  }

  /*
   * EL ETAG TAMBIÉN LLEVA EL ARRANQUE DE LA API (19/10/2026). La versión dice
   * si cambiaron los DATOS; si cambia el CÓDIGO (un campo nuevo, como la foto
   * del producto), la versión puede ser la misma y el navegador seguía usando
   * su copia vieja — sin el campo — hasta que alguien tocara el catálogo. Con
   * el arranque, después de cada deploy cada equipo baja una vez y listo.
   */
  private async parte(req: any, res: any, nombre: 'base' | 'catalogo' | 'stock', variante: string, armar: () => Promise<unknown>) {
    const v = await this.inv.versiones();
    const etag = `"inv-${nombre}-${v[nombre]}-${variante}-${ARRANQUE}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    // `If-None-Match` puede traer varios, separados por coma.
    const pedidos = String(req.headers?.['if-none-match'] ?? '').split(',').map((x: string) => x.trim());
    if (pedidos.includes(etag)) {
      res.status(304).end();
      return;
    }
    res.json(await armar());
  }
}

@Controller('movimientos')
export class MovimientosController {
  constructor(private readonly inv: InventarioService, @Inject(DRIZZLE) private readonly db: Database) {}

  /**
   * LA FICHA DE UN PRODUCTO (20/10/2026): todo lo que le pasó, con lo que movió
   * cada movimiento y el saldo que dejó, y si su stock cierra. El que no es jefe
   * ve su sucursal, como en el historial.
   */
  @Get('kardex')
  @Permiso('almacen.operaciones', 'compras.historial')
  async kardex(
    @Auth() sesion: Sesion,
    @Query('productoId') productoId?: string,
    @Query('sucursalId') sucursalId?: string,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('tipo') tipo?: string,
  ) {
    const id = Number(productoId);
    if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('Elegí el producto.');
    const r = await kardexProducto(this.db, id, {
      sucursalId: soloSuSucursal(sesion) ?? (sucursalId ? Number(sucursalId) : null), desde, hasta, tipo,
    });
    if (!r) throw new NotFoundException('Ese producto no existe.');
    return r;
  }

  /** ¿El stock de TODOS los productos se explica con sus movimientos? A pedido (lee todo). */
  @Get('coherencia')
  @Permiso('almacen.operaciones', 'compras.historial')
  coherencia(@Auth() sesion: Sesion, @Query('sucursalId') sucursalId?: string) {
    return coherenciaStock(this.db, soloSuSucursal(sesion) ?? (sucursalId ? Number(sucursalId) : null));
  }

  /**
   * SIN STOCK DESDE CUÁNDO (29/10/2026): de cada artículo en 0 en cada local, el
   * día que se quedó sin stock y si se lo pidió después. Lo usa la consulta de
   * existencias (Alt+F3), así que lo abre quien abre esa consulta. Son fechas
   * y pedidos, sin plata.
   */
  @Get('sin-stock-desde')
  @Permiso('ventas.pos', 'almacen.existencias', 'compras.productos')
  sinStock() {
    return sinStockDesde(this.db);
  }

  /** El historial completo del stock: solo quien tiene el libro del almacén. */
  @Get()
  @Permiso('almacen.operaciones', 'compras.historial')
  list(
    @Auth() sesion: Sesion,
    @Query('productoId') productoId?: string,
    /** Varios productos (CSV): lo que encuentra el buscador del historial (20/10/2026). */
    @Query('productoIds') productoIds?: string,
    @Query('sucursalId') sucursalId?: string,
    @Query('tipo') tipo?: string,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('limit') limit?: string,
  ) {
    const mia = soloSuSucursal(sesion);
    return this.inv.listMovimientos({
      productoId: productoId ? Number(productoId) : undefined,
      productoIds: productoIds ? productoIds.split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 500) : undefined,
      // El que no es jefe ve el movimiento de SU local: con el filtro libre se
      // reconstruía la operación completa de todas las sucursales.
      sucursalId: mia ?? (sucursalId ? Number(sucursalId) : undefined),
      tipo,
      desde,
      hasta,
      limit: limit ? Number(limit) : undefined,
    });
  }
}

/* ------------------------------ Operaciones ------------------------------ */

@Controller('operaciones')
@Permiso('almacen.existencias')
export class OperacionesController {
  constructor(private readonly inv: InventarioService) {}

  /** El libro del almacén: una fila por documento, valuada a costo. */
  @Get('almacen')
  @Permiso('almacen.operaciones')
  almacen(
    @Auth() sesion: Sesion,
    @Query('sucursalId') sucursalId?: string,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
  ) {
    const mia = soloSuSucursal(sesion);
    return this.inv.operacionesAlmacen({ sucursalId: mia ?? Number(sucursalId), desde, hasta });
  }

  /*
   * Sin `POST /operaciones/compra`: el ingreso a mano quedó cerrado. La entrada
   * de mercadería es la factura (Compras › Facturación); el faltante o sobrante
   * que aparece contando la góndola se resuelve en Control de stock.
   */

  /*
   * `POST /operaciones/venta` SE CERRÓ el 27/9/2026. Descontaba stock como
   * "venta" SIN crear la venta: sin ticket, sin caja y sin cliente — la forma
   * prolija de tapar un faltante (se probó: −3 u. y cero ventas registradas).
   * Ninguna pantalla la usaba. Las ventas entran por el POS; `opVenta` queda en
   * el servicio solo para las semillas.
   */

  /*
   * `POST /operaciones/fraccionar` (la de un solo producto) SE RETIRÓ el
   * 26/9/2026. Quedaba abierta para el ERP viejo durante el deploy del 0102, y
   * aceptaba "2,5 paquetes" redondeándolos en silencio a 3. El ERP usa
   * `fraccionar-registro` desde entonces; `opFraccionar` sigue en el servicio
   * solo para las semillas.
   */

  /** Registrar fraccionado: uno o varios productos, todo o nada. */
  @Post('fraccionar-registro')
  @Permiso('fraccionar')
  fraccionarRegistro(@Body() dto: FraccionarRegistroDto, @Auth() sesion: Sesion) {
    return this.inv.opFraccionarRegistro({ ...dto, usuarioId: sesion.usuarioId, sucursalId: sucursalDeOperacion(sesion, dto.sucursalId)! });
  }

  /** "Puse 20 paquetes y son 19": ajusta los paquetes Y el granel de una vez. */
  @Post('corregir-fraccionado')
  @Permiso('fraccionar')
  corregirFraccionado(@Body() dto: CorregirFraccionadoDto, @Auth() sesion: Sesion) {
    return this.inv.opCorregirFraccionado({ ...dto, usuarioId: sesion.usuarioId, sucursalId: sucursalDeOperacion(sesion, dto.sucursalId) });
  }

  /**
   * TIRAR LO VENCIDO O DEFECTUOSO (27/9/2026): la salida que esos estados no
   * tenían. Pide la misma llave que marcarlo así (vencido → `merma`,
   * defectuoso → `defectuoso`).
   */
  @Post('descartar')
  @Permiso('merma', 'defectuoso')
  descartar(@Body() dto: DescartarEstadoDto, @Auth() sesion: Sesion) {
    const llave = dto.estado === 'defectuoso' ? 'defectuoso' : 'merma';
    if (!sesion.permisos.includes('*') && !sesion.permisos.includes(llave)) {
      throw new ForbiddenException(`Tu rol no puede descartar lo ${dto.estado}.`);
    }
    return this.inv.opDescartarEstado({ ...dto, usuarioId: sesion.usuarioId, sucursalId: sucursalDeOperacion(sesion, dto.sucursalId)! });
  }

  /**
   * El movimiento manual. La llave DEPENDE DEL TIPO: dar de baja por merma o
   * por vencimiento pide `merma`, por defectuoso pide `defectuoso`, y el ajuste
   * o la devolución piden `inventario`. Es la única forma de que el permiso
   * signifique lo que dice el catálogo — con una sola llave para los cinco,
   * quien puede corregir un conteo podría asentar pérdidas.
   */
  @Post('movimiento')
  @Permiso('inventario', 'merma', 'defectuoso')
  movimiento(@Body() dto: MovimientoDto, @Auth() sesion: Sesion) {
    const llave = LLAVE_DE_TIPO[dto.tipo] ?? 'inventario';
    if (!sesion.permisos.includes('*') && !sesion.permisos.includes(llave)) {
      throw new ForbiddenException(`Tu rol no puede cargar un movimiento de tipo "${dto.tipo}".`);
    }
    /* El AJUSTE exige el motivo (19/8/2026): es la corrección a mano de un
     * número, y en el historial "Ajuste −1" sin porqué es el movimiento que
     * nadie puede explicar después. Los demás tipos ya se explican solos
     * (una merma ES el motivo); el ajuste no. */
    if (dto.tipo === 'ajuste' && !dto.motivo?.trim()) {
      throw new BadRequestException('Un ajuste necesita su motivo: es lo que queda en el historial.');
    }
    return this.inv.opSimple({ ...dto, usuarioId: sesion.usuarioId, sucursalId: sucursalDeOperacion(sesion, dto.sucursalId) });
  }
}

/* ---------------------------- Transferencias ---------------------------- */

@Controller('transferencias')
@Permiso('almacen.transferencias')
export class TransferenciasController {
  constructor(private readonly inv: InventarioService) {}

  @Get()
  list(@Auth() sesion: Sesion) {
    return this.inv.listTransferencias(soloSuSucursal(sesion));
  }

  /*
   * EL BORRADOR: el pedido que se arma durante el día (0055). `POST borrador`
   * abre o retoma el de esa ruta, `PUT` guarda la lista completa (lo llama el
   * guardado automático), `enviar` lo convierte en demanda y `DELETE` lo
   * descarta. Uno por ruta, no por cajero.
   *
   * Los cuatro se comparan contra `destinoId`, que es QUIEN PIDE. Sin eso, un
   * `PUT` con `items: []` sobre el id de otra ruta borraba el pedido que esa
   * sucursal venía armando desde la mañana — y el borrador no tiene historial,
   * así que el trabajo del día desaparecía sin dejar rastro.
   */
  /**
   * QUÉ LLEGÓ QUE ESTE LOCAL NO SABE (0083). Lo consume el armado del pedido.
   *
   * `destinoId` pasa por `sucursalDeOperacion` igual que el borrador: para el
   * cajero es SU sucursal y no la que mande, porque el cálculo es relativo al
   * local —"nunca lo tuviste", "desde tu último pedido"— y pedirlo con el id de
   * otro sería leer el historial ajeno. El jefe sí puede mirar el de cualquiera,
   * que es lo mismo que ya puede hacer con el pedido.
   */
  @Get('novedades')
  @Permiso('pedidos')
  novedades(@Query('origenId') origenId: string, @Query('destinoId') destinoId: string, @Auth() sesion: Sesion) {
    return this.inv.novedadesPedido({
      origenId: Number(origenId),
      destinoId: Number(sucursalDeOperacion(sesion, Number(destinoId))),
    });
  }

  @Post('borrador')
  @Permiso('pedidos')
  borrador(@Body() dto: AbrirBorradorDto, @Auth() sesion: Sesion) {
    const destinoId = sucursalDeOperacion(sesion, dto.destinoId);
    return this.inv.borradorTransferencia({
      origenId: Number(dto.origenId), destinoId: Number(destinoId), usuarioId: sesion.usuarioId,
    });
  }

  @Put(':id/borrador')
  @Permiso('pedidos')
  guardarBorrador(@Param('id', ParseIntPipe) id: number, @Body() dto: GuardarBorradorDto, @Auth() sesion: Sesion) {
    return this.inv.guardarBorrador(id, { ...(dto ?? {}), usuarioId: sesion.usuarioId }, soloSuSucursal(sesion));
  }

  @Post(':id/enviar')
  @Permiso('pedidos')
  enviarBorrador(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.inv.enviarBorrador(id, { usuarioId: sesion.usuarioId }, soloSuSucursal(sesion));
  }

  @Delete(':id/borrador')
  @Permiso('pedidos')
  descartarBorrador(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.inv.descartarBorrador(id, soloSuSucursal(sesion));
  }

  /**
   * ENVIAR SIN QUE LO PIDAN (0272): lo carga el que tiene la mercadería. El
   * ORIGEN es siempre la sucursal de la sesión (el jefe elige), como el destino
   * en el pedido. Mismo permiso que pedir y recibir: es el trabajo del local.
   */
  @Post('envio')
  @Permiso('pedidos')
  crearEnvio(@Body() dto: CrearEnvioDto, @Auth() sesion: Sesion) {
    return this.inv.crearEnvio({
      ...dto, origenId: Number(sucursalDeOperacion(sesion, dto.origenId)), usuarioId: sesion.usuarioId,
    }, esJefe(sesion));
  }

  /** Los envíos que esperan el visto bueno: los aprueba administración, así que solo ella los lista. */
  @Get('por-aprobar')
  porAprobar(@Auth() sesion: Sesion) {
    if (!esJefe(sesion)) throw new ForbiddenException('El visto bueno de los envíos es de administración.');
    return this.inv.enviosPorAprobar();
  }

  /** Avanza el estado. Es la preparación: se compara contra el ORIGEN. */
  @Post(':id/avanzar')
  @Permiso('preparar')
  avanzar(@Param('id', ParseIntPipe) id: number, @Body() dto: AvanzarDto, @Auth() sesion: Sesion) {
    return this.inv.avanzarTransferencia(id, sesion.usuarioId, dto?.desde, soloSuSucursal(sesion), esJefe(sesion));
  }

  /* --- Preparación en dos listas (fase "preparada"): siempre contra el ORIGEN --- */

  /** Edita cantidad preparada / motivo de un renglón (lista sin confirmar). */
  @Patch(':id/items/:itemId')
  @Permiso('preparar')
  editarItem(
    @Param('id', ParseIntPipe) id: number,
    @Param('itemId', ParseIntPipe) itemId: number,
    @Body() dto: EditarItemDto,
    @Auth() sesion: Sesion,
  ) {
    return this.inv.editarItemTransferencia(id, itemId, dto ?? {}, soloSuSucursal(sesion));
  }

  /** Agrega un renglón durante la preparación (mercadería que llegó a último momento). */
  @Post(':id/items')
  @Permiso('preparar')
  agregarItem(@Param('id', ParseIntPipe) id: number, @Body() dto: AgregarItemDto, @Auth() sesion: Sesion) {
    return this.inv.agregarItemTransferencia(id, dto ?? ({} as AgregarItemDto), soloSuSucursal(sesion));
  }

  /** Quita un renglón AGREGADO (los pedidos por el destino se ponen en 0, no se borran). */
  @Delete(':id/items/:itemId')
  @Permiso('preparar')
  quitarItem(
    @Param('id', ParseIntPipe) id: number,
    @Param('itemId', ParseIntPipe) itemId: number,
    @Auth() sesion: Sesion,
  ) {
    return this.inv.quitarItemTransferencia(id, itemId, soloSuSucursal(sesion));
  }

  /** Confirma o desconfirma una lista (enteros | granel). Confirmar = reservar stock. */
  @Post(':id/lista')
  @Permiso('preparar')
  confirmarLista(@Param('id', ParseIntPipe) id: number, @Body() dto: ConfirmarListaDto, @Auth() sesion: Sesion) {
    return this.inv.confirmarListaTransferencia(id, { ...dto, usuarioId: sesion.usuarioId }, soloSuSucursal(sesion));
  }

  /**
   * Recepción CONTADA: cantidades por renglón; la diferencia va a incidencia.
   * Contra el DESTINO — sin esto, cualquiera cerraba el remito de otra sucursal
   * declarando 0 recibido, y los 200 kg quedaban en el limbo del origen.
   */
  @Post(':id/recibir')
  @Permiso('pedidos')
  recibir(@Param('id', ParseIntPipe) id: number, @Body() dto: RecibirDto, @Auth() sesion: Sesion) {
    return this.inv.recibirTransferencia(id, { ...(dto ?? {}), usuarioId: sesion.usuarioId }, soloSuSucursal(sesion), esJefe(sesion));
  }

  /** Cancelar libera la reserva del ORIGEN. Es de administración, salvo el envío propio que espera el visto bueno (ver el servicio). */
  @Post(':id/cancelar')
  @Permiso('preparar', 'pedidos')
  cancelar(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.inv.cancelarTransferencia(id, sesion.usuarioId, soloSuSucursal(sesion), esJefe(sesion));
  }
}

/* ------------------------------ Incidencias ------------------------------ */

@Controller('incidencias')
@Permiso('almacen.incidencias')
export class IncidenciasController {
  constructor(private readonly inv: InventarioService) {}

  @Get()
  list(@Auth() sesion: Sesion) {
    return this.inv.listIncidencias(soloSuSucursal(sesion));
  }

  @Post()
  @Permiso('incidencia_crear')
  crear(@Body() dto: CrearIncidenciaDto, @Auth() sesion: Sesion) {
    return this.inv.crearIncidencia(
      { ...dto, sucursalId: sucursalDeOperacion(sesion, dto.sucursalId) },
      sesion.usuarioId,
    );
  }

  @Post(':id/avanzar')
  @Permiso('incidencia_crear')
  avanzar(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.inv.avanzarIncidencia(id, soloSuSucursal(sesion));
  }

  /**
   * RESOLVER es la acción fuerte: según la resolución, la mercadería vuelve a
   * disponible o se da de baja como pérdida real. Por eso pide `inventario` y
   * no la llave de crear — cualquiera puede reportar un faltante; cerrarlo
   * contra el stock es otra cosa.
   */
  @Post(':id/resolver')
  @Permiso('inventario')
  resolver(@Param('id', ParseIntPipe) id: number, @Body() dto: ResolverIncidenciaDto, @Auth() sesion: Sesion) {
    /* Cerrar como PÉRDIDA pide la llave de esa pérdida (27/9/2026), igual que
     * el movimiento a mano: con solo `inventario` se daba de baja como merma
     * sin tener `merma`. */
    const llave = ({ merma: 'merma', vencido: 'merma', defectuoso: 'defectuoso' } as Record<string, string>)[dto.resolucion];
    if (llave && !sesion.permisos.includes('*') && !sesion.permisos.includes(llave)) {
      throw new ForbiddenException(`Tu rol no puede cerrar una incidencia como "${dto.resolucion}".`);
    }
    return this.inv.resolverIncidencia(id, dto.resolucion, sesion.usuarioId, soloSuSucursal(sesion), dto.contado);
  }

  /**
   * CERRAR EN BLOQUE LAS VENTAS SIN STOCK ANTERIORES AL CONTROL (0159): las de
   * antes de que el stock de su producto fuera real. Toca muchas a la vez, por
   * eso es solo del superadmin. No mueve stock.
   */
  @Post('cerrar-anteriores')
  @Permiso('inventario')
  cerrarAnteriores(@Body() dto: CerrarAnterioresDto, @Auth() sesion: Sesion) {
    if (!sesion.permisos.includes('*')) throw new ForbiddenException('Cerrar en bloque es solo del superadmin.');
    return this.inv.cerrarSinStockAnteriores(dto.sucursalId ?? null, sesion.usuarioId);
  }
}

/* ==================================================================== *
 * Control de stock (0066)
 * ==================================================================== */

class CrearConteoDto {
  @IsOptional() @IsString() @MaxLength(120) nombre?: string;
  /** Quién responde por el conteo (0154): obligatorio (lo exige el servicio, con su mensaje), se escribe a mano. */
  @IsOptional() @IsString() @MaxLength(80, { message: 'El nombre del responsable es demasiado largo.' }) responsable?: string;
  /** Solo el jefe puede apagarlo: ciego por defecto es decisión del dueño. */
  @IsOptional() @IsBoolean() ciego?: boolean;
  @IsOptional() @IsInt() sucursalId?: number;
  @IsOptional() @IsInt() marcaId?: number;
  /** Varias marcas en un mismo control (12/10/2026). Vacío = todas. */
  @IsOptional() @IsArray() @ArrayMaxSize(500) @IsInt({ each: true }) marcaIds?: number[];
  @IsOptional() @IsInt() categoriaId?: number;
  @IsOptional() @IsInt() proveedorId?: number;
  @IsOptional() @IsIn(['entero', 'granel']) tipo?: 'entero' | 'granel';
  @IsOptional() @IsBoolean() soloConStock?: boolean;
  @IsOptional() @IsBoolean() incluirArchivados?: boolean;
}

class ContarItemDto {
  /**
   * `null` devuelve el renglón a pendiente ("me equivoqué de renglón").
   * `@IsOptional()` saltea null a propósito — el reset es un valor legal.
   */
  @IsOptional() @IsNumber() @Min(0) @Max(MAX_CANT) contado?: number | null;
}

class RecontarDto {
  @IsBoolean() recontar!: boolean;
}

/**
 * La doble llave del conteo, calcada del resto del sistema: la SECCIÓN
 * (`almacen.conteos`) deja abrir, contar y cerrar — registrar la realidad no
 * mueve stock. La ACCIÓN (`conteos_aplicar`) es la que ajusta mercadería y
 * plata, y arranca solo en admin: el dueño se la da a su encargado desde
 * Usuarios y roles.
 *
 * `puedeAplicar` también decide QUÉ SE VE: el ciego lo impone el servicio y
 * la llave del reporte es la misma que la del botón de aplicar — el que no
 * puede tocar el stock tampoco ve las diferencias de una sesión ciega.
 */
@Controller('conteos')
@Permiso('almacen.conteos')
export class ConteosController {
  constructor(private readonly inv: InventarioService) {}

  private puedeAplicar(sesion: Sesion) {
    const p = sesion.permisos ?? [];
    return p.includes('*') || p.includes('conteos_aplicar');
  }

  @Get()
  list(@Auth() sesion: Sesion, @Query('sucursalId') sucursalId?: string) {
    /* El jefe puede mirar cualquier sucursal; el resto, la suya. */
    const pedida = sucursalId ? parseInt(sucursalId, 10) : undefined;
    return this.inv.listarConteos(soloSuSucursal(sesion) ?? pedida ?? null);
  }

  /** Lo que ya se está contando (en curso o cerrado sin aplicar): la pantalla de alta lo deja afuera. */
  @Get('ocupados')
  ocupados(@Auth() sesion: Sesion, @Query('sucursalId') sucursalId?: string) {
    const pedida = sucursalId ? parseInt(sucursalId, 10) : undefined;
    return this.inv.conteosOcupados(soloSuSucursal(sesion) ?? sucursalDeOperacion(sesion, pedida)!);
  }

  @Get(':id')
  get(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.inv.getConteo(id, {
      puedeVerVirtual: this.puedeAplicar(sesion),
      soloSuc: soloSuSucursal(sesion),
    });
  }

  @Post()
  crear(@Body() dto: CrearConteoDto, @Auth() sesion: Sesion) {
    return this.inv.crearConteo({
      ...dto,
      sucursalId: sucursalDeOperacion(sesion, dto.sucursalId)!,
      /* Abrir un conteo NO ciego es decisión del que revisa, no del que
       * cuenta: sin la llave de aplicar, el pedido de `ciego: false` se
       * ignora y la sesión nace ciega igual. */
      ciego: this.puedeAplicar(sesion) ? (dto.ciego ?? true) : true,
      usuarioId: sesion.usuarioId,
    });
  }

  @Put(':id/items/:itemId')
  contar(
    @Param('id', ParseIntPipe) id: number,
    @Param('itemId', ParseIntPipe) itemId: number,
    @Body() dto: ContarItemDto,
    @Auth() sesion: Sesion,
  ) {
    return this.inv.contarItem(id, itemId, {
      contado: dto.contado ?? null,
      usuarioId: sesion.usuarioId,
    }, soloSuSucursal(sesion));
  }

  @Post(':id/cerrar')
  cerrar(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.inv.cerrarConteo(id, soloSuSucursal(sesion));
  }

  /* Reabrir es del que revisa (27/9/2026): con la sola sección, el que contaba
   * podía reabrir DESPUÉS de que el admin miró las diferencias, cambiar números
   * y volver a cerrar — y se aplicaba un reporte que nadie revisó. */
  @Post(':id/reabrir')
  @Permiso('conteos_aplicar')
  reabrir(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.inv.reabrirConteo(id, soloSuSucursal(sesion));
  }

  /** La marca "volvé a la góndola" la pone el que revisa el reporte. */
  @Post(':id/items/:itemId/recontar')
  @Permiso('conteos_aplicar')
  recontar(
    @Param('id', ParseIntPipe) id: number,
    @Param('itemId', ParseIntPipe) itemId: number,
    @Body() dto: RecontarDto,
    @Auth() sesion: Sesion,
  ) {
    return this.inv.marcarRecontar(id, itemId, dto.recontar, soloSuSucursal(sesion));
  }

  @Post(':id/aplicar')
  @Permiso('conteos_aplicar')
  aplicar(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.inv.aplicarConteo(id, sesion.usuarioId, soloSuSucursal(sesion));
  }

  /* Sin @Permiso extra a propósito: la cajera descarta SU sesión mal abierta
   * mientras esté virgen; el servicio exige la llave de aplicar en cuanto hay
   * renglones contados adentro — tirar trabajo lo decide el que revisa. */
  @Delete(':id')
  descartar(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) {
    return this.inv.descartarConteo(id, {
      puedeAplicar: this.puedeAplicar(sesion),
      soloSuc: soloSuSucursal(sesion),
    });
  }
}

class StockMinimoDto {
  /** Unidades (o kg en el granel). 0 = automático, por la venta. */
  @IsNumber() @Min(0) @Max(1_000_000) stockMin!: number;
}

/**
 * ALMACÉN › BAJOS EN STOCK (12/10/2026). La venta de 30 días y lo controlado
 * de la sucursal (por defecto la Distribuidora, que es la que compra; «todas»
 * solo el jefe; el resto, la suya), y el mínimo a mano de un producto.
 * `coffit`: el de Almacén › Coffit (22/10/2026), con la llave de esa sección.
 */
@Controller('bajos-stock')
@Permiso('almacen.bajos')
export class BajosStockController {
  constructor(@Inject(DRIZZLE) private readonly db: Database, private readonly cfg: ConfiguracionService) {}

  @Get()
  async datos(@Auth() sesion: Sesion, @Query('sucursalId') sucursalId?: string) {
    const propia = soloSuSucursal(sesion);
    let suc: number | null;
    if (propia != null) suc = propia;
    else if (sucursalId === 'todas') suc = null;
    else if (Number(sucursalId) > 0) suc = Number(sucursalId);
    else {
      const [d] = await this.db.select({ id: sucursalesT.id }).from(sucursalesT)
        .where(sql`${sucursalesT.tipo} = 'distribuidora' AND ${sucursalesT.activa}`).orderBy(sucursalesT.id).limit(1);
      suc = d?.id ?? null;
    }
    return datosBajosStock(this.db, await this.cfg.get('ventas'), suc);
  }

  /** Lo de uso exclusivo de Coffit, en todas las sucursales, con lo que se le mandó como consumo. */
  @Get('coffit')
  @Permiso('almacen.cafeteria')
  async coffit() {
    return datosBajosStock(this.db, await this.cfg.get('ventas'), null, true);
  }

  /** El mínimo a mano manda sobre el automático; 0 lo vuelve automático. Quien maneja stock o la ficha del producto. */
  @Patch('minimo/:productoId')
  async minimo(@Param('productoId', ParseIntPipe) productoId: number, @Body() dto: StockMinimoDto, @Auth() sesion: Sesion) {
    if (!tienePermiso(sesion?.permisos ?? [], ['inventario', 'compras.productos'])) {
      throw new ForbiddenException('Tu rol no puede cambiar el stock mínimo.');
    }
    const valor = Math.round(dto.stockMin * 1000) / 1000;
    const [p] = await this.db.update(productosT).set({ stockMin: valor }).where(eq(productosT.id, productoId))
      .returning({ id: productosT.id, stockMin: productosT.stockMin });
    if (!p) throw new BadRequestException('Ese producto no existe.');
    return p;
  }
}

class UltimoPedidoDto {
  @IsString() @MaxLength(8000) texto!: string;
}
/** Los recordatorios del proveedor (0181): vacío la borra. */
class NotaPedidoDto {
  @IsString() @MaxLength(2000) texto!: string;
}

/**
 * EL ÚLTIMO PEDIDO DE LA ORDEN DE PEDIDO (0165, 13/10/2026): el mensaje que se
 * copió o mandó, uno por proveedor (el nuevo pisa al anterior). Lo usa quien
 * puede abrir la orden: desde Existencias o desde Bajos en stock.
 */
@Controller('orden-pedido')
@Permiso('almacen.existencias', 'almacen.bajos')
export class OrdenPedidoController {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  /**
   * Al elegir el proveedor, en una sola vuelta: su pedido anterior como texto
   * (0165), el último anotado en Proveedores › Pedidos con sus renglones (0235)
   * y sus recordatorios (0181).
   */
  @Get('ultimo/:proveedorId')
  async ultimo(@Param('proveedorId', ParseIntPipe) proveedorId: number) {
    const [[p], [enviado], nota] = await Promise.all([
      this.db.select({
        texto: ultimoPedidoProveedor.texto, fecha: ultimoPedidoProveedor.fecha, usuario: usuariosT.nombre,
      }).from(ultimoPedidoProveedor)
        .leftJoin(usuariosT, eq(usuariosT.id, ultimoPedidoProveedor.usuarioId))
        .where(eq(ultimoPedidoProveedor.proveedorId, proveedorId)).limit(1),
      this.db.select({
        fecha: pedidosProveedorEnviados.fecha, usuario: usuariosT.nombre, renglones: pedidosProveedorEnviados.renglones,
      }).from(pedidosProveedorEnviados)
        .leftJoin(usuariosT, eq(usuariosT.id, pedidosProveedorEnviados.usuarioId))
        .where(eq(pedidosProveedorEnviados.proveedorId, proveedorId))
        .orderBy(desc(pedidosProveedorEnviados.id)).limit(1),
      this.nota(proveedorId),
    ]);
    return { pedido: p ?? null, enviado: enviado ?? null, nota };
  }

  /**
   * LO QUE LLEGÓ LA ÚLTIMA VEZ, PRODUCTO POR PRODUCTO (9/12/2026, pedido de
   * Lucas: «muchos proveedores se piden online, no por orden de pedido, pero
   * necesito ver igual qué cantidad llegó lo último»). Sale de lo que ENTRÓ, no
   * de lo pedido: por cada producto, el último día en que entró stock de este
   * proveedor (factura, remito o liquidación confirmados que ingresan
   * mercadería), sumando los comprobantes de ese día —una entrega partida en
   * factura A y liquidación cuenta entera—. Un renglón por producto y
   * presentación, con el bulto con que se cargó y lo bonificado aparte, como
   * «La última vez que entró mercadería» de Pedidos. Sin costos.
   */
  @Get('ultimo-ingreso/:proveedorId')
  async ultimoIngreso(@Param('proveedorId', ParseIntPipe) proveedorId: number) {
    const r = await this.db.execute(sql`
      with ing as (
        select ci.producto_id, (c.fecha at time zone 'America/Argentina/Buenos_Aires')::date as dia,
          ci.cantidad, ci.costo_unitario, ci.por_bulto, ci.por_display, ci.presentacion_id
        from comprobante_items ci join comprobantes c on c.id = ci.comprobante_id
        where c.proveedor_id = ${proveedorId} and c.estado = 'confirmado' and c.recepcion
          and c.tipo in ('factura', 'remito', 'liquidacion') and ci.producto_id is not null
      ), ult as (select producto_id, max(dia) as dia from ing group by producto_id)
      select i.producto_id as "productoId", i.dia::text as fecha, p.tipo = 'granel' as granel, pr.tam_kg::float as "tamKg",
        sum(i.cantidad)::float as cantidad,
        coalesce(sum(i.cantidad) filter (where i.costo_unitario <= 0), 0)::float as "sinCargo",
        max(i.por_bulto) filter (where i.costo_unitario > 0) as "porBulto",
        max(i.por_display) filter (where i.costo_unitario > 0) as "porDisplay"
      from ing i join ult u on u.producto_id = i.producto_id and u.dia = i.dia
      join productos p on p.id = i.producto_id
      left join presentaciones pr on pr.id = i.presentacion_id
      group by i.producto_id, i.dia, p.tipo, pr.id
      order by i.producto_id, pr.tam_kg nulls first`);
    return { productos: (r as any).rows ?? r };
  }

  /** Los recordatorios del proveedor, o null si no tiene. */
  private async nota(proveedorId: number) {
    const [n] = await this.db.select({
      texto: proveedoresT.notaPedido, fecha: proveedoresT.notaPedidoEn, usuario: usuariosT.nombre,
    }).from(proveedoresT)
      .leftJoin(usuariosT, eq(usuariosT.id, proveedoresT.notaPedidoPor))
      .where(eq(proveedoresT.id, proveedorId)).limit(1);
    return n?.texto ? n : null;
  }

  @Put('nota/:proveedorId')
  async guardarNota(@Param('proveedorId', ParseIntPipe) proveedorId: number, @Body() dto: NotaPedidoDto, @Auth() sesion: Sesion) {
    const [r] = await this.db.update(proveedoresT)
      .set({ notaPedido: dto.texto.trim(), notaPedidoEn: new Date(), notaPedidoPor: sesion?.usuarioId ?? null })
      .where(eq(proveedoresT.id, proveedorId)).returning({ id: proveedoresT.id });
    if (!r) throw new BadRequestException('Ese proveedor no existe.');
    return { nota: await this.nota(proveedorId) };
  }

  @Put('ultimo/:proveedorId')
  async guardar(@Param('proveedorId', ParseIntPipe) proveedorId: number, @Body() dto: UltimoPedidoDto, @Auth() sesion: Sesion) {
    const texto = dto.texto.trim();
    if (!texto) throw new BadRequestException('El pedido está vacío.');
    /* Una sola consulta: inserta (o pisa) solo si el proveedor existe; sin fila devuelta, no existe. */
    const r: any = await this.db.execute(sql`
      INSERT INTO ultimo_pedido_proveedor (proveedor_id, texto, fecha, usuario_id)
      SELECT id, ${texto}, now(), ${sesion?.usuarioId ?? null} FROM proveedores WHERE id = ${proveedorId}
      ON CONFLICT (proveedor_id) DO UPDATE SET texto = EXCLUDED.texto, fecha = EXCLUDED.fecha, usuario_id = EXCLUDED.usuario_id
      RETURNING proveedor_id`);
    if (!(r.rows ?? r).length) throw new BadRequestException('Ese proveedor no existe.');
    return { ok: true };
  }
}

/**
 * ALMACÉN › PRODUCTOS SIN MOVIMIENTO (7/10/2026). Solo lectura (ver
 * `sin-movimiento.ts`). El que no es jefe ve solo su local; la plata parada
 * va solo a quien puede ver costos.
 */
@Controller('sin-movimiento')
@Permiso('almacen.sin-movimiento')
export class SinMovimientoController {
  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  @Get()
  listar(@Auth() sesion: Sesion, @Query('sucursalId') sucursalId?: string, @Query('dias') dias?: string, @Query('pases') pases?: string) {
    const pedida = Number(sucursalId);
    return productosSinMovimiento(this.db, {
      sucursalId: soloSuSucursal(sesion) ?? (Number.isInteger(pedida) && pedida > 0 ? pedida : null),
      dias: Number(dias) || 7,
      pases: pases === '1' || pases === 'true',
      verCosto: !ocultaCostoUnitario(sesion?.permisos ?? []),
    });
  }
}
