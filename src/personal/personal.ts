/**
 * EL PERSONAL, PARA LOS ADELANTOS DE SUELDO (0221, 6/11/2026, pedido del dueño).
 *
 * Una sola lista de empleados (`personal`): los usuarios del ERP marcados «es
 * empleado» y los que no usan el sistema (solo el nombre, se cargan en
 * Sistema › Usuarios y roles › Empleados). Un egreso con concepto de ADELANTO, en la
 * caja central o en la de un local, exige elegir a uno de esta lista: queda su
 * `personal_id` y su nombre adelante del detalle («Sofía · semana 2»), así se
 * lee en todos los listados y la app de sueldos sabe de quién es.
 * Un egreso con concepto de PAGO DE SUELDO («Sueldos», 9/12/2026) pide además
 * el mes que se le paga, y el empleado sale de los que tienen ficha en Sueldos
 * (también los de baja): Sueldos › A pagar lo cuenta como pagado.
 */
import { BadRequestException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Database } from '../db/drizzle';
import { personal } from '../db/schema';
import { esConceptoAdelanto, esConceptoSueldo } from '../cashflow/conceptos';

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

export type Empleado = { id: number; nombre: string; usuarioId: number | null };

/** Los empleados que se pueden elegir hoy (activos, y si usan el sistema, con el usuario activo). Con `id`, solo ese. */
export async function empleadosVigentes(db: Pick<Database, 'execute'>, id?: number): Promise<Empleado[]> {
  const r: any = await db.execute(sql`
    select p.id, coalesce(u.nombre, p.nombre) as nombre, p.usuario_id
    from personal p left join usuarios u on u.id = p.usuario_id
    where p.activo and (p.usuario_id is null or u.activo) ${id == null ? sql`` : sql`and p.id = ${id}`}
    order by lower(coalesce(u.nombre, p.nombre))`);
  return (r.rows as any[]).map((x) => ({ id: Number(x.id), nombre: String(x.nombre), usuarioId: x.usuario_id == null ? null : Number(x.usuario_id) }));
}

/**
 * Para un PAGO DE SUELDO: el personal con ficha en Sueldos, también los dados de baja (cobran su último mes
 * después de irse). Solo esos: un pago a alguien sin ficha, Sueldos no lo vería. Con `id`, solo ese.
 */
export async function empleadosConFicha(db: Pick<Database, 'execute'>, id?: number): Promise<(Empleado & { baja: boolean })[]> {
  const r: any = await db.execute(sql`
    select p.id, coalesce(u.nombre, p.nombre) as nombre, p.usuario_id, e.activo
    from sue_empleados e join personal p on p.id = e.personal_id left join usuarios u on u.id = p.usuario_id
    ${id == null ? sql`` : sql`where p.id = ${id}`}
    order by lower(coalesce(u.nombre, p.nombre))`);
  return (r.rows as any[]).map((x) => ({ id: Number(x.id), nombre: String(x.nombre), usuarioId: x.usuario_id == null ? null : Number(x.usuario_id), baja: Number(x.activo) !== 1 }));
}

/**
 * El empleado del movimiento. Con un concepto de adelanto o de pago de sueldo es
 * obligatorio y su nombre va adelante del detalle; el pago de sueldo, además, con
 * lo que se paga: el sueldo de un mes ('AAAA-MM', hasta el mes en curso) o, desde el
 * 10/12/2026, el aguinaldo de un semestre ('AAAA-A1' / 'AAAA-A2', desde su mes de pago:
 * junio o diciembre). Con cualquier otro concepto no se guardan.
 */
export async function empleadoDelMovimiento(
  db: Pick<Database, 'execute'>, c: { nombre: string; tipo: string }, personalId: unknown, detalle: string, sueldoMes?: unknown,
): Promise<{ personalId: number | null; detalle: string; sueldoMes: string | null }> {
  const sueldo = esConceptoSueldo(c);
  if (!sueldo && !esConceptoAdelanto(c)) return { personalId: null, detalle, sueldoMes: null };
  const id = Number(personalId);
  const [e] = Number.isInteger(id) && id > 0 ? await (sueldo ? empleadosConFicha : empleadosVigentes)(db, id) : [];
  if (!e) throw new BadRequestException(sueldo ? `«${c.nombre}» es un pago de sueldo: elegí a qué empleado se le pagó (de los que tienen ficha en Sueldos).` : `«${c.nombre}» es un adelanto de sueldo: elegí a qué empleado se le dio.`);
  if (!sueldo) return { personalId: e.id, detalle: detalle ? `${e.nombre} · ${detalle}` : e.nombre, sueldoMes: null };
  const mes = String(sueldoMes ?? '');
  const de = queSePaga(mes, new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Buenos_Aires' }).slice(0, 7));
  if (!de) throw new BadRequestException(`«${c.nombre}» es un pago de sueldo: elegí qué se paga (el sueldo de qué mes o el aguinaldo).`);
  return { personalId: e.id, detalle: [e.nombre, de, detalle].filter(Boolean).join(' · '), sueldoMes: mes };
}

/**
 * Lo que dice `sueldo_mes` de un pago de sueldo, en palabras («sueldo de noviembre 2026», «aguinaldo 2º semestre
 * 2026»), o null si no vale con `hoy` ('AAAA-MM'): un mes después del actual, o un aguinaldo antes de su mes de pago.
 */
export function queSePaga(valor: string, hoy: string): string | null {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(valor);
  if (m) return valor > hoy ? null : `sueldo de ${MESES[Number(m[2]) - 1]} ${m[1]}`;
  const a = /^(\d{4})-A([12])$/.exec(valor);
  if (a && `${a[1]}-${a[2] === '1' ? '06' : '12'}` <= hoy) return `aguinaldo ${a[2] === '1' ? '1º' : '2º'} semestre ${a[1]}`;
  return null;
}

/** Marca (o desmarca) a un usuario del ERP como empleado: su fila del personal se crea o se activa/desactiva. */
export async function marcarEmpleado(db: Pick<Database, 'insert'>, usuarioId: number, es: boolean) {
  await db.insert(personal).values({ usuarioId, activo: es })
    .onConflictDoUpdate({ target: personal.usuarioId, set: { activo: es } });
}
