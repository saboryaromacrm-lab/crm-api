// EQUIVALENCIA DEL LECTOR DE RECIBOS: corre recibo_pdf.php de la app (PHP de verdad) y recibo_pdf.ts del ERP sobre
// muchos PDFs reales y compara los resultados. También compara emparejar_empleado y round(x, 2) con casos inventados.
//
//   npx ts-node -T scripts/sueldos-diferencial/recibos-pdf.ts [carpeta]     (por defecto la carpeta de Descargas, 4 niveles)
//
// PRIVACIDAD: los PDFs son archivos personales. No se copian ni se muestra NADA de su contenido: solo cantidades,
// códigos de error genéricos y NOMBRES de los campos que difieren (los archivos van por número, sin su nombre).
/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { reciboPdfParse } from '../../src/sueldos/servidor/recibo_pdf';
import { emparejarEmpleado } from '../../src/sueldos/servidor/acciones_recibos';
import { round } from '../../src/sueldos/servidor/php';

const ERP = path.resolve(__dirname, '../..');
const APP = path.resolve(process.env.SUELDOS_APP ?? path.resolve(ERP, '../../sueldoscoff'));
const RAIZ = path.resolve(process.argv[2] ?? path.resolve(ERP, '../..'));
const TMP = path.join(os.tmpdir(), 'sueldos-dif-recibos-pdf');
const SCRIPT = path.join(__dirname, 'php', '_recibo_pdf.php');

/** Copia recibo_pdf.php y saca de api.php las dos funciones del emparejamiento (api.php entero no se puede cargar). */
function preparar() {
  fs.mkdirSync(TMP, { recursive: true });
  fs.copyFileSync(path.join(APP, 'recibo_pdf.php'), path.join(TMP, 'recibo_pdf.php'));
  const api = fs.readFileSync(path.join(APP, 'api.php'), 'utf8');
  const fn = (nombre: string) => { const m = new RegExp(`function ${nombre}\\([\\s\\S]*?\\r?\\n}\\r?\\n`).exec(api); if (!m) throw new Error(`no está ${nombre}`); return m[0]; };
  fs.writeFileSync(path.join(TMP, '_recibo_funciones.php'), `<?php\n${fn('recibo_tokens')}\n${fn('emparejar_empleado')}`);
}

function php(...args: string[]): Promise<{ out: string; err: string }> {
  return new Promise((res) => {
    execFile('php', ['-n', '-d', 'memory_limit=-1', SCRIPT, TMP, ...args], { maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' },
      (_e, out, err) => res({ out: String(out), err: String(err) }));
  });
}

function pdfs(dir: string, nivel = 0, out: string[] = []): string[] {
  let ents: fs.Dirent[] = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && nivel < 3 && !['node_modules', '.git', '.next'].includes(e.name)) pdfs(p, nivel + 1, out);
    else if (e.isFile() && /\.pdf$/i.test(e.name)) out.push(p);
  }
  return out;
}

/** Rutas (sin valores) donde difieren dos JSON. */
function difs(a: any, b: any, ruta = '', out: string[] = []): string[] {
  if (out.length > 10) return out;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (a !== b) out.push(ruta.replace(/\[\d+\]/g, '[]') || '(raíz)');
    return out;
  }
  if (Array.isArray(a) !== Array.isArray(b)) { out.push(ruta + ' (lista/objeto)'); return out; }
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) difs(a[k], b[k], Array.isArray(a) ? `${ruta}[${k}]` : `${ruta}.${k}`, out);
  return out;
}

async function equivalenciaPdfs() {
  const lista = pdfs(RAIZ);
  let iguales = 0, ok = 0;
  const errores: Record<string, number> = {};
  const mal: string[] = [];
  let sig = 0;
  const trabajar = async () => {
    while (sig < lista.length) {
      const i = sig++;
      const r = await php('pdf', lista[i]);
      const ts = JSON.parse(JSON.stringify(reciboPdfParse(fs.readFileSync(lista[i]))));
      let p: any;
      try { p = JSON.parse(r.out); } catch {
        const tipo = /Allowed memory/.test(r.err) ? 'php sin memoria' : r.out === '' && !r.err ? 'json_encode de PHP falló' : 'php sin salida';
        mal.push(`#${i}: ${tipo} (ERP: ${ts.ok ? 'ok' : ts.error})`);
        continue;
      }
      const d = difs(p, ts);
      if (d.length) mal.push(`#${i}: ${p.ok ? 'ok' : p.error} / ${ts.ok ? 'ok' : ts.error} · ${[...new Set(d)].join(', ')}`);
      else { iguales++; if (p.ok) ok++; else errores[p.error] = (errores[p.error] ?? 0) + 1; }
      if ((i + 1) % 250 === 0) console.log(`  … ${i + 1}/${lista.length}`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, trabajar));
  console.log(`PDFs: ${lista.length} · iguales: ${iguales} (leídos como recibo: ${ok}; errores iguales: ${JSON.stringify(errores)}) · distintos: ${mal.length}`);
  for (const m of mal.slice(0, 40)) console.log('  ✗ ' + m);
  return mal.length;
}

async function equivalenciaEmparejar() {
  const emps = [
    { id: 1, nombre: 'Juan Pérez' }, { id: 2, nombre: 'María de los Ángeles Gómez' }, { id: 3, nombre: 'Juan Gómez' },
    { id: 4, nombre: 'Ana' }, { id: 5, nombre: 'LÓPEZ, José Luis' }, { id: '6', nombre: 'Luis López' }, { id: 7, nombre: '' },
    { id: 8, nombre: 'Peña Ñandú' }, { id: 9, nombre: 'Del Valle Y La Rosa' },
  ];
  const nombres = ['PEREZ JUAN', 'GOMEZ MARIA DE LOS ANGELES', 'GOMEZ', 'JUAN', 'LOPEZ JOSE LUIS', 'LOPEZ LUIS', 'ANA', '',
    'PENA NANDU', 'VALLE ROSA', 'X Y Z', 'Pérez, Juan Carlos', 'C.U.I.L. 20-123', 'LÓPEZ'];
  const casos = nombres.flatMap((n) => [[n, emps], [n, emps.slice(0, 4)], [n, []]]);
  const f = path.join(TMP, 'emparejar.json');
  fs.writeFileSync(f, JSON.stringify(casos));
  const p = JSON.parse((await php('emparejar', f)).out);
  const ts = casos.map((c) => emparejarEmpleado(c[0] as string, c[1] as any[]));
  const d = difs(p, ts);
  console.log(`emparejar_empleado: ${casos.length} casos · ${d.length ? 'DISTINTOS en ' + d.join(', ') : 'iguales'}`);
  return d.length;
}

async function equivalenciaRound() {
  const xs: number[] = [];
  let s = 7;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  for (let i = 0; i < 20000; i++) xs.push(Math.round((rnd() - 0.3) * 2e6) / 1000 + (i % 3 === 0 ? 0.005 : 0));
  for (let i = 0; i < 5000; i++) xs.push(Number(((rnd() - 0.5) * 1000).toFixed(3)));
  for (let i = 0; i < 2000; i++) xs.push((rnd() - 0.5) * 900 * 0.7 * 1.1);
  xs.push(1.005, 0.285, -0.285, 1.955, 5.015, 0.125, -0.125, 1e15 + 0.3, 123456789.125, 0.0049999999999999, -0.004);
  const f = path.join(TMP, 'round.json');
  fs.writeFileSync(f, JSON.stringify(xs));
  const p: number[] = JSON.parse((await php('round', f)).out);
  const mal = xs.filter((x, i) => round(x, 2) !== p[i]).length;
  console.log(`round(x, 2): ${xs.length} números · distintos de PHP: ${mal}`);
  return mal;
}

(async () => {
  preparar();
  const mal = (await equivalenciaRound()) + (await equivalenciaEmparejar()) + (await equivalenciaPdfs());
  process.exit(mal ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
