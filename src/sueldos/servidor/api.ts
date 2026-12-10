/**
 * api.php de la app de sueldos: el preámbulo (permisos por acción, versión de la pantalla), 'list' con
 * filtrar_para_usuario, lo que queda en el registro de cambios (ACCIONES_LOG) y el reparto de las acciones, que viven
 * por tema en acciones_*.ts (cada una copia su `case` de api.php).
 * Las que en el ERP son otras (usuarios, usuario_guardar, usuario_borrar, erp_adelantos) y lo que el ERP suma a
 * save_empleado / delete_empleado (el personal de la caja) están en acciones_erp.ts. erp_clave y exportar no van.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { Ctx, Respuesta, SECCIONES, errorInterno, nivelDe, type Usuario } from './base';
import { leerTodo } from '../datos';
import { ACCIONES_FICHAS } from './acciones_fichas';
import { ACCIONES_AGUINALDO } from './acciones_aguinaldo';
import { ACCIONES_FERIADOS } from './acciones_feriados';
import { ACCIONES_RECIBOS } from './acciones_recibos';
import { ACCIONES_ERP, PERMISO_ERP, conLaCaja, conPersonalErp } from './acciones_erp';
import { hoyAR } from './php';
import { traerAdelantosDeLaCaja } from '../adelantos_caja';

export type Accion = (ctx: Ctx) => Promise<void>;

/** Qué sección y nivel pide cada acción (alcanza con UNA). null = cualquiera logueado; 'dueno' = solo el dueño.
 *  Una acción que no esté acá es solo del dueño: nada nuevo queda abierto por olvido. */
export const PERMISO_ACCION: Record<string, null | 'dueno' | [string, number][]> = {
  ...PERMISO_ERP,
  list: null,
  save_empleado: [['empleados', 2]],
  delete_empleado: [['empleados', 2]],
  save_mov: [['liquidacion', 2]],
  save_mov_sem: [['semanal', 2]],
  save_adelantos: [['adelantos', 2]],
  delete_adelanto: [['adelantos', 2]],
  agui_guardar: [['aguinaldo', 2]],
  agui_pagar: [['aguinaldo', 2]],
  agui_anular: [['aguinaldo', 2]],
  agui_recibo_guardar: [['aguinaldo', 2]],
  agui_recibo_borrar: [['aguinaldo', 2]],
  save_horas_extra: [['liquidacion', 2], ['semanal', 2]],   // cambian lo que se paga
  delete_horas_extra: [['liquidacion', 2], ['semanal', 2]],
  ap_tilde: [['liquidacion', 2]],
  save_vacacion: [['empleados', 2], ['registros', 2]],
  delete_vacacion: [['empleados', 2], ['registros', 2], ['vacaciones', 2]],
  vac_periodo: [['empleados', 2], ['registros', 2], ['vacaciones', 2]],
  vac_corresponde: [['empleados', 2], ['vacaciones', 2]],
  vac_manual_guardar: [['empleados', 2], ['vacaciones', 2]],
  vac_manual_borrar: [['empleados', 2], ['vacaciones', 2]],
  cerrar_mes: [['liquidacion', 2]],
  reabrir_mes: [['liquidacion', 2]],
  registro: [['registro', 1]],
  save_pago_libre: [['pagoslibres', 2]],
  delete_pago_libre: [['pagoslibres', 2]],
  save_turno_refuerzo: [['refuerzos', 2]],
  delete_turno_refuerzo: [['refuerzos', 2], ['liquidacion', 2]],
  save_sug: [['liquidacion', 2], ['semanal', 2]],
  delete_sug: [['liquidacion', 2], ['semanal', 2]],
  marcar_asistencia: [['liquidacion', 2], ['semanal', 2], ['planilla', 2]],
  import_recibo: [['blanco', 2], ['aguinaldo', 2]],     // solo lee el PDF: guarda cada pantalla
  save_recibo: [['blanco', 2], ['liquidacion', 2]],
  delete_recibo: [['blanco', 2]],
  feriado_guardar: [['feriados', 2]],
  feriado_borrar: [['feriados', 2]],
  feriados_importar: [['feriados', 2]],
  feriado_marcar: [['feriados', 2]],
  feriado_franco: [['feriados', 2]],
};

/** Todo cambio de plata que sale bien queda en el registro (ACCIONES_LOG). */
const ACCIONES_LOG = ['save_empleado', 'delete_empleado', 'save_mov', 'save_mov_sem', 'save_adelantos', 'delete_adelanto', 'save_horas_extra', 'delete_horas_extra',
  'save_pago_libre', 'delete_pago_libre', 'save_turno_refuerzo', 'delete_turno_refuerzo', 'marcar_asistencia',
  'save_recibo', 'delete_recibo', 'save_vacacion', 'delete_vacacion', 'vac_periodo', 'vac_corresponde', 'vac_manual_guardar', 'vac_manual_borrar', 'cerrar_mes', 'reabrir_mes',
  'feriado_guardar', 'feriado_borrar', 'feriados_importar', 'feriado_marcar', 'feriado_franco', 'agui_guardar', 'agui_pagar', 'agui_anular', 'agui_recibo_guardar', 'agui_recibo_borrar'];
/** Una pestaña abierta desde antes de un cambio de reglas no guarda nada hasta recargar. */
const CLIENTE_MIN = 106;

/** Lo que se manda al front según quién es: uno sin "ver montos" no recibe ningún sueldo ni monto (filtrar_para_usuario). */
export function filtrarParaUsuario(d: any, u: Usuario): any {
  const conPlata = !!u.montos && ['empleados', 'liquidacion', 'semanal', 'adelantos', 'blanco', 'recibos', 'resumen', 'registro', 'aguinaldo'].some((sec) => nivelDe(u, sec) > 0);
  if (!conPlata) {
    for (const e of d.empleados) { e.monto = null; e.valorHora = null; e.blancoAprox = null; e.negroPct = null; }
    for (const c of ['mov', 'movSem', 'sueldos', 'plusHist', 'sug', 'apTildes']) d[c] = {};
    // Las etapas sin plata: el tipo y las fechas sí (dicen en qué liquidación aparece cada uno)
    for (const l of Object.values<any[]>(d.acuerdoHist)) for (const x of l) { x.monto = null; x.valorHora = null; }
    for (const c of ['recibos', 'adelantos', 'aguinaldos', 'aguiPagos', 'aguiRecibos', 'pagosCaja', 'adelantosCaja']) d[c] = [];
    for (const c of Object.values<any>(d.cierres)) delete c.foto;
    if (nivelDe(u, 'pagoslibres') < 1) d.pagos = [];
  }
  return d;
}

const ACCIONES: Record<string, Accion> = {
  /* ---- Traer TODO el estado ---- */
  list: async (ctx) => {
    const yo = ctx.yo;
    // ERP: los adelantos de la caja entran solos antes de leer (adelantos_caja.ts). Si falla, Sueldos abre igual.
    const adelantosCaja = await traerAdelantosDeLaCaja(ctx.pool, hoyAR())
      .catch((e) => { console.error('Sueldos: no se pudieron traer los adelantos de la caja', e); return []; });
    const d = filtrarParaUsuario({ ...(await conLaCaja(ctx.db, await leerTodo(ctx.db))), adelantosCaja }, yo);
    // Quién soy y qué puedo: el front arma el menú y los permisos con esto (el servidor igual controla todo)
    d.yo = { id: yo.id, nombre: yo.nombre, dueno: !!yo.dueno, montos: !!yo.montos, permisos: yo.permisos };
    d.secciones = Object.fromEntries(Object.entries(SECCIONES).map(([k, x]) => [k, { nombre: x[0], montos: x[1], niveles: x[2] }]));
    ctx.out(d);
  },
  ...ACCIONES_FICHAS,
  ...ACCIONES_AGUINALDO,
  ...ACCIONES_FERIADOS,
  ...ACCIONES_RECIBOS,
  ...ACCIONES_ERP,
  ...conPersonalErp(ACCIONES_FICHAS),
};

export async function atender(ctx: Ctx): Promise<void> {
  if (!ctx.p.yo) ctx.out({ error: 'no_auth' }, 401);
  ctx.accion = ctx.get.accion ?? 'list';
  // Solo las claves propias: 'toString', 'constructor'… no son acciones
  const propia = (o: object) => Object.prototype.hasOwnProperty.call(o, ctx.accion);
  const req = propia(PERMISO_ACCION) ? PERMISO_ACCION[ctx.accion] : 'dueno';
  if (req === 'dueno' ? !ctx.esDueno() : (req !== null && !req.some(([sec, n]) => ctx.permiso(sec) >= n))) ctx.sinPermiso();
  if (ctx.p.metodo === 'POST' && ctx.p.appV < CLIENTE_MIN)
    ctx.out({ error: 'pantalla_vieja', detalle: 'Hay una versión nueva de la app. Recargá la página (F5) y volvé a hacerlo.' });
  const fn = propia(ACCIONES) ? ACCIONES[ctx.accion] : null;
  if (!fn) ctx.out({ error: 'accion_desconocida' }, 400);
  try {
    await fn(ctx);
  } catch (e) {
    if (e instanceof Respuesta) throw e;
    ctx.out(errorInterno(e), 500);
  }
}

/** Lo que out() anota en el registro: las acciones de ACCIONES_LOG que salen bien (no un reintento). */
export function aRegistrar(ctx: Ctx, data: any) {
  if (!ACCIONES_LOG.includes(ctx.accion) || !data || typeof data !== 'object' || !data.ok || data.duplicado) return null;
  const det = { ...ctx.body(), ...ctx.logExtra };
  delete det.foto;                                   // la foto del cierre va en su tabla
  return { accion: ctx.accion, det };
}
