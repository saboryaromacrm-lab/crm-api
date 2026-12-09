// Lo mínimo de PHP que usa el servidor de la app de sueldos, con SU comportamiento (no el de JS). Así cada acción se
// copia línea por línea y responde exactamente lo mismo: (int), (float), is_numeric, round, empty, trim, mb_substr…
/* eslint-disable @typescript-eslint/no-explicit-any */

const NUM = /^[ \t\n\r\v\f]*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?[ \t\n\r\v\f]*$/;
const PREFIJO = /^[ \t\n\r\v\f]*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/;

/** is_numeric() */
export function isNumeric(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v) || Number.isNaN(v) === false;
  return typeof v === 'string' && NUM.test(v);
}

/** (float) */
export function floatval(v: unknown): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null || v === undefined) return 0;
  if (typeof v === 'string') { const m = PREFIJO.exec(v); return m ? Number(m[0].trim()) : 0; }
  if (Array.isArray(v)) return v.length ? 1 : 0;
  return 1;
}

/** (int) */
export function intval(v: unknown): number {
  const f = floatval(v);
  if (!Number.isFinite(f)) return 0;
  return Math.trunc(f) || 0;
}

/** (string) */
export function strval(v: unknown): string {
  if (v === null || v === undefined || v === false) return '';
  if (v === true) return '1';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
  if (Array.isArray(v)) return 'Array';
  return String(v);
}

/** (bool) / !empty() */
export function boolval(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === '' || v === '0') return false;
  if (typeof v === 'number' && Number.isNaN(v)) return true;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}
export const empty = (v: unknown) => !boolval(v);

/** round() de PHP 8.4: la mitad se aleja del cero (JS la redondea hacia arriba), 1.005 da 1.01 y 175.20499999999998 da
 *  175.2 (compara contra el borde en double, sin el pre-redondeo de las versiones viejas). */
export function round(value: number, places = 0): number {
  if (!Number.isFinite(value) || value === 0) return value;
  const exponent = 10 ** Math.abs(places);
  let tmp: number, tmp2: number;
  if (value >= 0) { tmp = Math.floor(places > 0 ? value * exponent : value / exponent); tmp2 = tmp + 1; }
  else { tmp = Math.ceil(places > 0 ? value * exponent : value / exponent); tmp2 = tmp - 1; }
  if ((places > 0 ? tmp2 / exponent : tmp2 * exponent) === value) tmp = tmp2;
  if (Math.abs(tmp) >= 1e16) return value;
  const borde = places > 0 ? Math.abs((tmp + copysign(0.5, tmp)) / exponent) : Math.abs((tmp + copysign(0.5, tmp)) * exponent);
  if (Math.abs(value) >= borde) tmp = tmp + copysign(1, tmp);
  return places > 0 ? tmp / exponent : tmp * exponent;
}
const copysign = (m: number, x: number) => (x < 0 || Object.is(x, -0) ? -m : m);

/** trim() */
export const trim = (v: unknown) => strval(v).replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');

/** mb_substr($s, $ini, $largo) por letras, no bytes. */
export function mbSubstr(s: unknown, ini: number, largo?: number): string {
  const a = Array.from(strval(s));
  return a.slice(ini, largo === undefined ? undefined : ini + largo).join('');
}
export const mbStrlen = (s: unknown) => Array.from(strval(s)).length;

/** json_encode($x, JSON_UNESCAPED_UNICODE): como JSON.stringify pero con "\/" (así queda igual que en la app). */
export const jsonPhp = (x: unknown) => JSON.stringify(x).replace(/\//g, '\\/');

export const isArray = (v: unknown): v is any[] | Record<string, any> => v !== null && typeof v === 'object';

/* ---------- FECHAS: siempre "aaaa-mm-dd" (como en la app), sin zona horaria de por medio ---------- */

/** Fecha aaaa-mm-dd real (no 31/02): fecha_valida() de la app. */
export function fechaValida(f: unknown): f is string {
  if (typeof f !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(f)) return false;
  const d = new Date(f + 'T00:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === f;
}
export const aFecha = (iso: string) => new Date(iso + 'T00:00:00Z');
export const isoDe = (d: Date) => d.toISOString().slice(0, 10);
export function sumarDias(iso: string, n: number): string { const d = aFecha(iso); d.setUTCDate(d.getUTCDate() + n); return isoDe(d); }
/** date('w'): 0 = domingo. */
export const diaSemana = (iso: string) => aFecha(iso).getUTCDay();
/** date('N'): 1 = lunes … 7 = domingo. */
export const diaSemanaN = (iso: string) => ((aFecha(iso).getUTCDay() + 6) % 7) + 1;
/** Lunes de la semana de esa fecha. */
export const lunesDe = (iso: string) => sumarDias(iso, -(diaSemanaN(iso) - 1));
/** Último día del mes (mes 1..12). */
export const finDeMes = (anio: number, mes1: number) => isoDe(new Date(Date.UTC(anio, mes1, 0)));
export const fechaMes = (anio: unknown, mes0: unknown) => `${String(intval(anio)).padStart(4, '0')}-${String(intval(mes0) + 1).padStart(2, '0')}-01`;

/** Ahora en Argentina (date() de la app, que corre con America/Argentina/Buenos_Aires). */
export function ahoraAR(d: Date = new Date()) {
  const ar = new Date(d.getTime() - 3 * 3600_000);
  const iso = ar.toISOString();
  return { fecha: iso.slice(0, 10), hora: iso.slice(11, 19), anio: ar.getUTCFullYear(), mes1: ar.getUTCMonth() + 1, dia: ar.getUTCDate(), y_m_d_h_i_s: `${iso.slice(0, 10)} ${iso.slice(11, 19)}` };
}
export const hoyAR = () => ahoraAR().fecha;
/** El día de hoy en Argentina como lo lee el motor (crearMotor toma año, mes y día LOCALES, como la pantalla en el
 *  navegador): así no depende de la zona horaria del servidor (sin TZ, a las 21 h de acá ya sería mañana). */
export function diaMotor(d: Date = new Date()) {
  const a = ahoraAR(d);
  return new Date(a.anio, a.mes1 - 1, a.dia, 12);
}

/** preg_match con grupos: el array de PHP ($m) o null. */
export const match = (re: RegExp, s: unknown) => re.exec(strval(s));

/** array_key_exists / isset sobre objetos del body. */
export const tiene = (o: any, k: string) => o !== null && typeof o === 'object' && o[k] !== undefined && o[k] !== null;

/** date('Y-m-t', strtotime($iso)): último día del mes de esa fecha (un día de más se pasa al mes siguiente, como PHP). */
export function finMesDe(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return '1970-01-31';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return finDeMes(d.getUTCFullYear(), d.getUTCMonth() + 1);
}
/** (new DateTime($a))->diff(new DateTime($b))->days: días entre dos fechas aaaa-mm-dd. */
export const diasEntre = (a: string, b: string) => Math.abs(Math.round((aFecha(b).getTime() - aFecha(a).getTime()) / 86_400_000));
