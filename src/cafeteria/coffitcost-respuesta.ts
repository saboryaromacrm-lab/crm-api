/**
 * LO QUE CONTESTA COFFITCOST (15/12/2026, pedido del dueño: «una sección de
 * ingredientes rechazados, los que se mandaron pero por algún motivo no
 * actualizaron el precio»).
 *
 * Cada envío vuelve con `{success, data: {recibidos, actualizados, sin_cambios,
 * mas_viejos, no_encontrados, ambiguos, unidad_incompatible, invalidos}}`.
 * `actualizados` y `sin_cambios` están bien; todo lo demás es un RECHAZO: el
 * costo llegó y no se usó. Los renglones pueden venir como texto (el nombre) o
 * como objeto (`{nombre, unidad_enviada, unidad_ingrediente}`), así que se lee
 * cualquiera de las dos formas. Una lista que no conocemos también cuenta como
 * rechazo («otro»), para que nada quede escondido.
 */

export type MotivoRechazo = 'no_encontrados' | 'ambiguos' | 'unidad_incompatible' | 'mas_viejos' | 'invalidos' | 'otro';

export type Rechazo = { nombre: string; motivo: MotivoRechazo; clave: string; detalle: string; datos: Record<string, unknown> };
export type Actualizado = { nombre: string; unidad: string; costoAnterior: number | null; costoNuevo: number | null };

export type RespuestaLeida =
  | { ok: true; recibidos: number | null; actualizados: Actualizado[]; sinCambios: number; sinCambiosNombres: string[]; rechazados: Rechazo[] }
  | { ok: false; motivo: 'vacia' | 'cortada' | 'sin-datos' };

const CONOCIDOS: Record<string, MotivoRechazo> = {
  no_encontrados: 'no_encontrados', ambiguos: 'ambiguos', unidad_incompatible: 'unidad_incompatible',
  mas_viejos: 'mas_viejos', invalidos: 'invalidos',
};
const BIEN = new Set(['actualizados', 'sin_cambios']);

const num = (v: unknown) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

function nombreDe(x: unknown): string {
  if (typeof x === 'string') return x.trim();
  if (x && typeof x === 'object') {
    const o = x as Record<string, unknown>;
    return String(o.nombre ?? o.ingrediente ?? o.name ?? '').trim();
  }
  return String(x ?? '').trim();
}

/** Lo que vino además del nombre, en una línea («unidad_enviada: u · unidad_ingrediente: g»). */
function detalleDe(x: unknown): { detalle: string; datos: Record<string, unknown> } {
  if (!x || typeof x !== 'object') return { detalle: '', datos: {} };
  const datos: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(x as Record<string, unknown>)) {
    if (k === 'nombre' || k === 'ingrediente' || k === 'name') continue;
    datos[k] = v;
  }
  const detalle = Object.entries(datos)
    .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join(' · ');
  return { detalle, datos };
}

export function leerRespuesta(texto: string | null | undefined): RespuestaLeida {
  const t = String(texto ?? '').trim();
  if (!t) return { ok: false, motivo: 'vacia' };
  let j: unknown;
  /* Hasta el 15/12/2026 se guardaban solo 2000 caracteres: las respuestas largas quedaron cortadas. */
  try { j = JSON.parse(t); } catch { return { ok: false, motivo: 'cortada' }; }
  const d = (j as { data?: unknown })?.data;
  if (!d || typeof d !== 'object') return { ok: false, motivo: 'sin-datos' };
  const data = d as Record<string, unknown>;
  const actualizados: Actualizado[] = (Array.isArray(data.actualizados) ? data.actualizados : []).map((x) => {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    return { nombre: nombreDe(x), unidad: String(o.unidad ?? ''), costoAnterior: num(o.costo_anterior), costoNuevo: num(o.costo_nuevo) };
  });
  const rechazados: Rechazo[] = [];
  for (const [clave, lista] of Object.entries(data)) {
    if (BIEN.has(clave) || !Array.isArray(lista)) continue;
    const motivo = CONOCIDOS[clave] ?? 'otro';
    for (const x of lista) {
      const nombre = nombreDe(x);
      if (!nombre) continue;
      rechazados.push({ nombre, motivo, clave, ...detalleDe(x) });
    }
  }
  /* Los nombres (22/12/2026): con ellos cada fila de la lista dice «ya estaba igual». */
  const sinCambiosNombres = (Array.isArray(data.sin_cambios) ? data.sin_cambios : []).map(nombreDe).filter(Boolean);
  return {
    ok: true,
    recibidos: num(data.recibidos),
    actualizados,
    sinCambios: Array.isArray(data.sin_cambios) ? data.sin_cambios.length : 0,
    sinCambiosNombres,
    rechazados,
  };
}

export type IngredienteCoffitcost = { id: number | null; nombre: string; unidad: string; costo: number | null };

/** La lista de `GET /api/public/ingredientes` (suelta o dentro de `data`); el costo de allá viene como texto. */
export function leerIngredientes(json: unknown): IngredienteCoffitcost[] {
  const data = Array.isArray(json) ? json : (json as { data?: unknown } | null)?.data;
  return (Array.isArray(data) ? data : [])
    .map((x) => ({ id: num(x?.id), nombre: nombreDe(x), unidad: String(x?.unidad ?? '').toLowerCase(), costo: num(x?.costo) }))
    .filter((x) => x.nombre);
}
