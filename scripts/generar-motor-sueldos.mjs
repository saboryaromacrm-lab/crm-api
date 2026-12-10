// GENERA src/sueldos/motor.ts: las cuentas de Sueldos COPIADAS TAL CUAL de la pantalla
// (crm-dashboard/public/sueldos-pantallas/assets/js/app.js). No se reescribe nada a mano: se recortan del archivo las
// funciones que se piden (RAICES) y todas las que ellas usan, y la carga de datos de la pantalla (cargar()). Así
// Resultados, «Dónde está mi plata» y la pantalla dan EXACTAMENTE los mismos números.
// Toda cuenta se cambia en ese app.js (o en la app de sueldos y se sincroniza) y se vuelve a correr este script:
//   node scripts/generar-motor-sueldos.mjs
// Falla si una cuenta necesita algo de la pantalla (el DOM, el servidor): eso no puede ir al motor.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const aca = path.dirname(fileURLToPath(import.meta.url));
const ORIGEN = path.resolve(aca, '../../crm-dashboard/public/sueldos-pantallas/assets/js/app.js');
const DESTINO = path.resolve(aca, '../src/sueldos/motor.ts');

/** Lo que usan Resultados, la deuda y los adelantos de la caja (adelantos_caja.ts). Lo que estas usan entra solo. */
const RAICES = ['totalesMes', 'cuadroMes', 'cierreDe', 'localDeEmp', 'resumenAPagar', 'apLeer', 'apPagado', 'aguiDeudas', 'destinoAdelantoCaja'];
/** Lo pone el motor (el día de hoy y los datos), no se copia. */
const DEL_MOTOR = new Set(['HOY', 'ANIO', 'MES_TRABAJO', 'ANIO_TRABAJO', 'YO']);
/** Si una cuenta llega a una de estas es que toca la pantalla: no puede ir al motor. */
const PANTALLA = /\b(document|window|localStorage|content\(\)|toast\(|api\(|fetch\()/;

const src = fs.readFileSync(ORIGEN, 'utf8').replace(/\r\n/g, '\n');
const L = src.split('\n');

/** Recorta la declaración de primer nivel que arranca en el renglón i, hasta que cierran sus llaves. */
function recortar(i) {
  const bal = (t) => { let b = 0; for (const c of t.replace(/\/(?:\\.|[^/\n])+\/[gimsuy]*/g, '').replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""')) { if ('({['.includes(c)) b++; else if (')}]'.includes(c)) b--; } return b; };
  let buf = '', b = 0;
  for (let j = i; j < L.length; j++) {
    const sinComent = L[j].replace(/\s\/\/.*$/, '');
    buf += L[j] + '\n'; b += bal(sinComent);
    if (b <= 0 && (/[;}]\s*$/.test(sinComent) || /\)\s*$/.test(sinComent))) break;
  }
  return buf;
}

// Las declaraciones de primer nivel (dos espacios: el cierre de la pantalla)
const decl = new Map();   // nombre -> renglón
const estado = [];        // los `let` de datos (empleados, mov…): los llena cargar()
for (let i = 0; i < L.length; i++) {
  const f = L[i].match(/^  (?:async )?function (\w+)\(/) || L[i].match(/^  (?:const|let) (\w+)\s*=/);
  if (f && !decl.has(f[1])) decl.set(f[1], i);
  // const A = 1, B = 2: los otros nombres del mismo renglón
  if (f && /^  (?:const|let) [^{]*$/.test(L[i])) for (const o of L[i].matchAll(/, (\w+) = /g)) if (!decl.has(o[1])) decl.set(o[1], i);
}
// La carga de datos de la pantalla: de «empleados = (d.empleados» hasta «if (d.yo)»
const iCarga = L.findIndex((l) => /^    empleados = \(d\.empleados/.test(l));
const fCarga = L.findIndex((l, i) => i > iCarga && /^    if \(d\.yo\)/.test(l));
if (iCarga < 0 || fCarga < 0) throw new Error('No encontré la carga de datos de cargar() en app.js');
const carga = L.slice(iCarga, fCarga).join('\n');
// Los datos que asigna la carga son el estado del motor (se declaran vacíos y los llena cargar)
for (const m of carga.matchAll(/(?:^    |; )(\w+) = /gm)) if (!estado.includes(m[1])) estado.push(m[1]);

// Las raíces y todo lo que usan
const incluidas = new Set(), cola = [...RAICES, ...identificadores(carga)];
function identificadores(t) {
  const sinTextos = t.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\.\.\./g, ' ');   // ...f(x) usa f
  return [...sinTextos.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
}
const tocan = [];
while (cola.length) {
  const n = cola.shift();
  if (incluidas.has(n) || DEL_MOTOR.has(n) || estado.includes(n) || !decl.has(n)) continue;
  incluidas.add(n);
  const t = recortar(decl.get(n));
  if (PANTALLA.test(t.replace(/\/\/.*$/gm, ''))) tocan.push(n);
  cola.push(...identificadores(t));
}
if (tocan.length) throw new Error('Estas cuentas tocan la pantalla y no pueden ir al motor: ' + tocan.join(', '));
for (const r of RAICES) if (!incluidas.has(r)) throw new Error('No encontré en app.js: ' + r);

// En el orden del archivo (los const se evalúan en orden)
const partes = [...new Set([...incluidas].map((n) => decl.get(n)))].sort((a, b) => a - b).map(recortar);
const salida = `// @ts-nocheck
/* ============================================================================================
   MOTOR DE SUELDOS — GENERADO, NO EDITAR A MANO.
   Copiado tal cual de la pantalla de Sueldos (crm-dashboard/public/sueldos-pantallas/assets/js/app.js) por
   scripts/generar-motor-sueldos.mjs: ${incluidas.size} funciones, las de ${RAICES.join(', ')} y lo que usan.
   Para cambiar una cuenta se cambia en ese app.js y se vuelve a generar.
   Plata en PESOS (con decimales, como la pantalla).
   ============================================================================================ */

/** Un motor con los datos de 'list' (los de la pantalla). 'hoy' manda qué meses ya terminaron, como el reloj de la pantalla. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function crearMotor(hoy: Date = new Date()): any {
  const HOY = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate());
  const ANIO = HOY.getFullYear();
  const MES_TRABAJO = new Date(ANIO, HOY.getMonth() - 1, 1).getMonth();
  const ANIO_TRABAJO = new Date(ANIO, HOY.getMonth() - 1, 1).getFullYear();
  const YO = { id: 0, nombre: 'Dueño', dueno: true, montos: true, permisos: {} };
  let ${estado.map((n) => `${n} = null`).join(', ')};

${partes.join('')}
  return {
    /** Carga lo que devuelve la acción 'list', igual que la pantalla. */
    cargar(d) {
${carga}
    },
    ${RAICES.join(', ')},
    get empleados() { return empleados; },
  };
}
`;
fs.writeFileSync(DESTINO, salida);
console.log(`motor.ts generado: ${incluidas.size} funciones, ${salida.split('\n').length} renglones (de ${path.relative(process.cwd(), ORIGEN)})`);
