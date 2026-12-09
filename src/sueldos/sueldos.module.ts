/**
 * `/api/sueldos` — SUELDOS, traído de la app de sueldos (saboryaroma.com/sueldoscoff, pedido del dueño 9/12/2026).
 *
 *   · GET  /sueldos/yo                  si el usuario entra a Sueldos y cómo (para el menú del panel)
 *   · POST /sueldos/importar/ver, /sueldos/importar   traer todo de la app de sueldos (superadmin)
 *   · GET|POST /sueldos/locales         a qué sucursal de Resultados va el sueldo de cada local (superadmin)
 *   · GET|POST /sueldos/api.php?accion=…, api_registros.php, api_asistencia.php
 *                                       las MISMAS direcciones y respuestas que la app (src/sueldos/servidor). Las
 *                                       pantallas (crm-dashboard/public/sueldos) las llaman con la sesión del ERP.
 *
 * El cuerpo de los pedidos llega como texto (las pantallas lo mandan text/plain) y se lee tal cual, como
 * php://input; un recibo en PDF llega como archivo (multipart, campo `archivo`).
 */
import { All, BadRequestException, Body, Controller, ForbiddenException, Get, Inject, Injectable, Module, Param, PayloadTooLargeException, Post, Req, Res, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Pool } from 'pg';
import { Auth, CualquierUsuario, type Sesion } from '../auth/auth.decoradores';
import { DRIZZLE, Database } from '../db/drizzle';
import { AdelantosExternoModule, AdelantosExternoService } from '../adelantos-externo/adelantos.module';
import { Db } from './db';
import { esDuenoErp, usuarioSueldos } from './acceso';
import { diferencias, ImportacionNoCuadra, importarYControlar, listParaComparar, validarExportacion, verImportacion } from './importar';
import { AuditoriaModule, AuditoriaService } from '../auditoria/auditoria.module';
import { manejar } from './servidor';
import { localesYSucursales } from './costo';
import { NIVEL_EDITAR, NIVEL_VER, nivelDe, soloPlanilla, usuarioDueno } from './servidor/base';

const APIS: Record<string, string> = { 'api.php': 'api', 'api_registros.php': 'api_registros', 'api_asistencia.php': 'api_asistencia' };
/** Lo más que se lee de un pedido (un recibo en PDF entra de sobra). */
const PEDIDO_MAX = 25 * 1024 * 1024;
/** El archivo de la exportación (con todo el Registro de cambios). */
const IMPORTACION_MAX = 80 * 1024 * 1024;

/** El cuerpo crudo (text/plain), con tope: pasado el tope, null (se termina de leer igual, para poder contestar el 413). */
function leerCuerpo(req: any, max: number): Promise<string | null> {
  // Si igual vino como JSON, ya lo leyó el parser del servidor (y le agregó usuarioId: no es del pedido)
  if (req._body) { const { usuarioId: _u, ...resto } = req.body ?? {}; return Promise.resolve(JSON.stringify(resto)); }
  return new Promise((ok, mal) => {
    const partes: Buffer[] = []; let largo = 0;
    req.on('data', (c: Buffer) => { largo += c.length; if (largo <= max) partes.push(c); });
    req.on('end', () => ok(largo > max ? null : Buffer.concat(partes).toString('utf8')));
    req.on('error', mal);
  });
}

@Injectable()
export class SueldosService {
  readonly pool: Pool;
  readonly db: Db;
  constructor(@Inject(DRIZZLE) drizzle: Database, readonly adelantos: AdelantosExternoService, readonly audit: AuditoriaService) {
    this.pool = (drizzle as any).$client as Pool;
    this.db = new Db(this.pool);
  }
  yo(s: Sesion) {
    return usuarioSueldos(this.db, { usuarioId: s.usuarioId, nombre: s.nombre, permisos: s.permisos });
  }
}

@Controller('sueldos')
@CualquierUsuario()
export class SueldosController {
  constructor(private readonly svc: SueldosService) {}

  /** Para el panel: si entra a Sueldos, a qué página, y lo que la planilla muestra según quién mira (asistencia.php). */
  @Get('yo')
  async yo(@Auth() s: Sesion) {
    const u = await this.svc.yo(s);
    const n = (sec: string) => nivelDe(u, sec);
    return {
      entra: !!u, dueno: esDuenoErp(s), soloPlanilla: soloPlanilla(u), planilla: n('planilla') >= NIVEL_VER,
      vista: { nombre: s.nombre, puedeMarcar: n('planilla') >= NIVEL_EDITAR, puedePago: n('pagoslibres') >= NIVEL_EDITAR,
        puedeTurno: n('refuerzos') >= NIVEL_EDITAR, puedeReg: n('registros') >= NIVEL_VER, puedeRegEditar: n('registros') >= NIVEL_EDITAR,
        tieneApp: !!u && Object.entries(u.permisos).some(([sec, x]) => sec !== 'planilla' && x > 0) },
    };
  }

  /* ---- IMPORTAR desde la app de sueldos (solo el superadmin). El archivo llega como texto (pesa más que el tope de JSON). ---- */
  private async archivoDeImportacion(req: any, s: Sesion) {
    if (!esDuenoErp(s)) throw new ForbiddenException('Solo el superadmin importa Sueldos.');
    const texto = await leerCuerpo(req, IMPORTACION_MAX);
    if (texto === null) throw new PayloadTooLargeException('El archivo es demasiado grande.');
    let x: any;
    try { x = JSON.parse(texto); } catch { throw new BadRequestException('Ese archivo no es una exportación de la app de sueldos.'); }
    try { return { exp: validarExportacion(x.exp ?? x), enlaces: x.enlaces ?? {} }; } catch (e: any) { throw new BadRequestException(e.message); }
  }

  /** Lo que trae el archivo y a quién del personal iría cada ficha. No toca nada. */
  @Post('importar/ver')
  async importarVer(@Req() req: any, @Auth() s: Sesion) {
    const { exp } = await this.archivoDeImportacion(req, s);
    return verImportacion(this.svc.db, exp);
  }

  /** Reemplaza todo lo de Sueldos por el archivo y controla que el ERP muestre lo mismo que la app: todo o nada. */
  @Post('importar')
  async importar(@Req() req: any, @Auth() s: Sesion) {
    const { exp, enlaces } = await this.archivoDeImportacion(req, s);
    try {
      const r = await importarYControlar(this.svc.pool, exp, enlaces, async (db) => {
        const l = await manejar(db.c as unknown as Pool, 'api', { metodo: 'GET', get: { accion: 'list' }, cuerpo: '', appV: 0, yo: usuarioDueno(s.nombre) });
        return l.status !== 200 ? [`list: ${JSON.stringify(l.data).slice(0, 200)}`] : diferencias(listParaComparar(exp.list), l.data);
      });
      await this.svc.audit.registrar([{ entidad: 'sueldos', entidadId: 0, ambito: 'Sueldos', campo: 'Importación desde la app de sueldos',
        detalle: `Exportado el ${exp.exportado}: ${r.filas.empleados} fichas, ${r.nuevos} empleados nuevos en el personal`, usuarioId: s.usuarioId }]);
      return { ok: true, ...r };
    } catch (e) {
      if (e instanceof ImportacionNoCuadra) return { ok: false, error: e.message, fallas: e.fallas };
      if (e instanceof Error && !(e as any).status) throw new BadRequestException(e.message);
      throw e;
    }
  }

  /* ---- LOCALES Y SUCURSALES (solo el superadmin): a qué sucursal de Resultados va el sueldo de cada local. ---- */
  @Get('locales')
  async locales(@Auth() s: Sesion) {
    if (!esDuenoErp(s)) throw new ForbiddenException('Solo el superadmin.');
    return localesYSucursales(this.svc.pool);
  }

  /** { id, sucursalId }: null = la que se llama igual (o, si no hay, repartido por ventas). */
  @Post('locales')
  async localSucursal(@Body() b: any, @Auth() s: Sesion) {
    if (!esDuenoErp(s)) throw new ForbiddenException('Solo el superadmin.');
    const { locales, sucursales } = await localesYSucursales(this.svc.pool);
    const l = locales.find((x) => x.id === Number(b?.id));
    if (!l) throw new BadRequestException('Ese local no existe.');
    const suc = b?.sucursalId == null || b.sucursalId === '' ? null : sucursales.find((x) => x.id === Number(b.sucursalId));
    if (suc === undefined) throw new BadRequestException('Esa sucursal no existe.');
    await this.svc.db.ejecutar('UPDATE sue_locales SET sucursal_id = ? WHERE id = ?', suc?.id ?? null, l.id);
    const nombre = (id: number | null) => sucursales.find((x) => x.id === id)?.nombre ?? 'según el nombre';
    await this.svc.audit.registrar([{ entidad: 'sueldos', entidadId: l.id, ambito: 'Sueldos', campo: `Sucursal del local ${l.nombre}`,
      detalle: `${nombre(l.elegida)} → ${nombre(suc?.id ?? null)}`, usuarioId: s.usuarioId }]);
    return localesYSucursales(this.svc.pool);
  }

  @All(':archivo')
  @UseInterceptors(FileInterceptor('archivo', { limits: { fileSize: PEDIDO_MAX, files: 1 } }))
  async atender(@Param('archivo') archivo: string, @Req() req: any, @Res() res: any, @Auth() s: Sesion, @UploadedFile() subido?: any) {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    if (!Object.prototype.hasOwnProperty.call(APIS, archivo)) return res.status(404).json({ error: 'no_existe' });
    const yo = await this.svc.yo(s);
    if (!yo) return res.status(403).json({ error: 'sin_permiso', detalle: 'No tenés acceso a Sueldos. Lo da el dueño en Sueldos → Usuarios.' });
    const get: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.query ?? {})) if (typeof v === 'string') get[k] = v;
    let cuerpo = '';
    if (req.method === 'POST') {
      if (subido || req.is('multipart/form-data')) {   // un formulario (aunque venga sin archivo): ya lo leyó multer
        if (!get.accion && typeof req.body?.accion === 'string') get.accion = req.body.accion;   // $_POST['accion']
      } else {
        const c = await leerCuerpo(req, PEDIDO_MAX);
        if (c === null) return res.status(413).json({ error: 'muy_grande', detalle: 'El archivo es demasiado grande (máximo 25 MB).' });
        cuerpo = c;
      }
    }
    const r = await manejar(this.svc.pool, APIS[archivo], {
      metodo: req.method === 'POST' ? 'POST' : 'GET', get, cuerpo, appV: Number(req.headers['x-app-v'] ?? 0) || 0, yo,
      archivo: subido ? { nombre: String(subido.originalname ?? ''), tipo: String(subido.mimetype ?? ''), bytes: subido.buffer } : null,
      adelantosCaja: (desde, hasta) => this.svc.adelantos.listar({ desde, hasta }),
    });
    return res.status(r.status).json(r.data);
  }
}

@Module({
  imports: [AdelantosExternoModule, AuditoriaModule],
  controllers: [SueldosController],
  providers: [SueldosService],
})
export class SueldosModule {}
