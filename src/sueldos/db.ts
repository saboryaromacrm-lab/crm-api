/**
 * ACCESO A LAS TABLAS sue_* CON SQL, COMO LA APP DE SUELDOS (PDO).
 *
 * Las consultas se escriben con `?` (como en la app) y acá se pasan a $1, $2…
 * Las filas vuelven con valores simples, como los daba PHP: numeric → número,
 * date → "aaaa-mm-dd", timestamp → "aaaa-mm-dd hh:mm:ss" (sin convertir zonas:
 * se guardan en hora argentina), bigint → número, boolean → 1/0.
 */
import { types, type Pool, type PoolClient } from 'pg';

export type Fila = Record<string, unknown>;
type Cliente = Pool | PoolClient;

const TEXTO = (v: string) => v;
const PARSERS: Record<number, (v: string) => unknown> = {
  1700: Number,        // numeric
  20: Number,          // int8 (count(*), sum de enteros)
  1082: TEXTO,         // date
  1114: TEXTO,         // timestamp
  1184: TEXTO,         // timestamptz
};
const TIPOS = { getTypeParser: (oid: number, formato?: any) => PARSERS[oid] ?? types.getTypeParser(oid, formato) };

/** `?` → `$n`, salvo dentro de comillas simples. */
export function aPg(sql: string): string {
  let n = 0, out = '', enTexto = false;
  for (const c of sql) {
    if (c === "'") enTexto = !enTexto;
    out += !enTexto && c === '?' ? `$${++n}` : c;
  }
  return out;
}

const valor = (v: unknown) => (typeof v === 'boolean' ? (v ? 1 : 0) : v);

export class Db {
  constructor(readonly c: Cliente) {}

  async filas<T extends Fila = Fila>(sql: string, ...params: unknown[]): Promise<T[]> {
    const r = await this.c.query({ text: aPg(sql), values: params, types: TIPOS as any });
    return r.rows.map((x: Fila) => { const o: Fila = {}; for (const k in x) o[k] = valor(x[k]); return o as T; });
  }
  async fila<T extends Fila = Fila>(sql: string, ...params: unknown[]): Promise<T | null> {
    return (await this.filas<T>(sql, ...params))[0] ?? null;
  }
  /** Primera columna de la primera fila (fetchColumn de PDO); null si no hay. */
  async columna(sql: string, ...params: unknown[]): Promise<unknown> {
    const f = await this.fila(sql, ...params);
    return f ? Object.values(f)[0] : null;
  }
  /** Filas afectadas. */
  async ejecutar(sql: string, ...params: unknown[]): Promise<number> {
    const r = await this.c.query({ text: aPg(sql), values: params });
    return r.rowCount ?? 0;
  }
  /** INSERT que devuelve el id nuevo (lastInsertId de PDO). */
  async insertar(sql: string, ...params: unknown[]): Promise<number> {
    return Number(await this.columna(`${sql} RETURNING id`, ...params));
  }
}

/** Todo o nada, con su propia conexión (beginTransaction/commit de PDO). */
export async function enTransaccion<T>(pool: Pool, fn: (db: Db) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(new Db(c));
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}
