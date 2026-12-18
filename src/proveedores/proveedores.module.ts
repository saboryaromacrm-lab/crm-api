import {
  BadRequestException, Body, Controller, Delete, Get, Inject, Injectable, Module,
  NotFoundException, Param, ParseIntPipe, Patch, Post, Put, Query,
} from '@nestjs/common';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, Min,
} from 'class-validator';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Auth, Permiso, type Sesion } from '../auth/auth.decoradores';
import { DRIZZLE, Database } from '../db/drizzle';
import { PagosModule, PagosProveedorService } from '../pagos/pagos.module';
import { facturaLecturas, gastoCategorias, productoProveedores, proveedorCuentas, proveedorPercepciones, proveedores } from '../db/schema';
import { esNombreCoffit, sincronizarProveedorCoffit } from '../productos/proveedorCoffit';
import { AuditoriaModule, AuditoriaService } from '../auditoria/auditoria.module';

class UpsertProveedorDto {
  @IsString() nombre!: string;
  @IsOptional() @IsString() cuit?: string;
  /** Define si su factura discrimina IVA (de acá sale la alícuota por defecto). */
  @IsOptional() @IsIn(['responsable_inscripto', 'monotributo', 'consumidor_final', 'exento', 'no_categorizado'])
  condicionIva?: string;
  @IsOptional() @IsString() direccion?: string;
  @IsOptional() @IsString() telefono?: string;
  @IsOptional() @IsString() email?: string;
  /**
   * Clasificación, no permiso: en qué buscador aparece. Un proveedor puede ser
   * las dos cosas (el que trae mercadería y además te cobra el flete).
   */
  @IsOptional() @IsBoolean() proveeMercaderia?: boolean;
  @IsOptional() @IsBoolean() proveeGastos?: boolean;
  /** De la misma localidad (0164): solo una marca para filtrar. */
  @IsOptional() @IsBoolean() esLocal?: boolean;
  /**
   * La letra que factura (0067): se pregunta UNA vez acá y la carga de gastos
   * la precarga, editable. `''` = borrarla (vuelve a "sin definir"), ausente =
   * conservar la que tenía.
   */
  @IsOptional() @IsIn(['A', 'B', 'C', 'X', '']) letraGasto?: string;
  /** El rubro de gastos que factura (0240). `null` = sin rubro, ausente = conservar el que tenía. */
  @IsOptional() @IsInt() rubroGastoId?: number | null;
  /** Es un transporte que trae mercadería de otros proveedores (0244). Ausente = conservar. */
  @IsOptional() @IsBoolean() traeMercaderia?: boolean;
  /* ---- La ficha comercial (0068, módulo Proveedores) ---- */
  /** Qué emite: factura / liquidación (la mitad sin factura) / mixto. */
  @IsOptional() @IsIn(['factura', 'liquidacion', 'mixto']) condicionCompra?: string;
  /** Cómo cobra habitualmente. '' = sin definir; cta_cte/echeq generan compromiso. */
  @IsOptional() @IsIn(['efectivo', 'transferencia', 'deposito', 'echeq', 'cta_cte', ''])
  medioHabitual?: string;
  /** Plazo en días del diferido ("Cta cte 15"). null/0 = sin plazo cargado. */
  @IsOptional() @IsInt() @Min(0) @Max(365) diasPago?: number | null;
  @IsOptional() @IsIn(['facturas', 'libre']) modoCuenta?: string;
  /** Junta las entregas y factura a fin de mes (0158): sus facturas van a «Facturas del mes». */
  @IsOptional() @IsBoolean() facturaMensual?: boolean;
  /**
   * Qué parte del valor vende SIN factura, habitualmente (0–100, 0072). Es el
   * default que precarga los formatos de compra nuevos de este proveedor; el
   * que manda para el costo es siempre el del formato.
   */
  @IsOptional() @IsNumber() @Min(0) @Max(100) porcSinFactura?: number;
  /** "Menos de $50.000 no me transfieras" (0095): piso de cada transferencia
   *  de cliente a sus cuentas disponibles. 0 = sin mínimo. */
  @IsOptional() @IsNumber() @Min(0) @Max(1_000_000_000) minimoTransferencia?: number;
}

/**
 * EL CUIT SE VALIDA (27/9/2026): se aceptaba "abc", y dos proveedores con el
 * mismo CUIT. El CUIT es lo que usa la bandeja de facturas para reconocer de
 * quién es un papel: uno mal cargado manda la factura al proveedor equivocado.
 * Once dígitos (con o sin guiones) y el dígito verificador de AFIP.
 */
export function cuitValido(cuit: string) {
  const d = cuit.replace(/\D/g, '');
  if (d.length !== 11) return false;
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const suma = pesos.reduce((a, p, i) => a + p * Number(d[i]), 0);
  let dv = 11 - (suma % 11);
  if (dv === 11) dv = 0;
  if (dv === 10) return false;
  return dv === Number(d[10]);
}
const normNombre = (v: any) => String(v ?? '').toLowerCase().normalize('NFD')
  .replace(/\p{Diacritic}/gu, '').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\b([a-z0-9]) (?=[a-z0-9]\b)/g, '$1'); // "S.A." = "SA"

/** Tope de filas por importación de proveedores (el padrón real son ~170). */
export const MAX_FILAS_IMPORT_PROV = 500;

class ImportarProveedoresDto {
  @IsArray() @ArrayMaxSize(MAX_FILAS_IMPORT_PROV, {
    message: `Demasiadas filas en una sola importación (máximo ${MAX_FILAS_IMPORT_PROV}).`,
  }) filas!: any[];
}

/* Cómo se muestran los valores de la ficha comercial en la auditoría: el
 * registro se LEE, así que guarda las palabras de la pantalla, no los enums. */
const LEGIBLE_CONDICION: Record<string, string> = {
  factura: 'Factura', liquidacion: 'Liquidación', mixto: 'Mixto (mitad y mitad)',
};
const LEGIBLE_MEDIO: Record<string, string> = {
  efectivo: 'Efectivo', transferencia: 'Transferencia', deposito: 'Depósito',
  echeq: 'Echeq', cta_cte: 'Cuenta corriente',
};

@Injectable()
export class ProveedoresService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly audit: AuditoriaService,
    private readonly pagos: PagosProveedorService,
  ) {}

  /** La foto legible de lo auditable de la ficha, para comparar antes/después. */
  private fotoFicha(p: any): Record<string, string> {
    return {
      nombre: p.nombre ?? '',
      cuit: p.cuit ?? '',
      condicionCompra: LEGIBLE_CONDICION[p.condicionCompra] ?? (p.condicionCompra ?? ''),
      medioHabitual: p.medioHabitual ? (LEGIBLE_MEDIO[p.medioHabitual] ?? p.medioHabitual) : 'Sin definir',
      diasPago: p.diasPago ? `${p.diasPago} día(s)` : 'Sin plazo',
      modoCuenta: p.modoCuenta === 'libre' ? 'Libre' : 'Por facturas',
      facturaMensual: p.facturaMensual ? 'Sí' : 'No',
      esLocal: p.esLocal ? 'Sí' : 'No',
      porcSinFactura: `${Number(p.porcSinFactura) || 0}%`,
      minimoTransferencia: Number(p.minimoTransferencia) > 0 ? `$${Number(p.minimoTransferencia)}` : 'Sin mínimo',
    };
  }

  /**
   * `tipo` filtra por clasificación ('mercaderia' | 'gastos'); sin él vienen
   * todos. El filtro NO es excluyente: un proveedor marcado como los dos sale
   * en las dos listas, que es exactamente lo que se quiere.
   */
  async list(tipo?: string) {
    const conds: any[] = [];
    if (tipo === 'mercaderia') conds.push(eq(proveedores.proveeMercaderia, true));
    if (tipo === 'gastos') conds.push(eq(proveedores.proveeGastos, true));
    const [filas, cargados] = await Promise.all([
      this.db.select().from(proveedores)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(proveedores.nombre),
      /*
       * EL AVANCE DE LA MIGRACIÓN viaja con el padrón (26/8): cuántos productos
       * ya tienen su formato de compra con cada proveedor, contra los
       * `productosEsperados` del sistema viejo. Se cuenta acá, en una consulta
       * agrupada, porque el tablero vive en el módulo Proveedores — que no
       * carga el catálogo de productos y no tiene con qué contarlo en memoria.
       */
      this.db.select({
        proveedorId: productoProveedores.proveedorId,
        n: sql<number>`count(*)`,
      }).from(productoProveedores).groupBy(productoProveedores.proveedorId),
    ]);
    const porProv = new Map(cargados.map((c) => [c.proveedorId, Number(c.n)]));
    return filas.map((p) => ({ ...p, productosCargados: porProv.get(p.id) ?? 0 }));
  }

  async get(id: number) {
    const [p] = await this.db.select().from(proveedores).where(eq(proveedores.id, id)).limit(1);
    if (!p) throw new NotFoundException('Proveedor inexistente.');
    return p;
  }

  /**
   * LA IDENTIDAD DEL PROVEEDOR (27/9/2026): nombre obligatorio, CUIT válido, y
   * ni el CUIT ni el nombre (sin mayúsculas, tildes ni signos) repetidos —
   * "ZZ Prov" y "zz prov" eran dos proveedores con dos cuentas corrientes.
   */
  private async exigirIdentidad(nombre: string, cuit: string, exceptoId?: number) {
    if (!nombre.trim()) throw new BadRequestException('Poné el nombre del proveedor.');
    const digitos = cuit.replace(/\D/g, '');
    if (cuit.trim() && !cuitValido(cuit)) {
      throw new BadRequestException(`El CUIT "${cuit.trim()}" no es válido: son 11 números y el último es el dígito verificador.`);
    }
    const todos = await this.db.select({ id: proveedores.id, nombre: proveedores.nombre, cuit: proveedores.cuit }).from(proveedores);
    const otros = todos.filter((p) => p.id !== exceptoId);
    const mismoCuit = digitos.length === 11 && otros.find((p) => String(p.cuit ?? '').replace(/\D/g, '') === digitos);
    if (mismoCuit) throw new BadRequestException(`Ese CUIT ya es de "${mismoCuit.nombre}" (proveedor #${mismoCuit.id}).`);
    const mismoNombre = otros.find((p) => normNombre(p.nombre) === normNombre(nombre));
    if (mismoNombre) throw new BadRequestException(`Ya existe "${mismoNombre.nombre}" (proveedor #${mismoNombre.id}).`);
  }

  /** El rubro tiene que existir: un id inventado reventaría contra la clave foránea con un error que nadie entiende. */
  private async exigirRubro(id: number | null | undefined) {
    if (id == null) return;
    const [c] = await this.db.select({ id: gastoCategorias.id }).from(gastoCategorias).where(eq(gastoCategorias.id, id)).limit(1);
    if (!c) throw new BadRequestException('Ese rubro de gastos no existe: elegí otro.');
  }

  async create(dto: UpsertProveedorDto) {
    await this.exigirIdentidad(dto.nombre ?? '', dto.cuit ?? '');
    await this.exigirRubro(dto.rubroGastoId);
    const [p] = await this.db.insert(proveedores).values({
      nombre: dto.nombre.trim(), cuit: (dto.cuit ?? '').trim(), condicionIva: (dto.condicionIva ?? 'responsable_inscripto') as any, direccion: dto.direccion ?? '',
      telefono: dto.telefono ?? '', email: dto.email ?? '',
      // Sin indicar nada se asume el proveedor clásico: el que trae mercadería.
      proveeMercaderia: dto.proveeMercaderia ?? true,
      proveeGastos: dto.proveeGastos ?? false,
      esLocal: dto.esLocal ?? false,
      letraGasto: (dto.letraGasto || null) as any,
      rubroGastoId: dto.rubroGastoId ?? null,
      traeMercaderia: dto.traeMercaderia ?? false,
      condicionCompra: (dto.condicionCompra ?? 'factura') as any,
      medioHabitual: (dto.medioHabitual || null) as any,
      diasPago: dto.diasPago || null,
      modoCuenta: (dto.modoCuenta ?? 'facturas') as any,
      facturaMensual: dto.facturaMensual ?? false,
      // Sin número explícito, "emite liquidación" solo puede querer decir 100.
      porcSinFactura: dto.porcSinFactura ?? (dto.condicionCompra === 'liquidacion' ? 100 : 0),
      minimoTransferencia: dto.minimoTransferencia ?? 0,
    }).returning();
    await this.engancharFacturas(p);
    /* El proveedor de Coffit: se le enganchan todos los productos que elabora Coffit. */
    if (esNombreCoffit(p.nombre)) await sincronizarProveedorCoffit(this.db);
    return p;
  }

  /**
   * CUIT NUEVO → SUS FACTURAS DE LA BANDEJA (10/10/2026). Las que llegaron con
   * ese CUIT cuando el proveedor todavía no lo tenía quedaron sin proveedor: se
   * enganchan solas y se va la nota de «no está en el padrón».
   */
  private async engancharFacturas(p: { id: number; cuit: string | null }) {
    const cuit = String(p.cuit ?? '').replace(/\D/g, '');
    if (cuit.length !== 11) return;
    const nota = `El CUIT ${cuit} no está en el padrón de proveedores.`;
    await this.db.update(facturaLecturas).set({
      proveedorId: p.id,
      observaciones: sql`btrim(regexp_replace(replace(${facturaLecturas.observaciones}, ${nota}, ''), ' {2,}', ' ', 'g'))`,
    }).where(and(
      eq(facturaLecturas.estado, 'pendiente'), sql`${facturaLecturas.proveedorId} is null`, eq(facturaLecturas.cuit, cuit),
    ));
  }

  async update(id: number, dto: UpsertProveedorDto, usuarioId?: number | null) {
    const actual = await this.get(id);
    /* Solo si cambia: un proveedor viejo con el CUIT mal cargado se sigue
     * pudiendo editar en lo demás (ficha comercial) sin que lo frene esto. */
    const cambiaNombre = normNombre(dto.nombre) !== normNombre(actual.nombre);
    const cambiaCuit = dto.cuit !== undefined && dto.cuit.replace(/\D/g, '') !== String(actual.cuit ?? '').replace(/\D/g, '');
    if (cambiaNombre || cambiaCuit) {
      await this.exigirIdentidad(
        dto.nombre ?? '', cambiaCuit ? (dto.cuit ?? '') : '', id,
      );
    }
    await this.exigirRubro(dto.rubroGastoId);
    const [p] = await this.db.update(proveedores).set({
      nombre: dto.nombre.trim(),
      // TODO el update es "ausente conserva, '' borra" — también la identidad:
      // un PATCH parcial (solo la ficha comercial) no puede volar el CUIT.
      cuit: dto.cuit === undefined ? actual.cuit : dto.cuit.trim(),
      condicionIva: (dto.condicionIva ?? actual.condicionIva) as any,
      direccion: dto.direccion === undefined ? actual.direccion : dto.direccion.trim(),
      telefono: dto.telefono === undefined ? actual.telefono : dto.telefono.trim(),
      email: dto.email === undefined ? actual.email : dto.email.trim(),
      // Un formulario viejo que no manda los flags no puede reclasificar al
      // proveedor sin querer: si no vienen, se conserva lo que ya tenía.
      proveeMercaderia: dto.proveeMercaderia ?? actual.proveeMercaderia,
      proveeGastos: dto.proveeGastos ?? actual.proveeGastos,
      esLocal: dto.esLocal ?? actual.esLocal,
      // '' borra a propósito; ausente conserva (mismo criterio que los flags).
      letraGasto: (dto.letraGasto === undefined ? actual.letraGasto : (dto.letraGasto || null)) as any,
      rubroGastoId: dto.rubroGastoId === undefined ? actual.rubroGastoId : dto.rubroGastoId,
      traeMercaderia: dto.traeMercaderia ?? actual.traeMercaderia,
      /* La ficha comercial sigue el mismo contrato: ausente conserva, '' borra.
       * OJO con el medio habitual: cambiarlo NO toca compromisos ya generados
       * (el plazo pactado quedó congelado en cada compromiso, como en la app). */
      condicionCompra: (dto.condicionCompra ?? actual.condicionCompra) as any,
      medioHabitual: (dto.medioHabitual === undefined ? actual.medioHabitual : (dto.medioHabitual || null)) as any,
      diasPago: dto.diasPago === undefined ? actual.diasPago : (dto.diasPago || null),
      modoCuenta: (dto.modoCuenta ?? actual.modoCuenta) as any,
      facturaMensual: dto.facturaMensual ?? actual.facturaMensual,
      porcSinFactura: dto.porcSinFactura ?? actual.porcSinFactura,
      minimoTransferencia: dto.minimoTransferencia ?? actual.minimoTransferencia,
    }).where(eq(proveedores.id, id)).returning();
    if (cambiaCuit) await this.engancharFacturas(p);
    if (cambiaNombre && esNombreCoffit(p.nombre)) await sincronizarProveedorCoffit(this.db);
    /* En cuenta libre lo pagado va a lo más viejo (27/10/2026): guardar la ficha
     * aplica lo que haya quedado sin aplicar (también al pasarlo a cuenta libre). */
    await this.pagos.aplicarCuentaLibre(id);

    /* AUDITORÍA (0086): la identidad y la ficha comercial, campo por campo.
     * Se compara la FOTO legible antes/después — solo lo que cambió deja fila. */
    await this.audit.registrar(this.audit.diferencias(
      { entidad: 'proveedor', entidadId: id, ambito: 'Ficha del proveedor', usuarioId },
      this.fotoFicha(actual), this.fotoFicha(p),
      {
        nombre: 'Nombre', cuit: 'CUIT',
        condicionCompra: 'Condición de compra', medioHabitual: 'Medio de pago habitual',
        diasPago: 'Plazo de pago', modoCuenta: 'Modo de cuenta', facturaMensual: 'Factura a fin de mes',
        esLocal: 'Proveedor local',
        porcSinFactura: 'Sin factura % (default de sus formatos)',
        minimoTransferencia: 'Mínimo de transferencia (cuentas disponibles)',
      },
    ));
    return p;
  }

  /**
   * BORRAR SOLO AL QUE NO TIENE HISTORIA (27/9/2026). Antes: con facturas o
   * pagos la base lo frenaba con un "Internal server error"; con un saldo
   * inicial cargado como ajuste lo BORRABA en cascada junto con esa deuda
   * (probado: $90.000 desaparecidos sin aviso), y lo mismo con sus formatos de
   * compra y el historial de costos. Ahora se cuenta todo antes y se dice qué
   * tiene. El que tiene historia no se borra: se deja de usar.
   */
  async remove(id: number) {
    const p = await this.get(id);
    const contar = async (tabla: string) => {
      const r: any = await this.db.execute(
        sql`select count(*)::int n from ${sql.identifier(tabla)} where proveedor_id = ${id}`,
      );
      return Number((r?.rows ?? r)?.[0]?.n) || 0;
    };
    const partes: Array<[string, string]> = [
      ['comprobantes', 'comprobante(s) de compra'], ['gastos', 'gasto(s)'], ['proveedor_pagos', 'pago(s)'],
      ['proveedor_compromisos', 'compromiso(s)'], ['proveedor_echeqs', 'echeq(s)'],
      ['proveedor_ajustes', 'ajuste(s) de cuenta'], ['cuentas_disponibles', 'cuenta(s) disponible(s)'],
      ['producto_proveedores', 'formato(s) de compra con su historial de costos'],
    ];
    const tiene: string[] = [];
    for (const [tabla, nombre] of partes) {
      const n = await contar(tabla);
      if (n) tiene.push(`${n} ${nombre}`);
    }
    if (tiene.length) {
      throw new BadRequestException(
        `${p.nombre} no se puede eliminar: tiene ${tiene.join(', ')}. Borrarlo se llevaría esa historia. `
        + 'Si ya no se usa, dejalo como está.',
      );
    }
    await this.db.delete(proveedores).where(eq(proveedores.id, id));
    return { ok: true };
  }

  /* -------------------------- CUENTAS BANCARIAS -------------------------- *
   * CBU o alias para transferirle, con su descripción ("Galicia, del titular").
   * Full-replace como las percepciones: el formulario manda la lista entera.
   * Dato de referencia puro — sin historia, sin soft-delete.
   */
  cuentas(proveedorId: number) {
    return this.db.select().from(proveedorCuentas)
      .where(eq(proveedorCuentas.proveedorId, proveedorId))
      .orderBy(proveedorCuentas.id);
  }

  /*
   * Sigue siendo full-replace para quien llama, pero por dentro es un UPSERT
   * por alias (0095): las cuentas disponibles apuntan a estas filas por id, y
   * borrar-y-recrear en cada guardado de la ficha les cortaba la referencia.
   * La que sigue en la lista se actualiza; la que ya no está, se borra.
   */
  async setCuentas(proveedorId: number, filas: any[]) {
    await this.get(proveedorId);
    const vistos = new Set<string>();
    const validas = (filas || [])
      .map((f) => ({
        proveedorId,
        cbuAlias: String(f?.cbuAlias ?? '').trim().slice(0, 120),
        titular: String(f?.titular ?? '').trim().slice(0, 120),
        descripcion: String(f?.descripcion ?? '').trim().slice(0, 100),
      }))
      .filter((f) => f.cbuAlias && !vistos.has(f.cbuAlias) && vistos.add(f.cbuAlias));
    if (validas.length > 5) throw new BadRequestException('Hasta 5 cuentas bancarias por proveedor.');
    await this.db.transaction(async (tx) => {
      const actuales = await tx.select().from(proveedorCuentas).where(eq(proveedorCuentas.proveedorId, proveedorId));
      const porAlias = new Map(actuales.map((c) => [c.cbuAlias, c] as const));
      const quedan = new Set(validas.map((v) => v.cbuAlias));
      const sobran = actuales.filter((c) => !quedan.has(c.cbuAlias)).map((c) => c.id);
      if (sobran.length) await tx.delete(proveedorCuentas).where(inArray(proveedorCuentas.id, sobran));
      for (const v of validas) {
        const ya = porAlias.get(v.cbuAlias);
        if (!ya) await tx.insert(proveedorCuentas).values(v);
        else if (ya.titular !== v.titular || ya.descripcion !== v.descripcion) {
          await tx.update(proveedorCuentas).set({ titular: v.titular, descripcion: v.descripcion })
            .where(eq(proveedorCuentas.id, ya.id));
        }
      }
    });
    return this.cuentas(proveedorId);
  }

  /*
   * UNA CUENTA SUELTA (17/12/2026, pedido de Lucas: agregar o editar la cuenta
   * desde el mismo pago, sin ir a la ficha). Agregar no pisa las demás (el `PUT`
   * de arriba reemplaza la lista entera); editar conserva el id, así el depósito
   * pedido o la cuenta disponible que la usan siguen apuntando a ella.
   */
  private datosCuenta(f: any) {
    const cbuAlias = String(f?.cbuAlias ?? '').trim().slice(0, 120);
    if (!cbuAlias) throw new BadRequestException('Escribí el CBU o el alias.');
    return {
      cbuAlias,
      titular: String(f?.titular ?? '').trim().slice(0, 120),
      descripcion: String(f?.descripcion ?? '').trim().slice(0, 100),
    };
  }

  async agregarCuenta(proveedorId: number, f: any) {
    await this.get(proveedorId);
    const v = this.datosCuenta(f);
    return this.db.transaction(async (tx) => {
      const actuales = await tx.select().from(proveedorCuentas).where(eq(proveedorCuentas.proveedorId, proveedorId));
      const ya = actuales.find((c) => c.cbuAlias === v.cbuAlias);
      if (ya) return ya;
      if (actuales.length >= 5) throw new BadRequestException('Hasta 5 cuentas bancarias por proveedor: editá una de las que tiene.');
      const [nueva] = await tx.insert(proveedorCuentas).values({ proveedorId, ...v }).returning();
      return nueva;
    });
  }

  async editarCuenta(proveedorId: number, cuentaId: number, f: any) {
    const v = this.datosCuenta(f);
    const actuales = await this.db.select().from(proveedorCuentas).where(eq(proveedorCuentas.proveedorId, proveedorId));
    if (!actuales.some((c) => c.id === cuentaId)) throw new NotFoundException('Esa cuenta no es de este proveedor.');
    if (actuales.some((c) => c.id !== cuentaId && c.cbuAlias === v.cbuAlias)) throw new BadRequestException('Ese CBU o alias ya está en otra de sus cuentas.');
    const [c] = await this.db.update(proveedorCuentas).set(v).where(eq(proveedorCuentas.id, cuentaId)).returning();
    return c;
  }

  /* ---------------------------- PERCEPCIONES ---------------------------- *
   * Las que ESTE proveedor suele cobrar. Se configuran una vez acá y después
   * la carga de la factura las ofrece con un tilde: el mismo proveedor a veces
   * las trae y a veces no, así que nunca se aplican solas.
   */
  percepciones(proveedorId: number) {
    return this.db.select().from(proveedorPercepciones)
      .where(eq(proveedorPercepciones.proveedorId, proveedorId))
      .orderBy(proveedorPercepciones.id);
  }

  /**
   * Reemplaza la lista completa (el formulario manda todas las filas juntas).
   * Se borra y se reinserta: las percepciones YA APLICADAS a un comprobante
   * tienen su propia copia con nombre y alícuota, así que tocar esta lista no
   * altera ninguna factura vieja.
   */
  async setPercepciones(proveedorId: number, filas: any[], usuarioId?: number | null) {
    await this.get(proveedorId);
    const validas = (filas || [])
      .filter((f) => (f?.nombre ?? '').trim())
      .map((f) => ({
        proveedorId,
        nombre: String(f.nombre).trim(),
        alicuota: Number(f.alicuota) || 0,
        base: (f.base === 'total' ? 'total' : 'neto') as 'neto' | 'total',
        activa: f.activa !== false,
        /* De qué impuesto es (0132): iva | iibb | otro; '' = se deduce del nombre. */
        tipo: ['iva', 'iibb', 'otro'].includes(String(f.tipo ?? '')) ? String(f.tipo) : '',
      }));
    for (const f of validas) {
      if (f.alicuota < 0 || f.alicuota > 100) {
        throw new BadRequestException(`La alícuota de "${f.nombre}" tiene que estar entre 0 y 100.`);
      }
    }

    /* AUDITORÍA (0086): el full-replace se traduce a cambios legibles POR
     * PERCEPCIÓN (comparando por nombre): agregada, quitada o modificada. */
    const anteriores = await this.percepciones(proveedorId);
    const legible = (f: any) => `${Number(f.alicuota) || 0}% sobre ${f.base === 'total' ? 'el total' : 'el neto'}${f.tipo ? ` · ${String(f.tipo).toUpperCase()}` : ''}${f.activa === false ? ' (inactiva)' : ''}`;
    const viejas = new Map(anteriores.map((f: any) => [f.nombre, legible(f)]));
    const nuevas = new Map(validas.map((f) => [f.nombre, legible(f)]));
    const cambios = [] as { campo: string; antes: string; despues: string }[];
    for (const [nombre, v] of viejas) {
      if (!nuevas.has(nombre)) cambios.push({ campo: nombre, antes: v, despues: '(quitada)' });
      else if (nuevas.get(nombre) !== v) cambios.push({ campo: nombre, antes: v, despues: nuevas.get(nombre)! });
    }
    for (const [nombre, v] of nuevas) {
      if (!viejas.has(nombre)) cambios.push({ campo: nombre, antes: '(no estaba)', despues: v });
    }

    await this.db.transaction(async (tx) => {
      await tx.delete(proveedorPercepciones).where(eq(proveedorPercepciones.proveedorId, proveedorId));
      if (validas.length) await tx.insert(proveedorPercepciones).values(validas);
      await this.audit.registrar(cambios.map((c) => ({
        entidad: 'proveedor', entidadId: proveedorId, ambito: 'Percepciones', usuarioId, ...c,
      })), tx);
    });
    return this.percepciones(proveedorId);
  }

  /* ------------------------- IMPORTACIÓN MASIVA (26/8) ------------------------- *
   * El padrón entero del sistema viejo en una pasada, para la migración. El
   * PLAN llega armado desde el navegador (vista previa obligatoria), pero acá
   * se RE-RESUELVE cada fila contra la base — el navegador pudo quedar viejo
   * entre la vista previa y el confirmar:
   *
   *   - por CUIT (si trae uno válido de 11 dígitos) o por nombre normalizado:
   *     si YA EXISTE, se COMPLETA (solo campos vacíos, nunca pisa lo cargado a
   *     mano) — así es idempotente: correr dos veces el mismo archivo no rompe.
   *   - la fila puede traer `proveedorId` (el emparejamiento MANUAL de un
   *     dudoso en la vista previa: "NUEVO COSMOS S.A" del archivo ES el "Nuevo
   *     Cosmo S.A. - Lucfel" cargado a mano) y ese gana.
   *   - lo que no existe se CREA.
   *
   * La mitad CONTABLE del archivo (saldos, facturado, vencimientos) NO entra a
   * propósito: el saldo del ERP nace de los comprobantes, y un número suelto
   * importado hoy queda viejo mañana. Los saldos iniciales son un paso propio
   * el día del corte — decisión del dueño, 26/8.
   */
  async importar(dto: ImportarProveedoresDto, usuarioId?: number | null) {
    const filas = dto.filas || [];
    if (!filas.length) throw new BadRequestException('No hay nada para importar.');

    const norm = (v: any) => String(v ?? '').toLowerCase().normalize('NFD')
      .replace(/\p{Diacritic}/gu, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const soloDigitos = (v: any) => String(v ?? '').replace(/\D/g, '');
    const MEDIOS = new Set(['efectivo', 'transferencia', 'deposito', 'echeq', 'cta_cte']);
    const CONDICIONES = new Set(['factura', 'liquidacion', 'mixto']);

    const todos = await this.db.select().from(proveedores);
    const porCuit = new Map(todos.filter((p) => soloDigitos(p.cuit).length === 11)
      .map((p) => [soloDigitos(p.cuit), p]));
    const porNombre = new Map(todos.map((p) => [norm(p.nombre), p]));
    const porId = new Map(todos.map((p) => [p.id, p]));

    const creados: string[] = [];
    const completados: string[] = [];
    const saltados: { nombre: string; motivo: string }[] = [];

    await this.db.transaction(async (tx) => {
      for (const f of filas) {
        const nombre = String(f?.nombre ?? '').trim();
        if (!nombre) { saltados.push({ nombre: '(sin nombre)', motivo: 'fila sin nombre' }); continue; }

        const cuit = soloDigitos(f.cuit);
        const cuitValido = cuit.length === 11 ? cuit : '';
        const condicion = CONDICIONES.has(f.condicionCompra) ? f.condicionCompra : 'factura';
        const medio = MEDIOS.has(f.medioHabitual) ? f.medioHabitual : null;
        const dias = Number(f.diasPago) > 0 ? Math.min(365, Math.round(Number(f.diasPago))) : null;
        const modo = f.modoCuenta === 'libre' ? 'libre' : 'facturas';
        const sinFactura = Math.min(100, Math.max(0, Number(f.porcSinFactura) || 0));
        const esperados = Math.max(0, Math.round(Number(f.productosEsperados) || 0));
        const cuentas = (Array.isArray(f.cuentas) ? f.cuentas : [])
          .map((c: any) => ({
            cbuAlias: String(c?.cbuAlias ?? '').trim().slice(0, 120),
            descripcion: String(c?.descripcion ?? '').trim().slice(0, 100),
          }))
          .filter((c: any) => c.cbuAlias);

        // A quién le toca: el emparejado a mano gana; después el CUIT; después el nombre.
        const existente = (Number(f.proveedorId) ? porId.get(Number(f.proveedorId)) : null)
          || (cuitValido ? porCuit.get(cuitValido) : null)
          || porNombre.get(norm(nombre))
          || null;

        if (existente) {
          /* COMPLETAR: solo lo vacío. Los defaults del sistema (condición
           * "factura", modo "por facturas") se consideran "sin cargar" — la
           * ficha tocada a mano no se pisa nunca. */
          await tx.update(proveedores).set({
            cuit: existente.cuit?.trim() ? existente.cuit : (f.cuit ? String(f.cuit).trim() : ''),
            email: existente.email?.trim() ? existente.email : String(f.email ?? '').trim(),
            telefono: existente.telefono?.trim() ? existente.telefono : String(f.telefono ?? '').trim(),
            condicionCompra: (existente.condicionCompra === 'factura' ? condicion : existente.condicionCompra) as any,
            medioHabitual: (existente.medioHabitual ?? medio) as any,
            diasPago: existente.diasPago ?? dias,
            modoCuenta: (existente.modoCuenta === 'facturas' ? modo : existente.modoCuenta) as any,
            porcSinFactura: Number(existente.porcSinFactura) > 0 ? existente.porcSinFactura : sinFactura,
            proveeMercaderia: existente.proveeMercaderia || f.proveeMercaderia !== false,
            proveeGastos: existente.proveeGastos || f.proveeGastos === true,
            // La referencia de migración SÍ se pisa siempre: es meta del
            // archivo, no un dato que alguien haya cargado a mano.
            productosEsperados: esperados || existente.productosEsperados,
          }).where(eq(proveedores.id, existente.id));

          if (cuentas.length) {
            const actuales = await tx.select().from(proveedorCuentas)
              .where(eq(proveedorCuentas.proveedorId, existente.id));
            const yaTiene = new Set(actuales.map((c) => c.cbuAlias.trim()));
            const nuevas = cuentas.filter((c: any) => !yaTiene.has(c.cbuAlias))
              .slice(0, Math.max(0, 5 - actuales.length))
              .map((c: any) => ({ ...c, proveedorId: existente.id }));
            if (nuevas.length) await tx.insert(proveedorCuentas).values(nuevas);
          }
          completados.push(nombre);
          continue;
        }

        const [p] = await tx.insert(proveedores).values({
          nombre,
          cuit: f.cuit ? String(f.cuit).trim() : '',
          email: String(f.email ?? '').trim(),
          telefono: String(f.telefono ?? '').trim(),
          proveeMercaderia: f.proveeMercaderia !== false,
          proveeGastos: f.proveeGastos === true,
          condicionCompra: condicion as any,
          medioHabitual: medio as any,
          diasPago: dias,
          modoCuenta: modo as any,
          porcSinFactura: sinFactura || (condicion === 'liquidacion' ? 100 : 0),
          productosEsperados: esperados,
        }).returning();
        if (cuentas.length) {
          await tx.insert(proveedorCuentas).values(
            cuentas.slice(0, 5).map((c: any) => ({ ...c, proveedorId: p.id })),
          );
        }
        // Las filas siguientes del MISMO archivo también lo tienen que ver:
        // una razón social repetida en el archivo completa, no duplica.
        porNombre.set(norm(nombre), p);
        if (cuitValido) porCuit.set(cuitValido, p);
        creados.push(nombre);
      }
    });

    /* Un solo registro de auditoría por corrida: 170 filas de "se creó X"
     * taparían cualquier otro cambio del registro. */
    await this.audit.registrar([{
      entidad: 'proveedor', entidadId: 0, ambito: 'Importación del padrón',
      campo: 'Importar proveedores', usuarioId: usuarioId ?? null,
      despues: `${creados.length} creados · ${completados.length} completados · ${saltados.length} saltados`,
    }]);

    return { ok: true, creados, completados, saltados };
  }

  /** El tilde manual de "terminé de migrar este proveedor". */
  async setMigracionLista(id: number, lista: boolean) {
    await this.get(id);
    const [p] = await this.db.update(proveedores)
      .set({ migracionLista: !!lista })
      .where(eq(proveedores.id, id)).returning();
    return p;
  }
}

@Controller('proveedores')
export class ProveedoresController {
  constructor(private readonly svc: ProveedoresService) {}

  @Get() list(@Query('tipo') tipo?: string) { return this.svc.list(tipo); }
  @Get(':id/percepciones') percepciones(@Param('id', ParseIntPipe) id: number) {
    return this.svc.percepciones(id);
  }
  /* Las CUENTAS BANCARIAS no son del padrón que lee medio sistema (26/9/2026):
   * alias y CBU los usan quien administra proveedores y quien arma una cuenta
   * disponible. La caja cobra con la cuenta disponible, que congela su propio
   * alias, así que no pasa por acá. */
  @Permiso('compras.proveedores', 'gastos.proveedores', 'proveedores.padron', 'proveedores.cuentas')
  @Get(':id/cuentas') cuentas(@Param('id', ParseIntPipe) id: number) {
    return this.svc.cuentas(id);
  }
  @Permiso('compras.proveedores', 'gastos.proveedores', 'proveedores.padron')
  @Put(':id/cuentas') setCuentas(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.svc.setCuentas(id, body?.cuentas ?? body);
  }
  @Permiso('compras.proveedores', 'gastos.proveedores', 'proveedores.padron')
  @Post(':id/cuentas') agregarCuenta(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.svc.agregarCuenta(id, body);
  }
  @Permiso('compras.proveedores', 'gastos.proveedores', 'proveedores.padron')
  @Patch(':id/cuentas/:cuentaId') editarCuenta(@Param('id', ParseIntPipe) id: number, @Param('cuentaId', ParseIntPipe) cuentaId: number, @Body() body: any) {
    return this.svc.editarCuenta(id, cuentaId, body);
  }
  /*
   * LAS LECTURAS QUEDAN ABIERTAS Y LAS ESCRITURAS PIDEN PERMISO.
   *
   * El padrón lo lee medio sistema —la cajera eligiendo a quién le pagó cuando
   * llegó el camión, Gastos, el filtro del catálogo—, así que cerrar el `GET`
   * habría roto pantallas de tres módulos. Escribir es otra cosa: el CUIT es lo
   * que usa la bandeja para reconocer de quién es una factura, y borrar un
   * proveedor cascadea sus formatos de compra y con ellos el historial de costos.
   *
   * Las dos claves son un OR porque es UN padrón con flags mercadería/gastos:
   * lo administran los dos mundos.
   */
  @Permiso('compras.proveedores', 'gastos.proveedores', 'proveedores.padron')
  @Put(':id/percepciones') setPercepciones(@Param('id', ParseIntPipe) id: number, @Body() body: any, @Auth() sesion: Sesion) {
    return this.svc.setPercepciones(id, body?.percepciones ?? body, sesion?.usuarioId ?? null);
  }
  @Get(':id') get(@Param('id', ParseIntPipe) id: number) { return this.svc.get(id); }
  @Permiso('compras.proveedores', 'gastos.proveedores', 'proveedores.padron')
  @Post('importar') importar(@Body() dto: ImportarProveedoresDto, @Auth() sesion: Sesion) {
    return this.svc.importar(dto, sesion?.usuarioId ?? null);
  }
  @Permiso('compras.proveedores', 'gastos.proveedores', 'proveedores.padron')
  @Post(':id/migracion') migracion(@Param('id', ParseIntPipe) id: number, @Body() body: any) {
    return this.svc.setMigracionLista(id, !!body?.lista);
  }
  @Permiso('compras.proveedores', 'gastos.proveedores', 'proveedores.padron')
  @Post() create(@Body() dto: UpsertProveedorDto) { return this.svc.create(dto); }
  @Permiso('compras.proveedores', 'gastos.proveedores', 'proveedores.padron')
  @Patch(':id') update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpsertProveedorDto, @Auth() sesion: Sesion) {
    return this.svc.update(id, dto, sesion?.usuarioId ?? null);
  }
  @Permiso('compras.proveedores', 'gastos.proveedores', 'proveedores.padron')
  @Delete(':id') remove(@Param('id', ParseIntPipe) id: number) { return this.svc.remove(id); }
}

@Module({
  imports: [AuditoriaModule, PagosModule],
  controllers: [ProveedoresController],
  providers: [ProveedoresService],
  exports: [ProveedoresService],
})
export class ProveedoresModule {}
