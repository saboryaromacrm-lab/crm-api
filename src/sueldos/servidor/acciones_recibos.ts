// Acciones de api.php: recibos (importar del PDF, guardar, borrar) y sus funciones (recibo_problema, recibo_tokens,
// emparejar_empleado, texto_upload, texto_pdf). Copia línea por línea.
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Ctx } from './base';
import { RECIBO_NUM, RECIBO_TXT } from '../datos';
import { floatval, intval, isNumeric, mbSubstr, round, strval, trim } from './php';
import { recNorm, reciboPdfParse } from './recibo_pdf';

const MES_CERRADO = { error: 'mes_cerrado', detalle: 'Ese mes está cerrado. Para cambiarlo, reabrilo desde la Liq. mensual.' };

/** Recibo coherente: nada negativo, neto ≤ bruto, costo ≥ bruto. '' o el motivo. */
function reciboProblema(b: Record<string, any>): string {
  for (const c of RECIBO_NUM) if (b[c] !== undefined && b[c] !== null && b[c] !== '' && (!isNumeric(b[c]) || floatval(b[c]) < 0)) return 'Hay un importe negativo o que no se entiende en el recibo.';
  const neto = floatval(b.neto ?? 0), bruto = floatval(b.bruto ?? 0), costo = floatval(b.costo_total ?? 0);
  if (!(neto > 0)) return 'Falta el neto del recibo.';
  if (bruto > 0 && neto > bruto + 0.5) return 'El neto no puede ser mayor que el bruto: revisá si están al revés.';
  if (costo > 0 && bruto > 0 && costo + 0.5 < bruto) return 'El costo total no puede ser menor que el bruto: revisá los importes.';
  return '';
}

/** Palabras significativas de un nombre, para comparar. */
const STOP = ['DE', 'DEL', 'LA', 'LAS', 'LOS', 'EL', 'Y'];
const reciboTokens = (s: string) => [...new Set(recNorm(s).split(' ').filter((w) => w.length >= 3 && !STOP.includes(w)))];

/** Empareja el nombre del recibo con un empleado cargado. Ante empate no arriesga: 0 y que elija la persona. */
export function emparejarEmpleado(nombrePdf: string, empleados: Record<string, any>[]): { id: number; confianza: string } {
  const pdfT = reciboTokens(nombrePdf);
  if (!pdfT.length) return { id: 0, confianza: 'ninguna' };

  let mejor: Record<string, any> | null = null; let punt = 0; let totalMejor = 0; let empate = false;
  for (const e of empleados) {
    const empT = reciboTokens(strval(e.nombre));
    if (!empT.length) continue;
    const hit = empT.filter((w) => pdfT.includes(w)).length;
    if (hit === 0) continue;
    if (hit > punt) { punt = hit; mejor = e; totalMejor = empT.length; empate = false; }
    else if (hit === punt) { empate = true; }
  }
  if (mejor === null || empate) return { id: 0, confianza: 'ninguna' };
  // "alta" solo si coincidieron TODAS las palabras del nombre cargado y son al menos dos
  const alta = punt >= totalMejor && punt >= 2;
  return { id: intval(mejor.id), confianza: alta ? 'alta' : 'baja' };
}

/** Mensaje claro para los errores de subida (los UPLOAD_ERR_* de PHP). */
function textoUpload(err: number): string {
  switch (err) {
    case 1: case 2: return 'El archivo pesa más de lo que permite el servidor.';
    case 3: return 'La subida se cortó por la mitad. Probá de nuevo.';
    case 4: return 'No llegó ningún archivo.';
    case 6: case 7: return 'El servidor no pudo guardar el archivo temporal.';
    default: return 'No se pudo subir el archivo.';
  }
}

/** Errores del lector de PDF, en castellano. */
const TEXTO_PDF: Record<string, string> = {
  archivo_vacio: 'El archivo llegó vacío.',
  archivo_muy_grande: 'El PDF supera los 20 MB.',
  no_es_pdf: 'El archivo no es un PDF.',
  pdf_protegido: 'El PDF está protegido con contraseña.',
  sin_zlib: 'El servidor no tiene zlib y no puede leer PDFs.',
  sin_texto: 'El PDF no tiene texto legible (¿es un escaneo o una foto?).',
  sin_recibos: 'No se encontró ningún recibo en el PDF.',
};
const textoPdf = (cod: string) => (Object.prototype.hasOwnProperty.call(TEXTO_PDF, cod) ? TEXTO_PDF[cod] : 'No se pudo leer el PDF.');

export const ACCIONES_RECIBOS: Record<string, (ctx: Ctx) => Promise<void>> = {
  /* ---- Importar recibos desde un PDF (NO guarda: devuelve para revisar) ---- */
  import_recibo: async (ctx: Ctx) => {
    const arch = ctx.p.archivo;
    const err = arch ? (arch.error ?? 0) : 4;                           // sin archivo = UPLOAD_ERR_NO_FILE
    if (!arch || err !== 0) ctx.out({ error: 'subida', detalle: textoUpload(intval(err)) });
    const res = reciboPdfParse(arch.bytes);
    if (!res.ok) ctx.out({ error: res.error, detalle: textoPdf(res.error) });

    // El PDF no se guarda en el servidor: solo se extraen los datos.
    const empleados = await ctx.db.filas('SELECT id, nombre FROM sue_empleados WHERE activo = 1 ORDER BY nombre');
    const yaHay = new Set<string>();
    for (const r of await ctx.db.filas('SELECT emp_id, anio, mes FROM sue_recibos')) yaHay.add(`${r.emp_id}|${r.anio}|${r.mes}`);

    const lista = res.recibos.map((r) => {
      const m = emparejarEmpleado(r.nombre_pdf, empleados);
      return { ...r, empIdSugerido: m.id, confianza: m.confianza, yaExiste: m.id > 0 && yaHay.has(`${m.id}|${r.anio}|${r.mes}`) };
    });
    ctx.out({ ok: true, recibos: lista });
  },

  /* ---- Guardar un recibo (confirmación del import o carga manual) ---- */
  save_recibo: async (ctx: Ctx) => {
    const b = ctx.body();
    const emp = intval(b.empId ?? 0);
    const anio = intval(b.anio ?? 0);
    const mes = intval(b.mes ?? -1);
    if (emp <= 0) ctx.out({ error: 'falta_empleado' });
    if (anio < 2000 || anio > 2100) ctx.out({ error: 'anio_invalido' });
    if (mes < 0 || mes > 11) ctx.out({ error: 'mes_invalido' });
    if (await ctx.mesCerrado(anio, mes)) ctx.out(MES_CERRADO);

    if (!intval(await ctx.db.columna('SELECT COUNT(*) FROM sue_empleados WHERE id = ?', emp))) ctx.out({ error: 'empleado_inexistente' });
    const rp = reciboProblema(b);
    if (rp !== '') ctx.out({ error: 'recibo_invalido', detalle: rp });

    const cols = ['emp_id', 'anio', 'mes', 'origen', ...Object.keys(RECIBO_TXT), ...RECIBO_NUM];
    const vals: unknown[] = [emp, anio, mes, (b.origen ?? '') === 'pdf' ? 'pdf' : 'manual'];
    for (const [campo, max] of Object.entries(RECIBO_TXT)) vals.push(mbSubstr(trim(strval(b[campo] ?? '')), 0, max));
    for (const campo of RECIBO_NUM) vals.push(round(floatval(b[campo] ?? 0), 2));

    const ph = cols.map(() => '?').join(',');
    const upd = cols.slice(3).map((c) => `${c} = EXCLUDED.${c}`).join(', ');
    await ctx.db.ejecutar(`INSERT INTO sue_recibos (${cols.join(',')}) VALUES (${ph})
                          ON CONFLICT (emp_id, anio, mes) DO UPDATE SET ${upd}`, ...vals);
    ctx.out({ ok: true });
  },

  /* ---- Eliminar un recibo ---- */
  delete_recibo: async (ctx: Ctx) => {
    const id = intval(ctx.body().id ?? 0);
    const row = await ctx.db.fila('SELECT emp_id AS "empId", anio, mes, neto FROM sue_recibos WHERE id = ?', id);
    if (row) {
      if (await ctx.mesCerrado(intval(row.anio), intval(row.mes))) ctx.out(MES_CERRADO);
      // la fila tal cual la da PDO: enteros como número y el DECIMAL como texto ("410100.00")
      ctx.logExtra = { empId: intval(row.empId), borrado: { empId: intval(row.empId), anio: intval(row.anio), mes: intval(row.mes), neto: Number(row.neto).toFixed(2) } };
    }
    await ctx.db.ejecutar('DELETE FROM sue_recibos WHERE id = ?', id);
    ctx.out({ ok: true });
  },
};
