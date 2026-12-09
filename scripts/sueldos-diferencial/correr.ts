/**
 * PRUEBA DIFERENCIAL DEL SERVIDOR DE SUELDOS (SOLO EN LOCAL): cada paso se manda IGUAL a la app de sueldos (PHP de
 * verdad, sobre una base de prueba en el MySQL local de Docker) y al servidor de sueldos del ERP (src/sueldos/servidor,
 * sobre las tablas sue_* de la base del .env de esta copia, que tiene que ser una base de PRUEBA). Las dos arrancan
 * con los mismos datos ficticios (php/_seed.php): la app los exporta (acción 'exportar') y el ERP los importa
 * (src/sueldos/importar), con los mismos ids. Se compara cada respuesta y, al final de cada archivo de pasos, todas
 * las tablas fila por fila.
 *
 *   npx ts-node -T scripts/sueldos-diferencial/correr.ts [parte del nombre de un archivo de pasos …]
 *
 * Necesita: Docker con el MySQL `coffit-nuevo-db-1`, PHP 8 en el PATH y la app de sueldos en ../../sueldoscoff.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { Pool } from 'pg';
import { Db } from '../../src/sueldos/db';
import { importarSueldos, validarExportacion, TABLAS } from '../../src/sueldos/importar';
import { manejar } from '../../src/sueldos/servidor';
import { usuarioDueno, type Usuario } from '../../src/sueldos/servidor/base';

export type Paso = {
  nombre: string;
  archivo?: 'api' | 'api_registros' | 'api_asistencia';
  accion: string;
  metodo?: 'GET' | 'POST';
  get?: Record<string, string>;
  body?: unknown;
  /** Un PDF para import_recibo: ruta en disco. */
  pdf?: string;
  /** Claves de la respuesta que no se comparan. */
  ignorar?: string[];
  /** Usuario (por defecto el dueño). */
  yo?: Usuario;
};

const ERP = path.resolve(__dirname, '../..');
const APP = path.resolve(process.env.SUELDOS_APP ?? path.resolve(ERP, '../../sueldoscoff'));
const ID = (process.env.SUELDOS_DIF_ID || '0').replace(/[^a-z0-9]/gi, '').slice(0, 8) || '0';
const TMP = path.join(os.tmpdir(), `sueldos-dif-sya-${ID}`);
const PHPDIR = path.join(TMP, 'app');
const BASE = `sya_dif_${ID}`;
const CONT = 'coffit-nuevo-db-1';

/* ---- la base del ERP: la del .env de esta copia (tiene que ser de prueba) ---- */
const urlPg = new URL(/^DATABASE_URL=(.*)$/m.exec(fs.readFileSync(path.join(ERP, '.env'), 'utf8'))![1].trim().replace(/^["']|["']$/g, ''));
// SUELDOS_PG elige otra base de prueba (crm_sueldos_x), para correr varias a la vez
urlPg.pathname = '/' + (process.env.SUELDOS_PG || 'crm_sueldos');
if (!/^\/crm_sueldos(_[a-z0-9]+)?$/.test(urlPg.pathname)) throw new Error('La prueba diferencial reemplaza las tablas sue_*: solo corre contra una base crm_sueldos de prueba.');
export const pool = new Pool({ connectionString: urlPg.toString(), max: 4 });

let PHP_EXT = '';
function php(script: string, env: Record<string, string> = {}, args: string[] = []) {
  const r = spawnSync('php', ['-n', '-d', `extension_dir=${PHP_EXT}`, '-d', 'extension=pdo_mysql', '-d', 'extension=mbstring', '-d', 'extension=openssl',
    '-d', 'extension=fileinfo', '-d', 'display_errors=stderr', '-d', 'memory_limit=512M', script, ...args],
  { cwd: PHPDIR, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0 && !r.stdout) throw new Error(`php ${script}: ${r.stderr}`);
  return r.stdout;
}
function docker(sql: string) {
  execFileSync('docker', ['exec', CONT, 'sh', '-c', `mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e "${sql}" 2>&1 | grep -v Warning || true`], { stdio: 'pipe' });
}

/** Copia la app de sueldos (sin config.php), con la entrada del pedido leída de una variable (la consola no tiene php://input). */
function prepararApp() {
  fs.rmSync(PHPDIR, { recursive: true, force: true });
  const archivos = execFileSync('git', ['ls-files'], { cwd: APP, encoding: 'utf8' }).split('\n').filter((f) => f && !/^(config|INSTRUCCIONES)/.test(f) && /\.php$/.test(f));
  for (const f of archivos) { fs.mkdirSync(path.join(PHPDIR, path.dirname(f)), { recursive: true }); fs.copyFileSync(path.join(APP, f), path.join(PHPDIR, f)); }
  for (const f of ['api', 'api_registros', 'api_asistencia'])
    fs.writeFileSync(path.join(PHPDIR, `_${f}.php`), fs.readFileSync(path.join(PHPDIR, `${f}.php`), 'utf8').split("file_get_contents('php://input')").join("($GLOBALS['__BODY'] ?? '')"));
  for (const f of fs.readdirSync(path.join(__dirname, 'php'))) fs.copyFileSync(path.join(__dirname, 'php', f), path.join(PHPDIR, f));
  fs.mkdirSync(path.join(PHPDIR, '_out'), { recursive: true });
  PHP_EXT = path.join(path.dirname(execFileSync('where', ['php'], { encoding: 'utf8' }).split(/\r?\n/)[0]), 'ext').replace(/\\/g, '/');
  const pass = crypto.randomBytes(12).toString('hex');
  docker(`DROP DATABASE IF EXISTS ${BASE}; CREATE DATABASE ${BASE} CHARACTER SET utf8mb4; DROP USER IF EXISTS '${BASE}'@'%'; CREATE USER '${BASE}'@'%' IDENTIFIED BY '${pass}'; GRANT ALL ON ${BASE}.* TO '${BASE}'@'%';`);
  fs.writeFileSync(path.join(PHPDIR, 'config.php'), `<?php\ndefine('DB_HOST', '127.0.0.1');\ndefine('DB_NAME', '${BASE}');\ndefine('DB_USER', '${BASE}');\ndefine('DB_PASS', '${pass}');\ndefine('APP_PIN', 'prueba-local');\ndate_default_timezone_set('America/Argentina/Buenos_Aires');\n`);
  php('install.php');
}

/** Las dos bases con lo mismo: datos ficticios en la app → exportación → importación al ERP, y los mismos contadores. */
async function arrancarIguales() {
  php('_seed.php');
  const exp = validarExportacion(JSON.parse(llamarPhp({ nombre: 'exportar', accion: 'exportar' }).raw));
  const contadores: Record<string, number> = {};
  for (const [t, n] of Object.entries<number>(JSON.parse(php('_volcar.php')).contadores)) contadores[t] = n;
  await importarSueldos(pool, exp, { contadores });
  await pool.query('DELETE FROM sue_idempotencia');
}

function llamarPhp(p: Paso): { data: any; raw: string } {
  const f = path.join(TMP, 'prueba.json');
  const subido = p.pdf ? { nombre: path.basename(p.pdf), tipo: 'application/pdf', ruta: p.pdf } : undefined;
  fs.writeFileSync(f, JSON.stringify({ archivo: p.archivo ?? 'api', metodo: p.metodo ?? (p.body !== undefined || p.pdf ? 'POST' : 'GET'),
    get: { accion: p.accion, ...(p.get ?? {}) }, cuerpo: p.body === undefined ? '' : JSON.stringify(p.body), appV: 200,
    uid: p.yo && !p.yo.dueno ? p.yo.id : 0, archivoSubido: subido }));
  const raw = php('_cli.php', { PRUEBA: f });
  try { return { data: JSON.parse(raw), raw }; } catch { return { data: { NO_ES_JSON: raw.slice(0, 800) }, raw }; }
}

async function llamarErp(p: Paso) {
  const pdf = p.pdf ? { nombre: path.basename(p.pdf), tipo: 'application/pdf', bytes: fs.readFileSync(p.pdf) } : null;
  const r = await manejar(pool, p.archivo ?? 'api', { metodo: p.metodo ?? (p.body !== undefined || p.pdf ? 'POST' : 'GET'), get: { accion: p.accion, ...(p.get ?? {}) },
    cuerpo: p.body === undefined ? '' : JSON.stringify(p.body), appV: 200, yo: p.yo ?? usuarioDueno('Dueño'), archivo: pdf });
  return JSON.parse(JSON.stringify(r.data));
}

/** Diferencias entre dos JSON (números: medio centavo de tolerancia). */
export function difs(a: unknown, b: unknown, ruta = '', out: string[] = [], ignorar = new Set<string>()): string[] {
  if (out.length > 12) return out;
  const num = (x: unknown) => (typeof x === 'number' ? x : typeof x === 'string' && /^-?\d+(\.\d+)?$/.test(x) ? Number(x) : null);
  if (typeof a === 'number' || typeof b === 'number') {
    const x = num(a), y = num(b);
    if (x === null || y === null || Math.abs(x - y) > 0.005) out.push(`${ruta}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`);
    return out;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (a !== b) out.push(`${ruta}: ${JSON.stringify(a)?.slice(0, 160)} ≠ ${JSON.stringify(b)?.slice(0, 160)}`);
    return out;
  }
  // PHP manda [] por un objeto vacío
  const vacio = (x: object) => (Array.isArray(x) ? x.length === 0 : Object.keys(x).length === 0);
  if (vacio(a) && vacio(b)) return out;
  if (Array.isArray(a) !== Array.isArray(b)) { out.push(`${ruta}: lista ≠ objeto`); return out; }
  const ks = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of ks) if (!ignorar.has(k)) difs((a as any)[k], (b as any)[k], `${ruta}.${k}`, out, ignorar);
  return out;
}

/** Columnas que no se comparan: horas de alta (cada base pone la suya) y lo que solo tiene el ERP. */
const SIN_COMPARAR: Record<string, string[]> = { '*': ['creado', 'cerrado', 'personal_id', 'sucursal_id'], registro: ['fecha', 'id'], idempotencia: ['*'] };
function normalizar(t: string, filas: Record<string, unknown>[]) {
  const fuera = new Set([...SIN_COMPARAR['*'], ...(SIN_COMPARAR[t] ?? [])]);
  return filas.map((f) => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(f)) if (!fuera.has(k)) o[k] = v === null ? null : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : typeof v === 'number' ? v : String(v);
    if (t === 'registro') { try { o.detalle = JSON.parse(String(o.detalle)); } catch { /* texto */ } }
    return JSON.stringify(o, Object.keys(o).sort());
  }).sort();
}

export async function correrArchivo(nombre: string, pasos: Paso[]) {
  await arrancarIguales();
  let bien = 0; const mal: string[] = [];
  for (const p of pasos) {
    const a = llamarPhp(p).data, b = await llamarErp(p);
    const d = difs(a, b, p.nombre, [], new Set(['personalId', 'pagosCaja', ...(p.ignorar ?? [])]));
    if (d.length) mal.push(`${nombre} › ${p.accion} › ${d.slice(0, 4).join(' | ')}`); else bien++;
  }
  const app = JSON.parse(php('_volcar.php')).tablas as Record<string, Record<string, unknown>[]>;
  const db = new Db(pool);
  for (const t of [...TABLAS, 'idempotencia']) {
    if (SIN_COMPARAR[t]?.includes('*')) continue;
    const [x, y] = [normalizar(t, app[t] ?? []), normalizar(t, await db.filas(`SELECT * FROM sue_${t}`))];
    const sx = new Set(x), sy = new Set(y);
    const soloApp = x.filter((r) => !sy.has(r)), soloErp = y.filter((r) => !sx.has(r));
    if (soloApp.length || soloErp.length) mal.push(`${nombre} › tabla ${t}: ${soloApp.length} filas solo en la app, ${soloErp.length} solo en el ERP. App: ${soloApp[0]?.slice(0, 300) ?? '-'} · ERP: ${soloErp[0]?.slice(0, 300) ?? '-'}`);
    else bien++;
  }
  return { bien, mal };
}

if (require.main === module) {
  (async () => {
    prepararApp();
    // SUELDOS_EXPORTAR_A=archivo: solo deja ahí la exportación de la app con los datos de prueba (para probar Importar)
    if (process.env.SUELDOS_EXPORTAR_A) {
      php('_seed.php');
      fs.writeFileSync(process.env.SUELDOS_EXPORTAR_A, llamarPhp({ nombre: 'exportar', accion: 'exportar' }).raw);
      await pool.end();
      return;
    }
    const dir = path.join(__dirname, 'pasos');
    const pedidos = process.argv.slice(2);
    const archivos = fs.readdirSync(dir).filter((f) => f.endsWith('.ts') && (!pedidos.length || pedidos.some((x) => f.includes(x)))).sort();
    let bien = 0; const mal: string[] = [];
    for (const f of archivos) {
      const { pasos } = await import(path.join(dir, f));
      const r = await correrArchivo(f, pasos);
      bien += r.bien; mal.push(...r.mal);
      console.log(`${f}: ${r.bien} bien / ${r.mal.length} mal`);
    }
    console.log(`\nDiferencial de sueldos: ${bien} bien / ${mal.length} mal`);
    for (const m of mal) console.log('  ✗ ' + m);
    await pool.end();
    process.exit(mal.length ? 1 : 0);
  })().catch(async (e) => { console.error(String(e?.stack || e).replace(/(postgres(ql)?|mysql):\/\/[^@\s]+@/g, '$1://***@')); process.exit(1); });
}
