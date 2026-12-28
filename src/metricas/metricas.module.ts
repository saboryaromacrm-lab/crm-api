/**
 * MÉTRICAS Y RENTABILIDADES (0122, 29/9/2026)
 * ============================================================================
 * Pedido del dueño: «van a ser muchos cálculos y datos; mi miedo es que se me
 * enlentezca el sistema de ventas». Este módulo está hecho para que eso no
 * pueda pasar, con cuatro reglas:
 *
 *   1. LA VENTA NO ESPERA. Nada de esto corre dentro de una venta. Las métricas
 *      leen lo ya vendido y escriben solo en sus tablas (`metricas_*`).
 *   2. LAS PANTALLAS LEEN RESÚMENES. Totales por día ya calculados: una
 *      consulta tarda lo mismo con un mes que con diez años de historia.
 *   3. CONEXIONES PROPIAS Y POCAS. Este módulo tiene su propio pool de 2
 *      conexiones a la base: aunque un reporte se estire, jamás le quita una
 *      conexión a una caja. Cada consulta corre en SOLO LECTURA y con tope de
 *      tiempo; si se pasa, se corta sola.
 *   4. SE PUEDE MUDAR. Todo vive acá. Si algún día las mediciones lo pidieran,
 *      se levanta un segundo contenedor con la MISMA imagen, se enruta
 *      /api/metricas hacia él en Traefik y en el principal se apaga el reloj
 *      (`METRICAS_RELOJ=0`). Sin reescribir nada.
 *
 * «CASI EN VIVO»: cada 10 minutos se rearman hoy y ayer (milisegundos), a la
 * madrugada los últimos 40 días (lo que se anuló o corrigió después) y la
 * primera vez, toda la historia. El botón «Sincronizar» hace lo mismo a pedido.
 *
 * La llave `gerencia.metricas`: hasta el 9/11/2026 solo el superadmin; desde
 * entonces está en el catálogo y se tilda en el rol.
 */
import {
  BadRequestException, Body, Controller, Delete, Get, Injectable, Logger, Module, OnModuleDestroy, OnModuleInit, Param, ParseIntPipe, Post, Query,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IsIn, IsOptional } from 'class-validator';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';
import { Permiso } from '../auth/auth.decoradores';
import { hoyAr, sumarDias } from '../cafeteria/cuenta';
import type { Database } from '../db/drizzle';
import { schema } from '../db/schema';
import { resolverDatabaseUrl } from '../db/url';
import {
  LENTES, PASOS, TIPOS, periodoAnterior, reporteComparar, reporteGranel, reporteMargenes, reporteVentas,
  type Filtro, type Lente, type Paso, type TipoVenta,
} from './consultas';
import { reporteIva } from './iva';
import { CUENTAS, FIRMA_TIPOS, MODOS, porMeses, rangoDe, rearmarRango, type ModoSync } from './sincronizar';
import { reporteProductos } from './productos';
import { proveedoresDeCosto, reporteStock, valorizarStock } from './stock';
import { detalleDeFoto, fotosDeFinDeMes, stockPromedio, tomarFoto } from './fotos';
import { montosPorProveedor, stockDeUnProveedor } from './montos';
import { reporteVariaciones } from './variaciones';
import { reporteLocales } from './locales';
import { reporteOfertas } from './ofertas';
import { reporteQuiebres } from './quiebres';
import { reporteLista } from './lista';
import { GuardarAnteriorDto, guardarAnterior, localesConAnterior, quitarAnterior, reporteAnterior } from './anterior';

/** La llave de Gerencia › Métricas (en el catálogo desde el 9/11/2026). */
export const PERMISO_METRICAS = 'gerencia.metricas';
/** La llave de Gerencia › Stock valorizado (0230: la recibe quien tenía Métricas). */
export const PERMISO_STOCK_VALORIZADO = 'gerencia.stock';

const CADA_MS = 10 * 60_000;
/** La madrugada (hora argentina) en que se rearman los últimos 40 días. */
const HORA_NOCHE = 4;
/** Tope de una lectura de pantalla y de un rango de sincronización. */
const TOPE_LECTURA_MS = 15_000;
const TOPE_SYNC_MS = 120_000;
/** El período más largo que se deja pedir: 3 años (con resúmenes sigue siendo instantáneo). */
const MAX_DIAS = 1100;
/** Quiebres de stock lee los movimientos (no un resumen): hasta un año por consulta. */
const MAX_DIAS_QUIEBRES = 366;

/** La sucursal de un filtro: un id válido o null (= todas). */
const sucursalPedida = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

const diaValido = (v?: string) => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

class SincronizarDto {
  @IsOptional() @IsIn(MODOS as unknown as string[]) modo?: ModoSync;
}

@Injectable()
export class MetricasService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Metricas');
  /** El pool propio (ver regla 3). */
  private readonly pool: Pool;
  private reloj: ReturnType<typeof setInterval> | null = null;
  private corriendo: ModoSync | null = null;

  /** Drizzle sobre el pool PROPIO: ni las lecturas de stock tocan las conexiones de las cajas. */
  private readonly db: Database;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: resolverDatabaseUrl(config.get<string>('DATABASE_URL')),
      max: 2,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      // Tope por defecto de CUALQUIER consulta de este módulo; la sincronización lo amplía en su transacción.
      statement_timeout: TOPE_LECTURA_MS,
      application_name: 'erp-metricas',
      keepAlive: true,
    });
    // Sin esto, una conexión ociosa que se corta voltea el proceso entero (ver db.module.ts).
    this.pool.on('error', (e) => this.log.warn(`conexión ociosa caída: ${e.message}`));
    this.db = drizzle(this.pool, { schema, casing: 'snake_case' }) as unknown as Database;
  }

  /* ------------------------------ lectura ------------------------------ */
  /** Corre `fn` en una transacción de SOLO LECTURA, con tope de tiempo. También la usa Resultados (0152): mismo pool, mismas reglas. */
  async leer<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN READ ONLY');
      await c.query(`SET LOCAL statement_timeout = ${TOPE_LECTURA_MS}`);
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      if (/statement timeout|canceling statement/i.test(String((e as Error).message))) {
        throw new BadRequestException('La consulta tardó demasiado y se cortó para no frenar el sistema. Probá con un período más corto.');
      }
      throw e;
    } finally {
      c.release();
    }
  }

  /** Desde, hasta y sucursal, validados. Por defecto: del 1° del mes a hoy. */
  private filtro(q: { desde?: string; hasta?: string; sucursalId?: string }): Filtro {
    const hoy = hoyAr();
    const desde = diaValido(q.desde) ? q.desde! : `${hoy.slice(0, 8)}01`;
    const hasta = diaValido(q.hasta) ? q.hasta! : hoy;
    if (hasta < desde) throw new BadRequestException('«Hasta» es anterior a «desde».');
    const dias = Math.round((Date.parse(`${hasta}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / 86_400_000) + 1;
    if (dias > MAX_DIAS) throw new BadRequestException('El período puede ser de hasta 3 años.');
    const suc = Number(q.sucursalId);
    return { desde, hasta, sucursalId: Number.isInteger(suc) && suc > 0 ? suc : null };
  }

  private paso(v?: string): Paso { return (v && v in PASOS ? v : 'dia') as Paso; }

  ventas(q: any) { const f = this.filtro(q); return this.leer((c) => reporteVentas(c, f, this.paso(q.paso))); }

  /** Sucursales (6/11/2026): venta, tickets y promedio por local, por turno y por hora. */
  locales(q: any) { const f = this.filtro(q); return this.leer((c) => reporteLocales(c, f)); }

  /** Ofertas y descuentos (0189): del precio de lista a la venta neta, y si cada oferta es rentable. */
  ofertas(q: any) { const f = this.filtro(q); return this.leer((c) => reporteOfertas(c, f)); }

  /** Quiebres de stock (4/11/2026): cuántas veces y cuántos días sin stock, y lo que se dejó de vender. */
  quiebres(q: any) {
    const f = this.filtro(q);
    const dias = (Date.parse(`${f.hasta}T00:00:00Z`) - Date.parse(`${f.desde}T00:00:00Z`)) / 86_400_000 + 1;
    if (dias > MAX_DIAS_QUIEBRES) throw new BadRequestException('Los quiebres de stock se miran de a un año como mucho: elegí un período más corto.');
    return this.leer((c) => reporteQuiebres(c, f));
  }

  /** Resultados IVA (3/10/2026): facturado contra sin factura y la posición de IVA mes a mes. */
  iva(q: any) {
    const f = this.filtro(q);
    return this.leer(async (c) => {
      const r = await c.query(`select valor from configuracion where clave = 'empresa'`);
      const v: any = r.rows[0]?.valor ?? {};
      return reporteIva(c, f, { importe: Number(v.ivaSaldoInicial) || 0, mes: String(v.ivaSaldoMes ?? '') });
    });
  }

  margenes(q: any) {
    const f = this.filtro(q);
    const lente = (LENTES as readonly string[]).includes(q.lente) ? (q.lente as Lente) : 'producto';
    // Solo granel o solo enteros (0123); cualquier otro valor = todo.
    const tipo = (TIPOS as readonly string[]).includes(q.tipo) ? (q.tipo as TipoVenta) : null;
    return this.leer((c) => reporteMargenes(c, { ...f, tipo }, this.paso(q.paso), lente));
  }

  granel(q: any) { const f = this.filtro(q); return this.leer((c) => reporteGranel(c, f, this.paso(q.paso))); }

  /**
   * Productos, categorías y subcategorías (2/10/2026). `categoriaId` y
   * `subcategoriaId` dicen dónde se está parado en el árbol (`0` = sin
   * clasificar), `productoId` abre el detalle de uno y `plano=1` lista todos
   * los productos del nivel. `tipo`: solo granel o solo enteros.
   * `porMarca=1` recorre por marca (7/10/2026) y `marcaId` abre una.
   */
  productos(q: any) {
    const f = this.filtro(q);
    const tipo = (TIPOS as readonly string[]).includes(q.tipo) ? (q.tipo as TipoVenta) : null;
    const id = (v: unknown) => { if (v === undefined || v === null || v === '') return null; const n = Number(v); return Number.isInteger(n) && n >= 0 ? n : null; };
    const productoId = id(q.productoId);
    return this.leer((c) => reporteProductos(c, { ...f, tipo }, this.paso(q.paso), {
      categoriaId: id(q.categoriaId), subcategoriaId: id(q.subcategoriaId), productoId: productoId || null, plano: q.plano === '1' || q.plano === 'true',
      porMarca: q.porMarca === '1' || q.porMarca === 'true', marcaId: id(q.marcaId),
    }));
  }

  /**
   * A = desde/hasta (el período de arriba); B = bDesde/bHasta. Sin B, el período
   * anterior del mismo largo. La sucursal vale para los dos.
   */
  private dosPeriodos(q: any): [Filtro, Filtro] {
    const a = this.filtro(q);
    const b = diaValido(q.bDesde) && diaValido(q.bHasta)
      ? this.filtro({ desde: q.bDesde, hasta: q.bHasta, sucursalId: q.sucursalId })
      : periodoAnterior(a);
    return [a, b];
  }

  comparar(q: any) {
    const [a, b] = this.dosPeriodos(q);
    return this.leer((c) => reporteComparar(c, a, b, this.paso(q.paso)));
  }

  /** Ventas › ESPECIAL X3 › Ventas (18/12/2026): lo vendido con una lista, en vivo. */
  ventasDeLista(q: any) {
    const f = this.filtro(q);
    const listaId = Number(q.listaId);
    if (!Number.isInteger(listaId) || listaId <= 0) throw new BadRequestException('Falta la lista.');
    return this.leer((c) => reporteLista(c, f, listaId));
  }

  /** Ventas › Variaciones (14/10/2026): todas las sucursales; la pantalla filtra y agrupa. */
  variaciones(q: any) {
    const [a, b] = this.dosPeriodos({ ...q, sucursalId: undefined });
    return this.leer((c) => reporteVariaciones(c, a, b));
  }

  /**
   * Sistema anterior (0213): los meses del sistema viejo contra los del ERP, por
   * local. Sin local, solo qué locales tienen algo subido.
   */
  anterior(q: any) {
    const suc = Number(q.sucursalId);
    return this.leer(async (c) => (Number.isInteger(suc) && suc > 0 ? reporteAnterior(c, suc) : { locales: await localesConAnterior(c) }));
  }

  /** Lo único que escribe este módulo fuera de sus resúmenes: es carga del dueño, no un dato derivado. */
  private async escribir<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try { return await fn(c); } finally { c.release(); }
  }

  guardarAnterior(dto: GuardarAnteriorDto) { return this.escribir((c) => guardarAnterior(c, dto)); }

  quitarAnterior(sucursalId: number, mes: string) { return this.escribir((c) => quitarAnterior(c, sucursalId, mes)); }

  /** Gerencia › Stock valorizado (17/11/2026; antes, la pestaña Stock de Métricas). */
  stock(q: any) {
    return reporteStock(this.db, this.pool, { sucursalId: sucursalPedida(q.sucursalId), ventana: Number(q.ventana) || 60 });
  }

  /** Las fotos de fin de mes del stock valorizado (0231). */
  fotosStock(q: any) { return this.leer((c) => fotosDeFinDeMes(c, sucursalPedida(q.sucursalId))); }

  /** El detalle de una foto: el inventario de cierre para el contador. */
  fotoStock(dia: string) { return this.leer((c) => detalleDeFoto(c, dia)); }

  /** Stock promedio, rotación y cobertura de cada proveedor en los últimos días (ver fotos.ts). */
  async promedioStock(q: any) {
    const provDe = await proveedoresDeCosto(this.db);
    const r = await this.leer((c) => stockPromedio(c, provDe, q.dias));
    const { rows } = await this.pool.query('SELECT id, nombre FROM proveedores WHERE id = ANY($1::int[])',
      [r.proveedores.map((x) => x.proveedorId).filter((id): id is number => id != null)]);
    const nombre = new Map(rows.map((x) => [x.id, x.nombre]));
    return { ...r, proveedores: r.proveedores.map((x) => ({ ...x, nombre: x.proveedorId != null ? (nombre.get(x.proveedorId) ?? '') : 'Sin proveedor' })) };
  }

  /**
   * LA FOTO DEL DÍA QUE CERRÓ (0231): la saca el reloj una vez, en la primera
   * vuelta después de las 4 de la mañana. Si el servidor estuvo caído, la saca
   * cuando vuelve (la hora queda guardada); los días perdidos no se inventan.
   */
  private async fotoDeAnoche() {
    const dia = sumarDias(hoyAr(), -1);
    const { rowCount } = await this.pool.query('SELECT 1 FROM stock_fotos WHERE dia = $1', [dia]);
    if (!rowCount && await tomarFoto(this.db, this.pool, dia)) this.log.log(`Foto del stock valorizado del ${dia} guardada`);
  }

  /**
   * PROVEEDORES › MONTOS (14/10/2026): sobre el pool de Métricas y con su misma
   * valuación. Sin sucursal pedida, la Distribuidora; «todas» = todas.
   */
  async montos(q: any) {
    const sucs = await this.db.select({ id: schema.sucursales.id, nombre: schema.sucursales.nombre, tipo: schema.sucursales.tipo })
      .from(schema.sucursales).where(eq(schema.sucursales.activa, true)).orderBy(schema.sucursales.id);
    const pedida = Number(q.sucursalId);
    const sucursalId = q.sucursalId === 'todas' ? null
      : sucs.some((s) => s.id === pedida) ? pedida
        : (sucs.find((s) => s.tipo === 'distribuidora')?.id ?? null);
    const datos = await montosPorProveedor(this.db, this.pool, { sucursalId, ventana: Number(q.ventana) || 30 });
    return { ...datos, sucursales: sucs };
  }

  /** La mercadería de un proveedor en stock, para su estado de cuenta (11/12/2026). */
  stockDeProveedor(proveedorId: number) {
    return stockDeUnProveedor(this.db, this.pool, proveedorId);
  }

  /** El stock valorizado (la misma cuenta de Montos y Stock), para el Asesor (0193): sobre el pool propio. */
  stockValorizado(sucursalId: number | null, ventana: number) {
    return valorizarStock(this.db, this.pool, { sucursalId, ventana });
  }

  async sucursales() {
    // Para el filtro: solo las activas (0143). Los totales siguen incluyendo lo que vendió un local cerrado.
    const r = await this.pool.query('SELECT id, nombre FROM sucursales WHERE activa ORDER BY id');
    return r.rows;
  }

  /* --------------------------- sincronización --------------------------- */
  async estado() {
    const [e] = (await this.pool.query('SELECT * FROM metricas_estado WHERE id = 1')).rows;
    const firma = (await this.pool.query(FIRMA_TIPOS)).rows[0]?.f ?? '';
    return {
      corriendo: this.corriendo,
      ultimaSync: e?.ultima_sync ?? null,
      ultimaOk: e?.ultima_ok ?? null,
      ultimaNoche: e?.ultima_noche ?? null,
      modo: e?.modo ?? '',
      duracionMs: e?.duracion_ms ?? 0,
      primerDato: e?.primer_dato ?? null,
      filas: e?.filas ?? {},
      error: e?.error ?? '',
      /** Nunca se armó: hay que correr «todo» una vez (el reloj lo hace solo). */
      vacio: !e?.ultima_ok,
      /** Alguien cambió el tipo (granel/entero) de un producto: el reloj rearma toda la historia en su próxima vuelta. */
      tiposCambiaron: !!e?.ultima_ok && (e?.firma_tipos ?? '') !== firma,
    };
  }

  /**
   * Rearma el rango del modo. Nunca lanza para el reloj: el resultado queda en
   * `metricas_estado`. Un candado de Postgres evita que dos sincronizaciones
   * (dos contenedores, o el reloj y el botón) pisen el mismo rango a la vez.
   */
  async sincronizar(modo: ModoSync): Promise<{ ok: boolean; modo: ModoSync; filas?: number; ms?: number; motivo?: string }> {
    if (this.corriendo) return { ok: false, modo, motivo: `Ya hay una sincronización en marcha (${this.corriendo}).` };
    this.corriendo = modo;
    const inicio = Date.now();
    /* UNA sola conexión para todo (candado, rearmado y estado): la otra del pool
     * queda siempre libre para que la pantalla lea mientras se sincroniza. */
    let lock: PoolClient | null = null;
    try {
      lock = await this.pool.connect();
      const { rows } = await lock.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', ['metricas:sync']);
      if (!rows[0]?.ok) return { ok: false, modo, motivo: 'Otro proceso está sincronizando: probá en un minuto.' };
      try {
        const hoy = hoyAr();
        // La firma se toma ANTES de rearmar: si alguien cambia un tipo mientras tanto, la próxima vuelta lo nota.
        const firma = modo === 'todo' ? (await lock.query(FIRMA_TIPOS)).rows[0]?.f ?? '' : null;
        const rango = await rangoDe(lock, modo, hoy);
        let filas = 0;
        if (rango) {
          const tramos = modo === 'todo' ? porMeses(rango.desde, rango.hasta) : [[rango.desde, rango.hasta] as [string, string]];
          for (const [d, h] of tramos) filas += await rearmarRango(lock, d, h, TOPE_SYNC_MS);
        }
        const cuentas = (await lock.query(CUENTAS)).rows[0];
        const primer = (await lock.query('SELECT min(dia)::text AS d FROM metricas_venta_dia')).rows[0]?.d ?? null;
        const ms = Date.now() - inicio;
        await lock.query(
          `INSERT INTO metricas_estado (id, ultima_sync, ultima_ok, ultima_noche, modo, duracion_ms, desde_dia, hasta_dia, primer_dato, filas, error, firma_tipos)
           VALUES (1, now(), now(), CASE WHEN $1 IN ('noche', 'todo') THEN now() END, $1, $2, $3, $4, $5, $6, '', coalesce($7, ''))
           ON CONFLICT (id) DO UPDATE SET ultima_sync = now(), ultima_ok = now(),
             ultima_noche = CASE WHEN $1 IN ('noche', 'todo') THEN now() ELSE metricas_estado.ultima_noche END,
             modo = $1, duracion_ms = $2, desde_dia = $3, hasta_dia = $4, primer_dato = $5, filas = $6, error = '',
             firma_tipos = coalesce($7, metricas_estado.firma_tipos)`,
          [modo, ms, rango?.desde ?? null, rango?.hasta ?? null, primer, cuentas, firma]);
        if (modo !== 'reciente' || ms > 5_000) this.log.log(`Sincronización ${modo}: ${filas} filas en ${ms} ms`);
        return { ok: true, modo, filas, ms };
      } finally {
        await lock.query('SELECT pg_advisory_unlock(hashtext($1))', ['metricas:sync']).catch(() => undefined);
      }
    } catch (e) {
      const msg = String((e as Error).message ?? e).slice(0, 400);
      this.log.error(`Sincronización ${modo} falló: ${msg}`);
      await (lock ?? this.pool).query(
        `INSERT INTO metricas_estado (id, ultima_sync, modo, error) VALUES (1, now(), $1, $2)
         ON CONFLICT (id) DO UPDATE SET ultima_sync = now(), modo = $1, error = $2`, [modo, msg]).catch(() => undefined);
      return { ok: false, modo, motivo: msg };
    } finally {
      lock?.release();
      this.corriendo = null;
    }
  }

  /* ------------------------------- el reloj ------------------------------- */
  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.METRICAS_RELOJ === '0') return;
    // Arranca un minuto después del inicio: el servidor recién levantado atiende primero a las cajas.
    const primero = setTimeout(() => { void this.tick(); }, 60_000);
    primero.unref();
    this.reloj = setInterval(() => { void this.tick(); }, CADA_MS);
    this.reloj.unref();
  }

  async onModuleDestroy() {
    if (this.reloj) clearInterval(this.reloj);
    await this.pool.end().catch(() => undefined);
  }

  /**
   * Qué toca ahora: la primera vez (o si cambió el tipo de un producto) todo,
   * una vez por madrugada los 40 días, y si no, hoy y ayer.
   */
  async tick() {
    try {
      if (this.corriendo) return;
      const e = await this.estado();
      const ahora = new Date();
      const horaAr = Number(ahora.toLocaleString('en-US', { timeZone: 'America/Argentina/Buenos_Aires', hour: 'numeric', hour12: false }));
      const noche = e.ultimaNoche ? new Date(e.ultimaNoche) : null;
      const horasDesdeNoche = noche ? (ahora.getTime() - noche.getTime()) / 3_600_000 : Infinity;
      if (e.vacio || e.tiposCambiaron) await this.sincronizar('todo');
      else if (horaAr >= HORA_NOCHE && horasDesdeNoche > 20) await this.sincronizar('noche');
      else await this.sincronizar('reciente');
      if (horaAr >= HORA_NOCHE) await this.fotoDeAnoche();
    } catch (err) {
      this.log.warn(`reloj: ${(err as Error).message}`);
    }
  }
}

@Controller('metricas')
@Permiso(PERMISO_METRICAS)
export class MetricasController {
  constructor(private readonly svc: MetricasService) {}

  @Get('estado') estado() { return this.svc.estado(); }
  @Get('sucursales') sucursales() { return this.svc.sucursales(); }
  @Get('ventas') ventas(@Query() q: any) { return this.svc.ventas(q); }
  @Get('locales') locales(@Query() q: any) { return this.svc.locales(q); }
  @Get('margenes') margenes(@Query() q: any) { return this.svc.margenes(q); }
  @Get('granel') granel(@Query() q: any) { return this.svc.granel(q); }
  @Get('productos') productos(@Query() q: any) { return this.svc.productos(q); }
  @Get('comparar') comparar(@Query() q: any) { return this.svc.comparar(q); }
  @Get('iva') iva(@Query() q: any) { return this.svc.iva(q); }
  @Get('ofertas') ofertas(@Query() q: any) { return this.svc.ofertas(q); }
  @Get('anterior') anterior(@Query() q: any) { return this.svc.anterior(q); }
  @Post('anterior') guardarAnterior(@Body() dto: GuardarAnteriorDto) { return this.svc.guardarAnterior(dto); }
  @Delete('anterior/:sucursalId/:mes') quitarAnterior(@Param('sucursalId', ParseIntPipe) sucursalId: number, @Param('mes') mes: string) {
    return this.svc.quitarAnterior(sucursalId, mes);
  }

  /** El botón «Sincronizar»: por defecto, hoy y ayer (un instante). */
  @Post('sincronizar')
  async sincronizar(@Body() dto: SincronizarDto) {
    const r = await this.svc.sincronizar(dto.modo ?? 'reciente');
    if (!r.ok) throw new BadRequestException(r.motivo ?? 'No se pudo sincronizar.');
    return { ...r, estado: await this.svc.estado() };
  }
}

/** Proveedores › Montos: vive acá por el pool y la valuación, con la llave de su sección. */
@Controller('proveedores-montos')
@Permiso('proveedores.montos')
export class MontosProveedoresController {
  constructor(private readonly svc: MetricasService) {}

  @Get() montos(@Query() q: any) { return this.svc.montos(q); }

  /** Su mercadería en stock, para el estado de cuenta del proveedor: lo ve quien ve Montos o los estados de cuenta. */
  @Get(':proveedorId') @Permiso('proveedores.montos', 'proveedores.edoc')
  deUnProveedor(@Param('proveedorId', ParseIntPipe) id: number) { return this.svc.stockDeProveedor(id); }
}

/** Gerencia › Stock valorizado (17/11/2026): sobre el pool propio de Métricas, con la llave de su sección. */
@Controller('stock-valorizado')
@Permiso(PERMISO_STOCK_VALORIZADO)
export class StockValorizadoController {
  constructor(private readonly svc: MetricasService) {}

  @Get() stock(@Query() q: any) { return this.svc.stock(q); }

  @Get('fotos') fotos(@Query() q: any) { return this.svc.fotosStock(q); }

  /** `?dias=30`: stock promedio, rotación y cobertura por proveedor (17/12/2026). */
  @Get('promedio') promedio(@Query() q: any) { return this.svc.promedioStock(q); }

  @Get('fotos/:dia') foto(@Param('dia') dia: string) { return this.svc.fotoStock(dia); }
}

/** Almacén › Quiebres de stock (4/11/2026): sobre el pool propio de Métricas, con la llave de su sección. */
@Controller('quiebres-stock')
@Permiso('almacen.quiebres')
export class QuiebresStockController {
  constructor(private readonly svc: MetricasService) {}

  @Get() quiebres(@Query() q: any) { return this.svc.quiebres(q); }
}

/** Ventas › Variaciones: lee los resúmenes de Métricas, con la llave de su sección (sin costos). */
@Controller('ventas-variaciones')
@Permiso('ventas.variaciones')
export class VariacionesController {
  constructor(private readonly svc: MetricasService) {}

  @Get() variaciones(@Query() q: any) { return this.svc.variaciones(q); }
}

/** Ventas › ESPECIAL X3 › Ventas (18/12/2026): con la misma llave que la sección X3. */
@Controller('ventas-de-lista')
@Permiso('compras.productos', 'ventas.especial_x3')
export class VentasDeListaController {
  constructor(private readonly svc: MetricasService) {}

  /** `?listaId=29&desde=&hasta=&sucursalId=` */
  @Get() ventas(@Query() q: any) { return this.svc.ventasDeLista(q); }
}

@Module({
  controllers: [MetricasController, MontosProveedoresController, StockValorizadoController, QuiebresStockController, VariacionesController, VentasDeListaController],
  providers: [MetricasService],
  exports: [MetricasService],
})
export class MetricasModule {}
