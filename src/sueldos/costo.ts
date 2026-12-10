/**
 * SUELDOS PARA EL RESTO DEL ERP (Resultados y «Dónde está mi plata»), sacados del motor: las cuentas de la pantalla
 * de Sueldos copiadas tal cual (motor.ts). El costo, desde COSTO_DESDE: el primer mes que el ERP vendió
 * (lo de antes sigue como estaba: la planilla de empleados de Resultados o lo cargado en el rubro de sueldos). La
 * deuda, desde INICIO: el primer mes que se paga desde la caja del ERP (los de antes se pagaron con la app).
 *
 *  · Costo del mes (Resultados): el «Costo total» de Sueldos › Resumen, persona por persona: lo que cobra (en negro
 *    + el neto del recibo), las cargas del recibo y la parte del aguinaldo de ese mes (la asignada en 🎁 Aguinaldo
 *    repartida por los días trabajados o, sin asignar, 1/12 estimado). Los meses cerrados, por la foto del cierre;
 *    los pagos sueltos (a gente que no es empleado), sin local. Cada persona va a la sucursal de su local de Sueldos
 *    al final del mes; sin local o con un local que no es una sucursal, se reparte por ventas.
 *  · Deuda (Dónde está mi plata): de cada mes terminado desde INICIO, lo de «A pagar» (lo que va en efectivo) menos
 *    lo pagado desde la caja (egreso «Sueldos» con la persona y el mes), salvo el sobre tildado a mano en la app
 *    antes del traspaso; y del aguinaldo, lo que falta pagar de cada semestre (Sueldos ›
 *    🎁 Aguinaldo: lo asignado menos lo pagado, y lo estimado de quien no tiene nada asignado).
 */
import type { Pool, PoolClient } from 'pg';
import { Db } from './db';
import { leerTodo } from './datos';
import { crearMotor } from './motor';
import { conLaCaja } from './servidor/acciones_erp';
import { traerAdelantosDeLaCaja } from './adelantos_caja';

/** El primer mes que se paga desde la caja del ERP ('AAAA-MM'): de acá en adelante se cuenta lo que se les debe. */
export const INICIO = '2026-12';
/**
 * El primer mes que Resultados toma de Sueldos ('AAAA-MM'): octubre 2026, el primero que vendió el ERP (arrancó el
 * 1/10). Auditoría del 10/12/2026: con diciembre, octubre y noviembre quedaban sin sueldos en Resultados (la planilla
 * de empleados y el rubro estaban vacíos) y el aguinaldo de esos meses no llegaba nunca. Septiembre no: Sueldos lo
 * liquidó, pero sus ventas no están en el ERP, y sus sueldos solos lo mostraban como una pérdida de $16 M sin ventas.
 */
export const COSTO_DESDE = '2026-10';

const norm = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const sumarMes = (mes: string, n: number) => { const d = new Date(Number(mes.slice(0, 4)), Number(mes.slice(5, 7)) - 1 + n, 1); return iso(d).slice(0, 7); };

/** Los locales de Sueldos con su sucursal: `elegida` (Sueldos › Locales y sucursales) o, si no se eligió, la que se
 *  llama igual (`igual`). Sin ninguna, su sueldo se reparte por ventas. */
export async function localesYSucursales(c: Pick<PoolClient, 'query'>) {
  const locales = await c.query('select id, nombre, activo, sucursal_id from sue_locales order by orden, id');
  const sucursales = (await c.query('select id, nombre, activa from sucursales order by id')).rows.map((s: any) => ({ id: Number(s.id), nombre: String(s.nombre), activa: !!s.activa }));
  const porNombre = new Map(sucursales.map((s) => [norm(s.nombre), s.id]));
  return {
    sucursales,
    locales: locales.rows.map((l: any) => ({ id: Number(l.id), nombre: String(l.nombre), activo: Number(l.activo) === 1,
      elegida: l.sucursal_id != null ? Number(l.sucursal_id) : null, igual: porNombre.get(norm(l.nombre)) ?? null })),
  };
}

async function sucursalesDeLocales(c: PoolClient): Promise<Map<number, number | null>> {
  return new Map((await localesYSucursales(c)).locales.map((l) => [l.id, l.elegida ?? l.igual]));
}

/** Todos los datos de Sueldos, como los recibe la pantalla. */
async function datosSueldos(c: Pool | PoolClient) {
  const db = new Db(c);
  return JSON.parse(JSON.stringify(await conLaCaja(db, await leerTodo(db))));
}

/** Un motor con esos datos. `hoy` 'AAAA-MM-DD'. */
function motorDe(d: unknown, hoy: string) {
  const m = crearMotor(new Date(Number(hoy.slice(0, 4)), Number(hoy.slice(5, 7)) - 1, Number(hoy.slice(8, 10))));
  m.cargar(d);
  return m;
}

const motorCon = async (c: Pool | PoolClient, hoy: string) => motorDe(await datosSueldos(c), hoy);

/** `real`: el importe ya es lo de hasta hoy (pagos sueltos, libres y refuerzos: lo cargado), no se toma por días. */
export type SueldoPersona = { clave: string; nombre: string; sucursalId: number | null; importe: number; real: boolean };
/** `estimados`: mixtos y en blanco sin el recibo del mes, contados con su último recibo; `sinRecibo`: los que nunca tuvieron uno (cuentan $0). */
export type SueldosMes = { personas: SueldoPersona[]; sinRecibo: string[]; estimados: string[] };

/**
 * El costo de sueldos de cada mes pedido desde COSTO_DESDE ('AAAA-MM' → personas con su sucursal). Los meses de antes no
 * vienen. El mes en curso va ENTERO (como lo va a liquidar Sueldos con lo cargado hoy): Resultados lo toma por los
 * días que pasaron, como hacía con la planilla, salvo lo que ya es de hasta hoy (`real`). A quien le falta el recibo
 * de un mes sin cerrar (mixtos y en blanco) se le estima con su último recibo: el mismo neto y costo en ese mes, y
 * el resto (acuerdo, horas, adelantos) como lo liquida Sueldos. Cuando se carga el recibo, cuenta el real.
 */
export async function costoSueldos(c: PoolClient, meses: string[], hoy: string): Promise<Map<string, SueldosMes>> {
  const out = new Map<string, SueldosMes>();
  const pedidos = meses.filter((m) => m >= COSTO_DESDE);
  if (!pedidos.length) return out;
  // Para el motor un mes terminó cuando su «hoy» ya está en el mes siguiente: con el día 1 del mes siguiente al
  // último pedido, todos van enteros. Los meses ya terminados dan lo mismo con cualquier «hoy» posterior.
  const despues = `${sumarMes(pedidos.reduce((a, b) => (b > a ? b : a)), 1)}-01`;
  const fecha = despues > hoy ? despues : hoy;
  const datos = await datosSueldos(c);
  let motor = motorDe(datos, fecha);
  if (!motor.empleados.length) return out;            // Sueldos sin fichas (antes de importar): sigue como antes
  const prestados: any[] = [];
  for (const mes of pedidos) {
    const anio = Number(mes.slice(0, 4)), m0 = Number(mes.slice(5, 7)) - 1;
    if (motor.cierreDe(anio, m0)) continue;
    for (const emp of motor.empleados) {
      const q = motor.cuadroMes(emp, anio, m0);
      if (!q.faltaRecibo || !q.c.cuenta) continue;
      const ultimo = datos.recibos.filter((r: any) => r.empId === emp.id && r.anio * 12 + r.mes < anio * 12 + m0)
        .sort((a: any, b: any) => b.anio * 12 + b.mes - (a.anio * 12 + a.mes))[0];
      if (ultimo) prestados.push({ ...ultimo, anio, mes: m0 });
    }
  }
  if (prestados.length) motor = motorDe({ ...datos, recibos: [...datos.recibos, ...prestados] }, fecha);
  const estimado = new Set(prestados.map((r) => `${r.empId}-${r.anio}-${r.mes}`));
  const sucDeLocal = await sucursalesDeLocales(c);
  for (const mes of pedidos) {
    const anio = Number(mes.slice(0, 4)), m0 = Number(mes.slice(5, 7)) - 1;
    const fin = iso(new Date(anio, m0 + 1, 0));
    const personas: SueldoPersona[] = [], sinRecibo: string[] = [], estimados: string[] = [];
    let deEllos = 0;
    for (const emp of motor.empleados) {
      const q = motor.cuadroMes(emp, anio, m0);
      if (q.faltaRecibo && !motor.cierreDe(anio, m0)) { if (q.c.cuenta) sinRecibo.push(emp.nombre); continue; }
      if (estimado.has(`${emp.id}-${anio}-${m0}`)) estimados.push(emp.nombre);
      const costo = motor.totalesMes(anio, m0, [emp], false).costo;
      if (Math.abs(costo) < 0.005) continue;
      const local = motor.localDeEmp(emp.id, fin);
      personas.push({ clave: `s${emp.id}`, nombre: emp.nombre, sucursalId: local ? sucDeLocal.get(local) ?? null : null, importe: costo,
        real: emp.tipo === 'libre' || emp.tipo === 'refuerzo' });
      deEllos += costo;
    }
    // Lo que no es de ninguna ficha de hoy: los pagos sueltos y, en un mes cerrado, quien ya no tiene ficha
    const resto = motor.totalesMes(anio, m0, null, true).costo - deEllos;
    if (Math.abs(resto) >= 0.005) personas.push({ clave: 's0', nombre: 'Pagos sueltos y fichas borradas', sucursalId: null, importe: resto, real: true });
    out.set(mes, { personas, sinRecibo, estimados });
  }
  return out;
}

/**
 * Lo que se les debe hoy a los empleados (pesos), persona por persona. `hoy` 'AAAA-MM-DD'.
 * Lo pagado de más un mes se descuenta de lo que se le debe a ESA persona de otro mes (nunca de otra). Los meses
 * terminados de quien no tiene el recibo o el sueldo cargado van en `sinLiquidar`: no se sabe cuánto se le debe.
 */
export async function deudaSueldos(c: Pool | PoolClient, hoy: string) {
  // Los adelantos de la caja entran solos (adelantos_caja.ts): sin ellos, lo que se les debe sale de más
  const adelantosSinEntrar = 'release' in c ? [] : await traerAdelantosDeLaCaja(c as Pool, hoy)
    .catch((e) => { console.error('Sueldos: no se pudieron traer los adelantos de la caja', e); return []; });
  const motor = await motorCon(c, hoy);
  const porPersona = new Map<number, { nombre: string; sueldo: number; aguinaldo: number }>();
  const de = (e: { id: number; nombre: string }) => {
    if (!porPersona.has(e.id)) porPersona.set(e.id, { nombre: e.nombre, sueldo: 0, aguinaldo: 0 });
    return porPersona.get(e.id)!;
  };
  const sinLiquidar: { mes: string; nombre: string }[] = [];
  for (let mes = INICIO; mes < hoy.slice(0, 7); mes = sumarMes(mes, 1)) {
    const anio = Number(mes.slice(0, 4)), m0 = Number(mes.slice(5, 7)) - 1;
    const tildados: Set<number> = motor.apLeer(anio, m0);
    const r = motor.resumenAPagar(anio, m0);
    for (const f of r.filas) if (!tildados.has(f.emp.id)) de(f.emp).sueldo += f.total - motor.apPagado(f, anio, m0);
    for (const e of [...r.faltan, ...r.sinSueldo]) sinLiquidar.push({ mes, nombre: e.nombre });
  }
  for (let anio = Number(INICIO.slice(0, 4)); anio <= Number(hoy.slice(0, 4)); anio++)
    for (const emp of motor.empleados) for (const s of motor.aguiDeudas(anio, [emp])) if (s.falta > 0) de(emp).aguinaldo += s.falta;
  const personas = [...porPersona.values()]
    .map((p) => ({ nombre: p.nombre, sueldo: Math.max(0, Math.round(p.sueldo)), aguinaldo: Math.round(p.aguinaldo) }))
    .map((p) => ({ ...p, total: p.sueldo + p.aguinaldo }))
    .filter((p) => p.total >= 1)
    .sort((a, b) => b.total - a.total || a.nombre.localeCompare(b.nombre));
  const sueldos = personas.reduce((t, p) => t + p.sueldo, 0), aguinaldos = personas.reduce((t, p) => t + p.aguinaldo, 0);
  return { personas, sinLiquidar, adelantosSinEntrar, sueldos, aguinaldos, total: sueldos + aguinaldos };
}
