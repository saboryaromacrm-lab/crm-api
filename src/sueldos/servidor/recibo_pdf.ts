// LECTOR DE RECIBOS DE SUELDO EN PDF: copia línea por línea de recibo_pdf.php de la app de sueldos (sin dependencias:
// solo zlib). Lee el texto con sus coordenadas, lo agrupa en filas y busca los valores por las etiquetas.
//
// BYTES: PHP trabaja el PDF como bytes. Acá el PDF va en un string 'latin1' (un carácter = un byte) y el texto que se
// arma (pdf_utf8, pdf_winansi) también son bytes UTF-8; recién al crear cada fragmento pasa a texto normal, en el mismo
// punto en que PHP lo pasa por preg_replace(/u) (si no es UTF-8 válido, PHP lo descarta: acá también).
import zlib from 'node:zlib';
import { empty, trim, round } from './php';

const RECIBO_PDF_MAX_BYTES = 20971520;   // 20 MB

/* ---------- lo de PHP que se usa acá, con su comportamiento ---------- */

/** \s de PCRE sin /u (locale C). */
const S = '[\\t\\n\\v\\f\\r ]';
/** \s de PCRE con /u (PHP le suma UCP): espacios de Unicode, como en PCRE2. */
const ESPACIOS_U = new RegExp('[\\t\\n\\v\\f\\r \\x85\\xa0\\u1680\\u180e\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+', 'gu');

/** (int) de una tira de dígitos: satura en PHP_INT_MAX. Como clave de array (string, sin ceros adelante). */
function intDigitos(s: string): string {
  if (s === '') return '0';
  const v = BigInt(s);
  return (v > 9223372036854775807n ? 9223372036854775807n : v).toString();
}
const hexdec = (h: string) => (h.length <= 13 ? parseInt(h, 16) : Number(BigInt('0x' + h)));
/** chr(): el byte bajo. */
const chr = (n: number) => String.fromCharCode(((n % 256) + 256) % 256);
/** strspn / strcspn desde $i. */
function spn(s: string, set: string, i: number, dentro: boolean): number {
  let k = i;
  while (k < s.length && set.includes(s[k]) === dentro) k++;
  return k - i;
}
/** <=> de PHP para floats (con NAN da 1). */
const cmp = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);
/** Bytes UTF-8 → texto; null si no es UTF-8 válido (lo que hace fallar a preg_* con /u). */
function deUtf8(bytes: string): string | null {
  const b = Buffer.from(bytes, 'latin1');
  const s = b.toString('utf8');
  return Buffer.from(s, 'utf8').equals(b) ? s : null;
}

/* ============================================================
   1. OBJETOS Y STREAMS
   ============================================================ */

/** [nro de objeto => bytes crudos del cuerpo del objeto] (Map: conserva el orden de PHP). */
function pdfObjects(data: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = new RegExp(`(\\d+)${S}+0${S}+obj`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(data))) {
    const start = m.index + m[0].length;
    const end = data.indexOf('endobj', start);
    out.set(intDigitos(m[1]), data.slice(start, end === -1 ? data.length : end));
  }
  return out;
}

/** Lo más que puede inflar un stream: el de una página de recibo son unos KB; más que esto es un PDF armado para trabar. */
const INFLADO_MAX = 16 * 1024 * 1024;

/** Infla el stream de un objeto (FlateDecode). null si no tiene, falla o se pasa de INFLADO_MAX. */
function pdfInflate(obj: string): string | null {
  const m = /stream\r?\n/.exec(obj);
  if (!m) return null;
  const start = m.index + m[0].length;
  const end = obj.indexOf('endstream', start);
  const raw = obj.slice(start, end === -1 ? obj.length : end);
  if (raw === '') return null;
  const buf = Buffer.from(raw, 'latin1');
  /* Todo en UNA vuelta de inflate (chunkSize = el máximo): hay generadores que declaran en la cabecera una ventana
     chica (8 KB) y usan distancias de hasta 32 KB. El zlib de PHP lo acepta (siempre usa ventana de 32 KB); el de Node
     respeta la cabecera y entre vuelta y vuelta solo guarda esa ventana: "invalid distance too far back". En una sola
     vuelta lo ya inflado está en el mismo buffer y no hace falta la ventana. */
  const op = { maxOutputLength: INFLADO_MAX, chunkSize: INFLADO_MAX };
  try { return zlib.inflateSync(buf, op).toString('latin1'); } catch { /* gzuncompress falló */ }
  try { return zlib.inflateRawSync(buf, op).toString('latin1'); } catch { return null; }   // algunos generadores omiten la cabecera zlib
}

/* ============================================================
   2. TOKENIZADOR DEL CONTENT STREAM
   ============================================================ */

const PDF_WS = ' \t\r\n\f\0';
const PDF_DELIM = '()<>[]{}/%';
type Tok = [string, string];

function pdfTokenize(s: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  const n = s.length;
  const skip = PDF_WS + PDF_DELIM;
  while (i < n) {
    i += spn(s, PDF_WS, i, true);
    if (i >= n) break;
    const c = s[i];

    if (c === '%') { i += spn(s, '\r\n', i, false); continue; }          // comentario hasta fin de línea
    if (c === '(') {                                                      // cadena literal, con anidamiento
      let depth = 1; i++; let buf = '';
      while (i < n && depth > 0) {
        const ch = s[i];
        if (ch === '\\') { buf += s.substr(i, 2); i += 2; continue; }
        if (ch === '(') { depth++; }
        else if (ch === ')') { depth--; if (depth === 0) { i++; break; } }
        buf += ch; i++;
      }
      toks.push(['str', buf]);
      continue;
    }
    if (c === '<' && s[i + 1] === '<') { toks.push(['op', '<<']); i += 2; continue; }
    if (c === '>' && s[i + 1] === '>') { toks.push(['op', '>>']); i += 2; continue; }
    if (c === '<') {                                                      // cadena hexadecimal
      let j = s.indexOf('>', i);
      if (j === -1) j = n;
      toks.push(['hex', s.slice(i + 1, j)]);
      i = j + 1;
      continue;
    }
    if (c === '[') { toks.push(['arr_open', '[']); i++; continue; }
    if (c === ']') { toks.push(['arr_close', ']']); i++; continue; }
    if (c === '{' || c === '}' || c === ')' || c === '>') { i++; continue; }
    if (c === '/') {                                                      // nombre (/F5, /Im4…)
      const len = spn(s, skip, i + 1, false);
      toks.push(['name', s.substr(i + 1, len)]);
      i += 1 + len;
      continue;
    }
    const len = spn(s, skip, i, false);                                   // número u operador
    if (len === 0) { i++; continue; }
    const tok = s.substr(i, len);
    toks.push([/^[-+]?[0-9.]+$/.test(tok) ? 'num' : 'op', tok]);
    i += len;
  }
  return toks;
}

/* ============================================================
   3. FUENTES Y DECODIFICACIÓN DE TEXTO (todo en bytes UTF-8)
   ============================================================ */

/** Codepoint Unicode => bytes UTF-8. */
function pdfUtf8(cp: number): string {
  const sh = (k: number) => Math.floor(cp / 2 ** k);
  if (cp < 0x80) return chr(cp);
  if (cp < 0x800) return chr(0xC0 | sh(6)) + chr(0x80 | (cp % 64));
  if (cp < 0x10000) return chr(0xE0 | sh(12)) + chr(0x80 | (sh(6) % 64)) + chr(0x80 | (cp % 64));
  return chr(0xF0 | (sh(18) % 256)) + chr(0x80 | (sh(12) % 64)) + chr(0x80 | (sh(6) % 64)) + chr(0x80 | (cp % 64));
}

/** Byte WinAnsi (cp1252) => UTF-8. El tramo 0x80-0x9F no es Latin-1. */
const ALTO: Record<number, number> = {
  0x80: 0x20AC, 0x82: 0x201A, 0x83: 0x0192, 0x84: 0x201E, 0x85: 0x2026,
  0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02C6, 0x89: 0x2030, 0x8A: 0x0160,
  0x8B: 0x2039, 0x8C: 0x0152, 0x8E: 0x017D, 0x91: 0x2018, 0x92: 0x2019,
  0x93: 0x201C, 0x94: 0x201D, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02DC, 0x99: 0x2122, 0x9A: 0x0161, 0x9B: 0x203A, 0x9C: 0x0153,
  0x9E: 0x017E, 0x9F: 0x0178,
};
const pdfWinansi = (b: number) => pdfUtf8(ALTO[b] ?? b);

type CMap = Map<number, string>;

/** Parsea un CMap /ToUnicode: [CID => texto]. */
function pdfParseTounicode(cm: string): CMap {
  const mp: CMap = new Map();
  for (const blk of cm.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const p of blk[1].matchAll(new RegExp(`<([0-9A-Fa-f]+)>${S}*<([0-9A-Fa-f]+)>`, 'g'))) {
      let txt = '';
      const h = p[2].padEnd(Math.ceil(p[2].length / 4) * 4, '0');
      for (let k = 0; k < h.length; k += 4) txt += pdfUtf8(hexdec(h.slice(k, k + 4)));
      mp.set(hexdec(p[1]), txt);
    }
  }
  for (const blk of cm.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const r of blk[1].matchAll(new RegExp(`<([0-9A-Fa-f]+)>${S}*<([0-9A-Fa-f]+)>${S}*<([0-9A-Fa-f]+)>`, 'g'))) {
      const lo = hexdec(r[1]), hi = hexdec(r[2]), base = hexdec(r[3]);
      if (hi - lo > 65535) continue;                                      // guarda contra rangos absurdos
      for (let d = 0; lo + d <= hi; d++) mp.set(lo + d, pdfUtf8(base + d));
    }
  }
  return mp;
}

/** [nombre de fuente => CMap]. null = fuente simple (WinAnsi byte a byte). */
function pdfFonts(objs: Map<string, string>, data: string): Map<string, CMap | null> {
  const fonts = new Map<string, CMap | null>();
  for (const blk of data.matchAll(new RegExp(`\\/Font${S}*<<([\\s\\S]*?)>>`, 'g'))) {
    for (const ref of blk[1].matchAll(new RegExp(`\\/(\\w+)${S}+(\\d+)${S}+0${S}+R`, 'g'))) {
      const nombre = ref[1];
      if (fonts.has(nombre)) continue;
      const obj = objs.get(intDigitos(ref[2])) ?? '';
      fonts.set(nombre, null);
      const tu = obj.includes('/Type0') ? new RegExp(`\\/ToUnicode${S}+(\\d+)${S}+0${S}+R`).exec(obj) : null;
      if (tu) {
        const cm = pdfInflate(objs.get(intDigitos(tu[1])) ?? '');
        if (cm !== null) fonts.set(nombre, pdfParseTounicode(cm));
      }
    }
  }
  return fonts;
}

/** Cadena literal PDF => bytes UTF-8 (resuelve escapes \n \( \\ y octales \123). */
const ESC: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\x08', f: '\x0C', '(': '(', ')': ')', '\\': '\\' };
function pdfDecLiteral(raw: string): string {
  let out = '', i = 0;
  const n = raw.length;
  const oct = (ch: string) => ch >= '0' && ch <= '7';
  while (i < n) {
    const c = raw[i];
    if (c === '\\' && i + 1 < n) {
      const nx = raw[i + 1];
      if (ESC[nx] !== undefined) { out += ESC[nx]; i += 2; continue; }
      if (oct(nx)) {
        let o = '';
        for (let k = 1; k <= 3 && i + k < n && oct(raw[i + k]); k++) o += raw[i + k];
        out += pdfWinansi(parseInt(o, 8)); i += 1 + o.length; continue;
      }
      i++; continue;                                                      // barra de continuación de línea
    }
    out += pdfWinansi(c.charCodeAt(0)); i++;
  }
  return out;
}

/** Cadena hexadecimal PDF => bytes UTF-8. Con CMap son CIDs de 2 bytes. */
function pdfDecHex(raw: string, cmap: CMap | null): string {
  let h = raw.replace(/[^0-9A-Fa-f]/g, '');
  if (h === '') return '';
  let out = '';
  if (cmap !== null) {
    if (h.length % 4) h = h.padEnd(Math.ceil(h.length / 4) * 4, '0');
    for (let k = 0; k < h.length; k += 4) out += cmap.get(hexdec(h.slice(k, k + 4))) ?? '';
  } else {
    if (h.length % 2) h += '0';
    for (let k = 0; k < h.length; k += 2) out += pdfWinansi(hexdec(h.slice(k, k + 2)));
  }
  return out;
}

/* ============================================================
   4. INTÉRPRETE: TEXTO CON COORDENADAS
   ============================================================ */

/** Content streams en orden de página. */
function pdfPageContents(objs: Map<string, string>): string[] {
  const refs: string[][] = [];
  const esPag = new RegExp(`\\/Type${S}*\\/Page[^s]`);
  const uno = new RegExp(`\\/Contents${S}+(\\d+)${S}+0${S}+R`);
  const lista = new RegExp(`\\/Contents${S}*\\[([\\s\\S]*?)\\]`);
  const ref = new RegExp(`(\\d+)${S}+0${S}+R`, 'g');
  for (const obj of objs.values()) {
    if (!esPag.test(obj)) continue;
    let m = uno.exec(obj);
    if (m) { refs.push([intDigitos(m[1])]); continue; }
    m = lista.exec(obj);
    if (m) {
      const mm = [...m[1].matchAll(ref)];
      if (mm.length) refs.push(mm.map((x) => intDigitos(x[1])));
    }
  }
  const paginas: string[] = [];
  for (const grupo of refs) {
    let buf = '';
    for (const num of grupo) buf += (pdfInflate(objs.get(num) ?? '') ?? '') + '\n';
    if (trim(buf) !== '') paginas.push(buf);
  }
  if (paginas.length) return paginas;
  for (const obj of objs.values()) {                                      // respaldo: cualquier stream con texto
    const c = pdfInflate(obj);
    if (c !== null && c.includes(' Tf')) paginas.push(c);
  }
  return paginas;
}

type Item = { p: number; x: number; y: number; t: string };
type Elem = [string, string | Tok[]];

/** Todos los fragmentos de texto: [{p: pág, x, y, t: texto}, …] */
function pdfTextItems(data: string): Item[] {
  const objs = pdfObjects(data);
  const fonts = pdfFonts(objs, data);
  const items: Item[] = [];
  pdfPageContents(objs).forEach((content, pag) => {
    const toks = pdfTokenize(content);
    let pila: Elem[] = []; let fuente: string | null = null;
    let tx = 0, ty = 0, lx = 0, ly = 0, leading = 0;
    let enArr = false; let arr: Tok[] = [];

    for (const [tipo, val] of toks) {
      if (tipo === 'arr_open') { enArr = true; arr = []; continue; }
      if (tipo === 'arr_close') { enArr = false; pila.push(['arr', arr]); continue; }
      if (enArr) { arr.push([tipo, val]); continue; }
      if (tipo !== 'op') { pila.push([tipo, val]); continue; }

      // últimos k operandos numéricos de la pila
      const nums = (k: number): number[] | null => {
        const v: number[] = [];
        for (const t of pila.slice(-k)) if (t[0] === 'num') v.push(floatPhp(t[1] as string));
        return v.length === k ? v : null;
      };
      let v: number[] | null;

      switch (val) {
        case 'BT':
          tx = ty = lx = ly = 0;
          break;
        case 'Tf':
          for (const t of [...pila].reverse()) if (t[0] === 'name') { fuente = t[1] as string; break; }
          break;
        case 'TL':
          if ((v = nums(1))) leading = v[0];
          break;
        case 'Tm':
          if ((v = nums(6))) { tx = lx = v[4]; ty = ly = v[5]; }
          break;
        case 'Td':
        case 'TD':
          if ((v = nums(2))) {
            lx += v[0]; ly += v[1];
            tx = lx; ty = ly;
            if (val === 'TD') leading = -v[1];
          }
          break;
        case 'T*':
          ly -= leading; tx = lx; ty = ly;
          break;
        case 'Tj':
        case 'TJ':
        case "'":
        case '"': {
          const cmap = (fuente !== null ? fonts.get(fuente) : undefined) ?? null;
          let txt = '';
          if (val === 'TJ') {
            for (const t of [...pila].reverse()) {
              if (t[0] !== 'arr') continue;
              for (const [et, ev] of t[1] as Tok[]) {
                if (et === 'str') txt += pdfDecLiteral(ev);
                else if (et === 'hex') txt += pdfDecHex(ev, cmap);
              }
              break;
            }
          } else {
            for (const t of [...pila].reverse()) {
              if (t[0] === 'str') { txt = pdfDecLiteral(t[1] as string); break; }
              if (t[0] === 'hex') { txt = pdfDecHex(t[1] as string, cmap); break; }
            }
          }
          if (val === "'" || val === '"') { ly -= leading; tx = lx; ty = ly; }
          // preg_replace(/u) da null si no es UTF-8 válido, y trim(null) = '': el fragmento se pierde
          const u = deUtf8(txt);
          const limpio = u === null ? '' : trim(u.replace(ESPACIOS_U, ' '));
          if (limpio !== '') items.push({ p: pag + 1, x: round(tx, 2), y: round(ty, 2), t: limpio });
          break;
        }
      }
      pila = [];
    }
  });
  return items;
}

/** (float) de un token numérico ([-+]?[0-9.]+): el prefijo que se entiende como número. */
function floatPhp(s: string): number {
  const m = /^[-+]?(\d+(\.\d*)?|\.\d+)/.exec(s);
  return m ? Number(m[0]) : 0;
}

type Fila = { p: number; y: number; c: Item[] };

/** Agrupa los fragmentos en filas por coordenada Y (tolerancia en puntos). */
function pdfRows(items: Item[], tol = 2.0): Fila[] {
  const porPag = new Map<number, Item[]>();
  for (const it of items) { if (!porPag.has(it.p)) porPag.set(it.p, []); porPag.get(it.p)!.push(it); }
  const pags = [...porPag.keys()].sort((a, b) => a - b);

  const porX = (a: Item, b: Item) => cmp(a.x, b.x);
  const filas: Fila[] = [];
  for (const pag of pags) {
    const lista = porPag.get(pag)!;
    lista.sort((a, b) => cmp(b.y, a.y) || cmp(a.x, b.x));
    let cur: Item[] = []; let cy: number | null = null;
    for (const it of lista) {
      if (cy !== null && Math.abs(it.y - cy) > tol) {
        cur.sort(porX);
        filas.push({ p: pag, y: cy, c: cur });
        cur = []; cy = null;
      }
      if (cy === null) cy = it.y;
      cur.push(it);
    }
    if (cur.length) {
      cur.sort(porX);
      filas.push({ p: pag, y: cy as number, c: cur });
    }
  }
  return filas;
}

/* ============================================================
   5. LECTURA DE CAMPOS POR ANCLAS DE ETIQUETA
   ============================================================ */

const SIN_ACENTO: Record<string, string> = {
  'á': 'a', 'é': 'e', 'í': 'i', 'ó': 'o', 'ú': 'u', 'ü': 'u', 'ñ': 'n',
  'Á': 'A', 'É': 'E', 'Í': 'I', 'Ó': 'O', 'Ú': 'U', 'Ü': 'U', 'Ñ': 'N',
};
/** Mayúsculas, sin acentos, sin puntuación, espacios colapsados. */
export function recNorm(s: string): string {
  s = s.replace(/[áéíóúüñÁÉÍÓÚÜÑ]/g, (c) => SIN_ACENTO[c]);
  s = s.replace(/[a-z]+/g, (x) => x.toUpperCase());                    // strtoupper: solo ASCII
  // La puntuación se BORRA (no se reemplaza por espacio) para que "C.U.I.L" quede "CUIL".
  s = s.replace(/[^A-Z0-9 ]+/gu, '');
  return trim(s.replace(new RegExp(`${S}+`, 'g'), ' '));
}

/** "$ 1.124.672,50" => 1124672.50 · null si la celda no es un importe. */
function recMoney(s: string): number | null {
  const m = /-?[\d][\d.]*(?:,\d+)?/.exec(s.split(' ').join(''));
  if (!m) return null;
  const n = m[0].split('.').join('').split(',').join('.');
  return /^-?\d+(\.\d*)?$/.test(n) ? Number(n) : null;
}
/** ¿La celda es sólo un importe (y no texto que contiene números)? */
const ES_MONEY = new RegExp(`^\\$?${S}*-?[\\d][\\d.]*(?:,\\d{1,2})?${S}*$`);
const recEsMoney = (s: string) => ES_MONEY.test(trim(s));

type Celda = { fila: number; i: number; x: number; y: number; t: string };

/** Todas las celdas de una página, con su fila. */
function recCeldas(filas: Fila[], pag: number): Celda[] {
  const out: Celda[] = [];
  filas.forEach((f, fi) => {
    if (f.p !== pag) return;
    f.c.forEach((c, ci) => out.push({ fila: fi, i: ci, x: c.x, y: f.y, t: c.t }));
  });
  return out;
}

/** Ocurrencias de una etiqueta (comparación normalizada exacta). */
function recLabels(filas: Fila[], pag: number, label: string): Celda[] {
  const n = recNorm(label);
  return recCeldas(filas, pag).filter((c) => recNorm(c.t) === n);
}

/** Importe en la MISMA fila que la etiqueta, a su derecha (la primera ocurrencia que lo tenga). */
function recSameRow(filas: Fila[], pag: number, label: string): number | null {
  for (const lab of recLabels(filas, pag, label)) {
    for (const c of filas[lab.fila].c) {
      if (c.x > lab.x && recEsMoney(c.t)) return recMoney(c.t);
    }
  }
  return null;
}

/** Valor en la fila de ABAJO: cada valor va a la etiqueta más cercana en X. */
function recBelow(filas: Fila[], pag: number, label: string): string | null {
  for (const lab of recLabels(filas, pag, label)) {
    const filaLab = filas[lab.fila];
    for (let j = lab.fila + 1; j < filas.length; j++) {                // primera fila siguiente de la misma página
      if (filas[j].p !== pag) break;
      const abajo = filas[j];
      if (filaLab.y - abajo.y > 22) break;                              // demasiado lejos: no es la fila de valores
      let mejor: string | null = null; let mejorD = Infinity;
      for (const c of abajo.c) {
        const d = Math.abs(c.x - lab.x);
        // el valor debe estar más cerca de ESTA etiqueta que de cualquier otra
        let propio = true;
        for (const otra of filaLab.c) {
          if (otra.x === lab.x) continue;
          if (Math.abs(c.x - otra.x) < d) { propio = false; break; }
        }
        if (propio && d < mejorD) { mejor = c.t; mejorD = d; }
      }
      if (mejor !== null) return mejor;
      break;
    }
  }
  return null;
}

/** Celda que empieza con un rótulo y trae el importe pegado ("Remunerativo:  $ 815.683,46"). */
function recInline(filas: Fila[], pag: number, rotulo: string): number | null {
  const min = (x: string) => x.replace(/[A-Z]+/g, (y) => y.toLowerCase());   // stripos: solo ASCII
  for (const c of recCeldas(filas, pag)) {
    if (min(c.t.slice(0, rotulo.length)) !== min(rotulo)) continue;
    const v = recMoney(c.t.slice(rotulo.length));
    if (v !== null) return v;
  }
  return null;
}

/** Bloque "Detalle de la composición salarial": la parte que paga el EMPLEADOR de cada "Total costo X". */
const MAPA_DESGLOSE: [string, string][] = [
  ['SINDICAL', 'c_sindical'],
  ['INSSJP', 'c_inssjp'],
  ['OBRA SOCIAL', 'c_obra_social'],
  ['SEG SOCIAL', 'c_seg_social'],
  ['SEGURIDAD SOCIAL', 'c_seg_social'],
  ['SVCO', 'c_svco'],
  ['CAMARAS', 'c_camaras'],
  ['OTROS', 'c_otros'],
  ['ART', 'c_art'],
];
function recDesglose(filas: Fila[], pag: number): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const anc of recCeldas(filas, pag)) {
    const n = recNorm(anc.t);
    if (!n.startsWith('TOTAL COSTO')) continue;
    const resto = trim(n.slice('TOTAL COSTO'.length));
    let campo: string | null = null;
    for (const [clave, c] of MAPA_DESGLOSE) if (resto.includes(clave)) { campo = c; break; }
    if (campo === null || (out[campo] !== undefined && out[campo] !== null)) continue;

    // bajar buscando la línea "Empleador" de esta misma columna
    buscar: for (let j = anc.fila + 1; j < filas.length; j++) {
      if (filas[j].p !== pag) break;
      if (anc.y - filas[j].y > 30) break;
      const celdas = filas[j].c;
      for (let k = 0; k < celdas.length; k++) {
        const c = celdas[k];
        if (recNorm(c.t) !== 'EMPLEADOR' || Math.abs(c.x - anc.x) > 15) continue;
        const sig = celdas[k + 1] ?? null;
        if (sig && recEsMoney(sig.t)) out[campo] = recMoney(sig.t);
        break buscar;
      }
    }
  }
  return out;
}

const MESES = ['ENERO', 'FEBRERO', 'MARZO', 'ABRIL', 'MAYO', 'JUNIO', 'JULIO', 'AGOSTO', 'SEPTIEMBRE', 'OCTUBRE', 'NOVIEMBRE', 'DICIEMBRE'];
/** "JULIO 2026" => {mes: 6, anio: 2026} (mes 0-11). null si no se entiende. */
function recPeriodo(txt: string | null): { mes: number; anio: number } | null {
  if (empty(txt)) return null;
  const n = recNorm(txt as string);
  for (let i = 0; i < MESES.length; i++) {
    const a = /(20\d{2})/.exec(n);
    if (n.includes(MESES[i]) && a) return { mes: i, anio: Number(a[1]) };
  }
  const a = /(20\d{2})/.exec(n);
  if (n.includes('SETIEMBRE') && a) return { mes: 8, anio: Number(a[1]) };
  return null;
}

/** "01/04/2026" => "2026-04-01". '' si no matchea. */
function recFecha(txt: string | null): string {
  const m = empty(txt) ? null : /(\d{2})\/(\d{2})\/(\d{4})/.exec(txt as string);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}

/* ============================================================
   6. ENTRADA PÚBLICA
   ============================================================ */

const C_DESGLOSE = ['c_seg_social', 'c_obra_social', 'c_inssjp', 'c_svco', 'c_sindical', 'c_art', 'c_camaras', 'c_otros'];
export type ReciboPdf = Record<string, any>;   // eslint-disable-line @typescript-eslint/no-explicit-any

/** Lee un PDF de recibos (uno o varios empleados, uno por página). */
export function reciboPdfParse(archivo: Buffer): { ok: boolean; recibos: ReciboPdf[]; error: string } {
  const mal = (error: string) => ({ ok: false, recibos: [], error });
  if (archivo.length === 0) return mal('archivo_vacio');
  if (archivo.length > RECIBO_PDF_MAX_BYTES) return mal('archivo_muy_grande');
  const bytes = archivo.toString('latin1');
  if (!bytes.startsWith('%PDF')) return mal('no_es_pdf');
  if (bytes.includes('/Encrypt')) return mal('pdf_protegido');

  const items = pdfTextItems(bytes);
  if (!items.length) return mal('sin_texto');
  const filas = pdfRows(items);

  const recibos: ReciboPdf[] = [];
  for (const pag of [...new Set(filas.map((f) => f.p))]) {
    const nombre = recBelow(filas, pag, 'APELLIDO Y NOMBRE');
    if (empty(nombre)) continue;                                        // la página no es un recibo

    let per = recPeriodo(recBelow(filas, pag, 'PERIODO DE PAGO'));
    if (per === null) {                                                 // respaldo: encabezado MES / AÑO
      const mm = Number(intDigitos((recBelow(filas, pag, 'MES') ?? '').replace(/\D/g, '')));
      const aa = Number(intDigitos((recBelow(filas, pag, 'ANO') ?? '').replace(/\D/g, '')));
      if (mm >= 1 && mm <= 12 && aa > 2000) per = { mes: mm - 1, anio: aa };
    }

    const bruto = recSameRow(filas, pag, 'SUELDO BRUTO');
    const neto = recSameRow(filas, pag, 'SUELDO NETO');
    const contrib = recSameRow(filas, pag, 'SUB TOTAL CONTRIBUCIONES EMPLEADOR');
    const costo = recSameRow(filas, pag, 'COSTO TOTAL EMPLEADOR');
    const desg = recDesglose(filas, pag);

    const r: ReciboPdf = {
      pagina: pag,
      nombre_pdf: nombre,
      cuil: recBelow(filas, pag, 'CUIL') ?? '',
      legajo: recBelow(filas, pag, 'N LEGAJO') ?? '',
      categoria: recBelow(filas, pag, 'CATEGORIA LABORAL') ?? '',
      modalidad: trim((recBelow(filas, pag, 'MODALIDAD DE CONTRATACION') ?? '').replace(/[ .]+$/, '')),
      obra_social: recBelow(filas, pag, 'OBRA SOCIAL') ?? '',
      periodo_dev: recBelow(filas, pag, 'PERIODO') ?? '',
      ingreso: recFecha(recBelow(filas, pag, 'FECHA INGRESO')),
      anio: per?.anio ?? 0,
      mes: per?.mes ?? -1,
      bruto: bruto ?? 0,
      neto: neto ?? 0,
      contrib: contrib ?? 0,
      costo_total: costo ?? 0,
      remunerativo: recInline(filas, pag, 'Remunerativo') ?? 0,
      no_remun: recInline(filas, pag, 'No Remunerativo') ?? 0,
      desc_trab: recInline(filas, pag, 'Descuentos') ?? 0,
    };
    for (const c of C_DESGLOSE) r[c] = desg[c] ?? 0;

    // Chequeos de coherencia: se muestran al revisar, no bloquean.
    const avisos: string[] = [];
    if (r.mes < 0) avisos.push('No se pudo leer el período de pago.');
    if (!bruto) avisos.push('No se pudo leer el sueldo bruto.');
    if (!neto) avisos.push('No se pudo leer el sueldo neto.');
    if (!costo) avisos.push('No se pudo leer el costo total empleador.');
    if (bruto && contrib && costo && Math.abs((bruto + contrib) - costo) > 1)
      avisos.push('El costo total no coincide con bruto + contribuciones.');
    let sumaDesg = 0;
    for (const c of C_DESGLOSE) sumaDesg += r[c];
    if (contrib && Math.abs(sumaDesg - contrib) > 1)
      avisos.push('El desglose por organismo no suma el total de contribuciones.');
    r.avisos = avisos;

    recibos.push(r);
  }

  if (!recibos.length) return mal('sin_recibos');
  return { ok: true, recibos, error: '' };
}
