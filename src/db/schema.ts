/**
 * ESQUEMA DE BASE DE DATOS (Drizzle / PostgreSQL)
 * ============================================================================
 * Modela el subsistema de inventario del ERP (Compras + Almacén). Réplica del
 * modelo que hoy vive en el frontend (localStorage), ahora persistido.
 *
 * Modelo de stock SIN LOTE: **Producto × Sucursal × Presentación × Estado**.
 * Convención de columnas: snake_case (configurado en drizzle.config + db.provider).
 */
import {
  pgTable,
  pgEnum,
  serial,
  integer,
  text,
  doublePrecision,
  timestamp,
  boolean,
  jsonb,
  uuid,
  index,
  uniqueIndex,
  date,
  bigint,
  primaryKey,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { RepartoLocal } from '../resultados/reglas';
import type { RenglonPrueba } from '../comprobantes/renglones-prueba';
import type { VentaPorBulto } from '../comprobantes/venta-por-bulto';

/* ---------------- Enums ---------------- */
export const tipoProductoEnum = pgEnum('tipo_producto', ['granel', 'entero']);
/** Cómo se carga el costo de un formato de compra. Ver `producto_proveedores`. */
export const modoCostoEnum = pgEnum('modo_costo', ['lista', 'final']);
/**
 * CICLO DE VIDA DEL PRODUCTO. "No lo traigo más" y "no lo vendo más" son dos
 * decisiones distintas que pasan en momentos distintos, y confundirlas cuesta
 * plata: apagar todo de golpe deja sin vender lo que queda en góndola, y no
 * apagar nada ensucia las compras para siempre.
 *
 *   activo         se compra y se vende, todo normal
 *   discontinuado  NO se compra más (el proveedor lo bajó o se decidió no
 *                  reponer) pero SE SIGUE VENDIENDO hasta agotar el stock
 *   archivado      fuera de catálogo: no se compra ni se vende
 *
 * El camino natural es activo → discontinuado → (se agota) → archivado, y
 * volver es un clic: reactivar conserva TODO (códigos, historial de precios,
 * presentaciones, formatos de compra, cuántas veces venció).
 */
export const estadoProductoEnum = pgEnum('estado_producto', [
  'activo', 'discontinuado', 'archivado',
]);
export const tipoSucursalEnum = pgEnum('tipo_sucursal', ['distribuidora', 'express']);
export const estadoStockEnum = pgEnum('estado_stock', [
  'disponible', 'comprometido', 'retenido', 'defectuoso', 'vencido',
  /**
   * Despachado y todavía no recibido. Queda EN EL ORIGEN: la responsabilidad
   * es del que despachó hasta que el destino firme, y así el inventario total
   * nunca "pierde" mercadería que está arriba de un camión.
   */
  'en_transito',
]);
export const estadoTransferEnum = pgEnum('estado_transferencia', [
  'borrador', 'pendiente', 'preparada', 'transito', 'recibida', 'cancelada',
]);
export const estadoIncidenciaEnum = pgEnum('estado_incidencia', [
  'pendiente', 'revision', 'resuelta',
]);
export const tipoMovEnum = pgEnum('tipo_movimiento', [
  'compra', 'fraccionamiento', 'venta_granel', 'venta_fraccionada', 'devolucion',
  'ajuste', 'merma', 'vencido', 'defectuoso', 'transferencia', 'envio_cafeteria',
  // 0097 · el camino de vuelta: lo que la cafetería ELABORA y manda a una
  // sucursal para venderse en el mostrador. Tipo propio y no 'compra',
  // porque no hay factura ni proveedor: es el otro negocio del mismo dueño.
  'ingreso_cafeteria',
  // 0146 · la mercadería que se llevan los socios (Retiros sin costo): sale del
  // stock sin venta. Tipo propio para que ninguna suma de ventas ni de pérdidas
  // la cuente.
  'retiro',
  // 0202 · los cambios de mercadería con el proveedor: lo que se le manda y lo
  // que repone. Tipo propio: no es venta, ni compra, ni pérdida.
  'cambio_proveedor',
]);
/**
 * Condición frente al IVA. La usan las DOS puntas: en el cliente define la
 * letra del comprobante que emitimos; en el proveedor define si su factura
 * discrimina IVA (un monotributista no lo hace, y asumir 21% infla el total).
 */
export const condicionIvaEnum = pgEnum('condicion_iva', [
  'responsable_inscripto', 'monotributo', 'consumidor_final', 'exento', 'no_categorizado',
]);
export const tipoDocEnum = pgEnum('tipo_doc', ['cuit', 'cuil', 'dni', 'sin_identificar']);
/* Declarado acá arriba (y no en la zona de comprobantes, donde nació) porque
 * desde la 0067 también lo usa `proveedores.letraGasto` — y en JS usar la
 * const antes de su línea es un ReferenceError, no una referencia adelantada. */
export const letraComprobanteEnum = pgEnum('letra_comprobante', ['A', 'B', 'C', 'X']);

/* ---------------- Catálogo base ---------------- */
export const sucursales = pgTable('sucursales', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  tipo: tipoSucursalEnum('tipo').notNull().default('express'),
  /*
   * EL PUNTO DE VENTA DE ARCA DE ESTE LOCAL (0077), cinco dígitos.
   *
   * ARCA declara los puntos de venta contra un DOMICILIO y cada uno lleva su
   * numeración correlativa independiente, así que es de la sucursal y no de la
   * empresa. Vacío = todavía no cargado (cae al de la variable de entorno).
   *
   * `text` y no un número: los ceros a la izquierda son parte del dato.
   */
  puntoVenta: text('punto_venta').notNull().default(''),
  /*
   * FACTURA ELECTRÓNICAMENTE (0124). Se enciende de a una sucursal: solo con
   * esto tildado, ARCA prendido y punto de venta propio se pide CAE. Si no,
   * el local trabaja como antes de ARCA (comprobante interno, sin CAE) — y
   * nunca factura con el punto de venta de otro domicilio.
   */
  facturaElectronica: boolean('factura_electronica').notNull().default(false),
  /*
   * El domicilio COMERCIAL de este local, el que ARCA tiene declarado para su
   * punto de venta. Va impreso en la factura: la de Belgrano 728 tiene que
   * decir Belgrano 728, no el domicilio fiscal de la empresa.
   */
  direccion: text('direccion').notNull().default(''),
  /*
   * EL FONDO FIJO DE CAJA (0111): con cuánto abre la caja y cuánto queda
   * apartado al cerrar para el turno siguiente. Lo carga el superadmin; null =
   * todavía no se fijó (la primera apertura lo fija).
   */
  fondoCaja: doublePrecision('fondo_caja'),
  /*
   * DESACTIVADA (0143): un local que cerró. No se borra (su historial queda y
   * lo sigue nombrando) pero desaparece de todo lo que ofrece elegir un local y
   * nadie puede entrar ni operar en él. Ver `SucursalesService.desactivar`.
   */
  activa: boolean('activa').notNull().default(true),
  desactivadaEn: timestamp('desactivada_en', { withTimezone: true }),
  /**
   * VENDE MAYORISTA (0150): con false, todo a precio minorista. La caja no
   * ofrece el mayorista y el servidor rechaza un renglón a lista mayorista acá.
   * La Distribuidora no lo puede apagar: surte la tienda online, que es mayorista.
   */
  vendeMayorista: boolean('vende_mayorista').notNull().default(true),
  /**
   * LOS DÍAS DE LA SEMANA EN QUE SE CIERRA LA CAJA (0214): 1 = lunes … 7 =
   * domingo; los siete = todos los días. El turno guarda al abrir su último
   * día (`cajaSesiones.cerrarHasta`): cambiar esto no mueve una caja ya
   * abierta. Ver `caja/plazo.ts`.
   */
  diasCierre: integer('dias_cierre').array().notNull().default(sql`'{1,2,3,4,5,6,7}'`),
}, (t) => ({
  /* Dos sucursales con el mismo punto de venta pedirían el mismo próximo
   * número a ARCA y se pisarían. Parcial: el vacío es válido y se repite. */
  uqPuntoVenta: uniqueIndex('uq_sucursal_punto_venta')
    .on(t.puntoVenta)
    .where(sql`${t.puntoVenta} <> ''`),
  /*
   * UNA SOLA DISTRIBUIDORA (0062). `distribuidoraId()` toma la primera con ese
   * tipo, y ese id decide a qué depósito entra una compra sin sucursal y de cuál
   * sale un envío a la Cafetería. Con dos, "la primera" queda a merced del orden
   * de los ids y la mercadería se mueve del lugar equivocado sin que nada avise.
   * Parcial: las express son las que hagan falta.
   */
  uqDistribuidora: uniqueIndex('uq_sucursal_distribuidora')
    .on(t.tipo)
    .where(sql`${t.tipo} = 'distribuidora'`),
}));

/* Los enums de la FICHA COMERCIAL (0068) van acá arriba y no junto al resto
 * del módulo por la misma trampa TDZ que letraComprobanteEnum: `proveedores`
 * los usa y usar un pgEnum antes de su línea de declaración es ReferenceError
 * al cargar el módulo. */
/** Qué documento emite: la "liquidación" es la mitad sin factura (el "remito"
 *  de la app vieja de proveedores). 'mixto' emite las dos. */
export const condicionCompraProvEnum = pgEnum('condicion_compra_prov', ['factura', 'liquidacion', 'mixto']);
/** El medio habitual con el que cobra. 'cta_cte' y 'echeq' son los DIFERIDOS:
 *  la factura confirmada les genera compromiso. NULL = sin definir. */
export const medioHabitualProvEnum = pgEnum('medio_habitual_prov', [
  'efectivo', 'transferencia', 'deposito', 'echeq', 'cta_cte',
]);
/** 'facturas' = cada pago se imputa a facturas puntuales POR EL TOTAL.
 *  'libre' = pagos a cuenta contra la deuda global (proveedores que entregan
 *  y se les va pagando; la antigüedad se calcula por FIFO en el EDOC). */
export const modoCuentaProvEnum = pgEnum('modo_cuenta_prov', ['facturas', 'libre']);
/** Cómo entra un rol a las sucursales (0224): las de su usuario, cualquiera (cambia desde el encabezado) o ninguna. */
export const MODOS_SUCURSAL = ['usuario', 'libre', 'ninguna'] as const;
export const modoSucursalEnum = pgEnum('modo_sucursal', MODOS_SUCURSAL);

/**
 * Proveedor. UNA sola tabla para el que trae mercadería y para el que factura
 * gastos (la luz, el contador, el seguro): es la misma persona jurídica, con un
 * solo CUIT y una sola cuenta corriente. Lo que cambia no es el proveedor sino
 * el DOCUMENTO — comprobante de compra con productos vs. gasto con categoría.
 *
 * Los dos flags son de CLASIFICACIÓN, no de permiso: dicen en qué buscador
 * aparece por defecto. Un fletero que además te vende bolsas es los dos.
 */
export const proveedores = pgTable('proveedores', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  cuit: text('cuit').notNull().default(''),
  // Define si su factura discrimina IVA: de acá sale la alícuota por defecto
  // de los ítems del comprobante. Un monotributista factura sin IVA.
  condicionIva: condicionIvaEnum('condicion_iva').notNull().default('responsable_inscripto'),
  direccion: text('direccion').notNull().default(''),
  telefono: text('telefono').notNull().default(''),
  email: text('email').notNull().default(''),
  /** Vende mercadería que entra al stock (los que ya existían: default true). */
  proveeMercaderia: boolean('provee_mercaderia').notNull().default(true),
  /* `formato_factura` y `plantilla_factura` (0117/0118, la lectura de PDF en el
   * navegador) quedaron sin uso con la lectura por IA (0153): siguen en la base
   * hasta la migración que las borre, pero el código ya no las nombra. */
  /** Factura gastos de la empresa (servicios, fletes, honorarios, alquiler…). */
  proveeGastos: boolean('provee_gastos').notNull().default(false),
  /** De la misma localidad que el negocio (0164): una marca para filtrar, no cambia ninguna cuenta. */
  esLocal: boolean('es_local').notNull().default(false),
  /**
   * La letra que este proveedor factura (0067). Edesur hace siempre la misma:
   * se pregunta UNA vez acá y la carga de gastos la precarga, editable.
   * NULL = sin definir — el formulario usa su default de siempre.
   */
  letraGasto: letraComprobanteEnum('letra_gasto'),
  /** El rubro de gastos que factura (0240): «Cargar gasto» lo elige solo al elegir el proveedor. */
  rubroGastoId: integer('rubro_gasto_id').references((): AnyPgColumn => gastoCategorias.id, { onDelete: 'set null' }),
  /** Es un transporte que trae mercadería de otros proveedores (0244): cada renglón de su factura dice de quién trajo. */
  traeMercaderia: boolean('trae_mercaderia').notNull().default(false),
  /* ---- La ficha comercial (0068, del módulo Proveedores) ---- */
  condicionCompra: condicionCompraProvEnum('condicion_compra').notNull().default('factura'),
  /**
   * Qué parte del valor de la mercadería vende SIN factura, habitualmente
   * (0–100). Es el DEFAULT que precarga el campo homónimo de cada formato de
   * compra nuevo; el que manda para el costo es el del formato. Solo tiene
   * sentido con `condicionCompra` liquidación (100) o mixto (el arreglo real).
   */
  porcSinFactura: doublePrecision('porc_sin_factura').notNull().default(0),
  medioHabitual: medioHabitualProvEnum('medio_habitual'),
  /** Plazo en días cuando el medio habitual es diferido ("Cta cte 15"). */
  diasPago: integer('dias_pago'),
  /**
   * "Menos de $50.000 no me transfieras" (0095). Es la regla del proveedor
   * para las transferencias de clientes a sus cuentas disponibles: cada
   * transferencia tiene que llegar a este piso, salvo la que CIERRA la cuenta
   * (el resto final es lo que es). 0 = sin mínimo.
   */
  minimoTransferencia: doublePrecision('minimo_transferencia').notNull().default(0),
  modoCuenta: modoCuentaProvEnum('modo_cuenta').notNull().default('facturas'),
  /**
   * JUNTA LAS ENTREGAS Y FACTURA A FIN DE MES (0158): cada entrega llega con
   * remito sin IVA (es lo que se le paga) y las facturas del mes se cargan
   * aparte, en «Facturas del mes» — solo fiscales. Sus facturas comunes quedan
   * bloqueadas en Compras: entrarían de nuevo al stock y a la deuda.
   */
  facturaMensual: boolean('factura_mensual').notNull().default(false),
  /** "Cuadré contra el resumen del proveedor hasta esta fecha" — con quién y cuándo. */
  conciliadoHasta: timestamp('conciliado_hasta', { withTimezone: true }),
  conciliadoPor: integer('conciliado_por'),
  conciliadoAt: timestamp('conciliado_at', { withTimezone: true }),
  /**
   * LA MIGRACIÓN DESDE EL SISTEMA VIEJO (0087, 26/8): cuántos productos tiene
   * este proveedor allá ("Productos asociados" de su export) — referencia para
   * mostrar el avance "35 de 64" — y el tilde MANUAL de "terminé con este
   * proveedor". Manual a propósito: el número viejo puede incluir
   * discontinuados que nunca van a migrar; el que sabe si está completo es el
   * que carga.
   */
  productosEsperados: integer('productos_esperados').notNull().default(0),
  migracionLista: boolean('migracion_lista').notNull().default(false),
  /**
   * RECORDATORIOS PARA EL PEDIDO (0181, 19/10/2026): una nota libre por
   * proveedor que se ve siempre en la orden de pedido («mínimo 3 bultos», «no
   * manda los martes»), con quién y cuándo la cambió. Vacía = sin nota.
   */
  notaPedido: text('nota_pedido').notNull().default(''),
  notaPedidoEn: timestamp('nota_pedido_en', { withTimezone: true }),
  notaPedidoPor: integer('nota_pedido_por').references((): AnyPgColumn => usuarios.id, { onDelete: 'set null' }),
});

/**
 * ROLES DINÁMICOS. El rol dejó de ser un enum: es una fila con su lista de
 * permisos (claves del catálogo de roles.module). `['*']` = todos los
 * permisos. `esSistema` = no se puede borrar; el superadmin además no se
 * puede editar — es el que maneja todo.
 */
export const roles = pgTable('roles', {
  id: serial('id').primaryKey(),
  clave: text('clave').notNull().unique(),
  nombre: text('nombre').notNull(),
  descripcion: text('descripcion').notNull().default(''),
  permisos: jsonb('permisos').$type<string[]>().notNull().default([]),
  esSistema: boolean('es_sistema').notNull().default(false),
  /**
   * CÓMO ENTRA A LAS SUCURSALES (0224; antes `sin_sucursal`, 0098). Va en el
   * ROL y no en el usuario porque es una propiedad del puesto, no de la persona.
   *   · usuario: las tildadas en su usuario (ninguna = elige cualquiera) y se queda.
   *   · libre:   cualquiera, y cambia desde el encabezado (como el admin). Solo
   *              dice dónde puede pararse: los permisos son los del rol.
   *   · ninguna: trabaja FUERA de las sucursales (la cafetería): pedirle que
   *              elija una sería pedirle que invente un dato. El login no la
   *              pide y el servidor la ignora aunque la manden.
   * El superadmin cruza siempre (el comodín), diga lo que diga el campo.
   */
  modoSucursal: modoSucursalEnum('modo_sucursal').notNull().default('usuario'),
});

export const usuarios = pgTable('usuarios', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  rolId: integer('rol_id').notNull().references(() => roles.id, { onDelete: 'restrict' }),
  /** Formato `s2:<salt>:<scrypt hex>`. Vacío = sin contraseña definida. */
  passwordHash: text('password_hash').notNull().default(''),
  /** Los usuarios no se borran (están en el historial): se desactivan. */
  activo: boolean('activo').notNull().default(true),
  /*
   * RELEVO DE CAJA (0088): puede tomar la registradora de una sesión ajena
   * ("la cajera se ausenta, cobra el repositor") firmando con su PIN. Es
   * TRAZABILIDAD, no permiso: los permisos siguen siendo los de la sesión.
   */
  relevoCaja: boolean('relevo_caja').notNull().default(false),
  /**
   * DESCUENTO A MANO (0147): hasta cuánto % puede poner a mano en el POS.
   * 0 = no puede (lo de todos al arrancar). Lo del cliente, las ofertas, las
   * listas ganadas y los descuentos con nombre no cuentan. Lo fija el dueño.
   */
  descuentoManualMax: doublePrecision('descuento_manual_max').notNull().default(0),
  /** PIN del relevo, mismo formato que passwordHash. Vacío = sin PIN. */
  pinHash: text('pin_hash').notNull().default(''),
  /**
   * EN QUÉ SUCURSALES PUEDE ENTRAR (0105). Vacía = todas. La administración
   * (admin/superadmin) entra a todas igual: cruza por el selector del encabezado.
   */
  sucursales: jsonb('sucursales').$type<number[]>().notNull().default([]),
  /**
   * HACE LOS DEPÓSITOS A PROVEEDORES (0263). Es de la PERSONA, no del rol: dado
   * por rol entraban todos los de ese puesto. La sesión le suma `depositos.hacer`
   * (ver `conDepositos`). Lo marca quien maneja el Cash Flow.
   */
  haceDepositos: boolean('hace_depositos').notNull().default(false),
});

/**
 * SESIONES — lo que convierte el login en una credencial verificable (0057).
 *
 * Antes el login devolvía el usuario y ahí terminaba: cada request siguiente
 * era anónima. Con esto, el guard global resuelve en cada llamada QUIÉN llama,
 * con qué rol y **desde qué sucursal**.
 *
 * Tres cosas que se ganan por estar en la base y no en un JWT firmado:
 * se puede cortar una sesión antes de que venza (empleado que se va, tablet
 * perdida), los permisos se leen frescos en cada request, y la sucursal vive
 * del lado del servidor — el candado del cajero a su sucursal deja de poder
 * abrirse cambiando un número en la request.
 *
 * `tokenHash`: se guarda el sha256, nunca el token. Un token en claro en la
 * base es una credencial usable con solo tener el backup. No hace falta scrypt
 * porque el token son 32 bytes de aleatorio, no una contraseña adivinable.
 */
export const sesiones = pgTable('sesiones', {
  id: serial('id').primaryKey(),
  tokenHash: text('token_hash').notNull(),
  usuarioId: integer('usuario_id').notNull().references(() => usuarios.id, { onDelete: 'cascade' }),
  /** El contexto de trabajo de TODA la sesión, no un parámetro de cada pantalla. */
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'cascade' }),
  creadaEn: timestamp('creada_en', { withTimezone: true }).notNull().defaultNow(),
  ultimoUso: timestamp('ultimo_uso', { withTimezone: true }).notNull().defaultNow(),
  /**
   * Vence por INACTIVIDAD y se corre hacia adelante con el uso: un vencimiento
   * absoluto corto deja al cajero afuera en mitad del turno, y uno largo deja
   * la caja abierta toda la noche en una máquina compartida.
   */
  expiraEn: timestamp('expira_en', { withTimezone: true }).notNull(),
  /**
   * La ventana DE ESTA sesión (0210): 12 h de inactividad, o 15 días fijos para
   * quien entra desde la app instalada en un equipo que no es terminal de
   * sucursal (ver `SesionesService`).
   */
  vidaHoras: integer('vida_horas').notNull().default(12),
  userAgent: text('user_agent').notNull().default(''),
}, (t) => ({
  ixToken: uniqueIndex('ix_sesiones_token').on(t.tokenHash),
  ixUsuario: index('ix_sesiones_usuario').on(t.usuarioId),
  ixExpira: index('ix_sesiones_expira').on(t.expiraEn),
}));

/**
 * TERMINALES — el equipo sabe en qué sucursal está, así la cajera no tiene que
 * acordarse (0081).
 *
 * EL PROBLEMA QUE RESUELVE. La sucursal se elegía a mano en el login, de un
 * desplegable que venía **precargado con la primera de la lista** (la
 * Distribuidora). La cajera de Express 2 que no tocaba ese campo entraba en la
 * Distribuidora sin haber elegido nada, y a partir de ahí vendía descontando
 * stock del local equivocado. Y lo peor: **el cierre de caja no lo detecta**,
 * porque el arqueo es internamente coherente —vendió, cobró, contó su cajón y
 * la diferencia da cero—; lo que queda roto es el stock de dos locales y la
 * plata física anotada en otro lado. Desde ARCA es peor todavía: cada sucursal
 * tiene su punto de venta con numeración propia y su domicilio impreso, así que
 * una factura mal emitida consume un número que no vuelve y **sale con el
 * domicilio de otro local**, con CAE y sin poder borrarse.
 *
 * POR QUÉ EL EQUIPO Y NO LA PERSONA. Las cajeras **rotan** entre locales, así
 * que asignarles una sucursal obligaría a reasignarlas a mano todos los días.
 * La PC de Express 2, en cambio, está siempre en Express 2. Se ata el dato a lo
 * que está clavado y no a lo que se mueve.
 *
 * POR QUÉ NO POR IP, que sería lo natural. Porque cuando se corta internet las
 * cajeras **siguen vendiendo con los datos de su celular**: la IP pasa a ser la
 * del operador móvil, cambia sola y dos locales pueden verse iguales. Peor
 * todavía, el aviso saltaría justo los días de más quilombo, y un aviso que
 * suena cuando no corresponde enseña a ignorar todos los avisos. El token de la
 * terminal, en cambio, **vive en el navegador y no en la red**: funciona igual
 * con fibra, con el repetidor de la Distribuidora o colgado de un celular.
 *
 * `tokenHash`: mismo criterio que `sesiones` —se guarda el sha256, nunca el
 * token—, aunque acá el token no da privilegios: solo dice DÓNDE está parado el
 * equipo, y elegir sucursal hoy ya es libre. Se hashea igual porque el backup
 * de la base no tiene por qué contener credenciales de ningún tipo.
 */
export const terminales = pgTable('terminales', {
  id: serial('id').primaryKey(),
  /** Cómo la llama la gente del local: "Caja 1", "Mostrador", "La del fondo". */
  nombre: text('nombre').notNull(),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull(),
  /** Dar de baja un equipo sin borrarlo: el login vuelve a preguntar la sucursal. */
  activa: boolean('activa').notNull().default(true),
  creadaEn: timestamp('creada_en', { withTimezone: true }).notNull().defaultNow(),
  creadaPor: integer('creada_por').references(() => usuarios.id, { onDelete: 'set null' }),
  /* Para reconocer en la lista cuál es cuál y detectar la que dejó de usarse
   * (una notebook que se llevaron, un navegador que se reinstaló). */
  ultimoUso: timestamp('ultimo_uso', { withTimezone: true }),
  ultimoAgente: text('ultimo_agente').notNull().default(''),
}, (t) => ({
  ixToken: uniqueIndex('ix_terminales_token').on(t.tokenHash),
  ixSucursal: index('ix_terminales_sucursal').on(t.sucursalId),
}));

/* ==================================================================== *
 * CATÁLOGOS DEL PRODUCTO — marca, categoría › subcategoría, etiquetas
 * ==================================================================== *
 * Antes eran texto suelto dentro de `productos`. Como entidades con id:
 * renombrar deja de romper nada, "Cachafaz" y "CACHAFAZ" dejan de ser dos
 * marcas distintas, y las reglas que apuntan a una marca sobreviven al cambio
 * de nombre. El costo es una tabla más; la ganancia es que el catálogo no se
 * ensucia solo.
 *
 * Se dan de baja (`activa: false`), no se borran: hay productos y ventas
 * viejas que los referencian y tienen que seguir siendo explicables.
 */

export const marcas = pgTable('marcas', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  activa: boolean('activa').notNull().default(true),
}, (t) => ({
  uq: uniqueIndex('uq_marca_nombre').on(t.nombre),
}));

export const categorias = pgTable('categorias', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  activa: boolean('activa').notNull().default(true),
}, (t) => ({
  uq: uniqueIndex('uq_categoria_nombre').on(t.nombre),
}));

/** Segundo nivel. Cuelga de una categoría: el desplegable se filtra por ella. */
export const subcategorias = pgTable('subcategorias', {
  id: serial('id').primaryKey(),
  categoriaId: integer('categoria_id').notNull().references(() => categorias.id, { onDelete: 'cascade' }),
  nombre: text('nombre').notNull(),
  activa: boolean('activa').notNull().default(true),
}, (t) => ({
  // El mismo nombre puede repetirse en otra categoría ("Tradicionales" en
  // Alfajores y en Galletitas): la unicidad es por par, no global.
  uq: uniqueIndex('uq_subcategoria_nombre').on(t.categoriaId, t.nombre),
}));

/** Transversales a la categoría: SIN TACC, SIN AZÚCAR, VEGANO, ORGÁNICO. */
export const etiquetas = pgTable('etiquetas', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  /** Color del chip. Vacío = el neutro del tema. */
  color: text('color').notNull().default(''),
  activa: boolean('activa').notNull().default(true),
}, (t) => ({
  uq: uniqueIndex('uq_etiqueta_nombre').on(t.nombre),
}));

export const productos = pgTable('productos', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  /** Texto libre que amplía el nombre; no participa de la búsqueda por código. */
  descripcion: text('descripcion').notNull().default(''),

  /* Códigos ------------------------------------------------------------ *
   * Tres, y cada uno identifica algo distinto:
   *   codigoPropio  el SKU interno, el que se tipea cuando no hay etiqueta
   *   codigoBarras  el EAN de la unidad de venta
   *   dun           el EAN-14 del BULTO cerrado (caja/pallet)
   * Los tres son únicos cuando no están vacíos, y además no pueden pisarse
   * entre sí ni contra los de las presentaciones: si dos cosas responden al
   * mismo código, el escáner de la caja queda sin desempate. Eso lo valida el
   * servicio, porque cruza dos tablas y ningún índice lo puede expresar. */
  codigoPropio: text('codigo_propio').notNull().default(''),
  codigoBarras: text('codigo_barras').notNull().default(''),
  /**
   * LOS CÓDIGOS DE BARRAS QUE TUVO (0241): la mercadería vieja sigue en la
   * góndola con el código anterior y se tiene que seguir encontrando. Ver
   * `productos/codigos-anteriores.ts`. Índice GIN en la migración.
   */
  codigosAnteriores: text('codigos_anteriores').array().notNull().default(sql`'{}'::text[]`),
  dun: text('dun').notNull().default(''),
  /** Cuántas unidades trae el bulto que identifica el DUN. */
  unidadesPorBulto: doublePrecision('unidades_por_bulto').notNull().default(1),

  /* Cartel de góndola (0083) --------------------------------------------- *
   * Lo que dice el cartel que ve el CLIENTE en el estante, para que no tenga
   * que preguntarle el precio al cajero. El nombre del catálogo sirve para
   * buscar y facturar —"Aceite de oliva intenso lata x500ml"— pero en un cartel
   * a un metro de distancia no se lee: ahí va "Aceite Oliva Intenso 500ml", o a
   * veces solo la marca para toda una góndola.
   *
   * SE GUARDAN PARA NO RETIPEARLOS. Los carteles se rehacen cada vez que cambia
   * un precio, así que si el texto viviera solo en la impresión habría que
   * reescribirlo en cada actualización — y el que tiene que reescribir 20
   * carteles termina imprimiendo el nombre largo.
   *
   * NULL Y '' SIGNIFICAN COSAS DISTINTAS, y por eso son nullable:
   *   null → no se personalizó: el cartel usa la marca / el nombre del producto
   *   ''   → se vació a propósito: esa línea NO se imprime
   * Sin esa diferencia no se podría hacer el cartel de la marca sola, que es
   * justamente uno de los casos que se pidieron. */
  etiquetaMarca: text('etiqueta_marca'),
  etiquetaNombre: text('etiqueta_nombre'),

  /* Clasificación ------------------------------------------------------ */
  marcaId: integer('marca_id').references(() => marcas.id, { onDelete: 'set null' }),
  categoriaId: integer('categoria_id').references(() => categorias.id, { onDelete: 'set null' }),
  subcategoriaId: integer('subcategoria_id').references(() => subcategorias.id, { onDelete: 'set null' }),

  iva: doublePrecision('iva').notNull().default(21),
  tipo: tipoProductoEnum('tipo').notNull().default('entero'),

  /* Ciclo de vida ------------------------------------------------------ *
   * Ver `estadoProductoEnum`. El producto NO se borra: se da de baja y se
   * puede reactivar — es el principio del sistema ("lo que está en uso se
   * desactiva, no se borra"), que hasta la 0051 cumplían las marcas, las
   * listas y las ofertas pero no el producto, que es el que más historia
   * acumula. Eliminar de verdad queda solo para el que no tiene NINGUNA
   * huella (un duplicado del importador, un alta con el dedo). */
  estado: estadoProductoEnum('estado').notNull().default('activo'),
  /** Lo dio de baja su MARCA al inhabilitarse (0135): al habilitarla, vuelve a activo. */
  bajaPorMarca: boolean('baja_por_marca').notNull().default(false),
  /** Cuándo pasó al estado actual: da el "discontinuado hace 8 meses". */
  estadoDesde: timestamp('estado_desde', { withTimezone: true }),
  /**
   * CUÁNDO NACIÓ EL PRODUCTO (0084). Es lo que separa un producto NUEVO de un
   * REINGRESO en las novedades del pedido: nuevo es el que se CREÓ hace poco y
   * entró a stock; el que ya existía y volvió a entrar es un reingreso, aunque
   * un local nunca lo haya tenido (corrección del dueño, 25/8/2026 — la
   * definición anterior era relativa al local y marcaba NUEVO el catálogo
   * entero para una sucursal recién sumada).
   *
   * La migración deja a TODOS los existentes con fecha vieja a propósito: no
   * hay registro real de sus altas, y adivinar marcaría NUEVO de más — que es
   * la forma más rápida de que el chip se deje de mirar.
   */
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  /** Por qué se dio de baja. Lo lee quien decide si vale la pena reactivarlo. */
  motivoBaja: text('motivo_baja').notNull().default(''),
  /**
   * El "SOLO STOCK" del sistema viejo: granel que NO se vende suelto — existe
   * únicamente para fraccionarse. La Pimienta de Jamaica llega 1 kg y se
   * fracciona entera en 20 paquetes de 50 g: el POS no tiene que poder vender
   * "0,5 kg de pimienta suelta", solo sus paquetes. El candado vive en la
   * venta (API) y el POS ni la ofrece suelta.
   */
  soloFraccionar: boolean('solo_fraccionar').notNull().default(false),
  /**
   * USO EXCLUSIVO DE CAFETERÍA (Coffit, 0089): mercadería que la distribuidora
   * compra y guarda solo para mandarle a la cafetería (la Serenísima que no va
   * a la góndola). Es stock normal en todo — compra, existencias, conteos,
   * vencimientos, envíos — pero NO SE VENDE en el mostrador: el POS lo bloquea
   * y la venta lo revalida (el catálogo se cachea al abrir la caja, así que el
   * candado de verdad es el del confirm). Destildar la marca lo vuelve
   * vendible; por eso es un campo de la ficha y no una etiqueta blanda.
   */
  soloCafeteria: boolean('solo_cafeteria').notNull().default(false),
  /**
   * LO ELABORA LA CAFETERÍA (0097). La medialuna, el sándwich, el café
   * molido: entran al catálogo por un envío de ENTRADA de la cafetería y se
   * venden en el mostrador como cualquier otro producto.
   *
   * Es lo INVERSO de `soloCafeteria` y no se pisan: aquel dice "esto no se
   * vende acá", este dice "esto no se compra acá". Un producto marcado así
   * NO tiene formato de compra ni proveedor —su costo lo declara la
   * cafetería en cada envío— y es la lista blanca de lo que un envío de
   * entrada puede traer: sin eso, cualquiera mandaría harina "desde la
   * cafetería" y el costo declarado pisaría el costo real del proveedor.
   */
  origenCafeteria: boolean('origen_cafeteria').notNull().default(false),
  /**
   * CUÁNTO LE CUESTA A LA CAFETERÍA HACERLO (0099). Solo tiene sentido con
   * `origenCafeteria`: es el costo de algo que no se compra, así que no sale
   * de ningún formato de compra ni de ningún proveedor — lo declara ella.
   *
   * Es el costo de REFERENCIA, no el del documento: el envío lo propone y
   * después CONGELA en el renglón el que se haya usado. Cambiarlo acá no toca
   * lo ya enviado, que es lo que hace que la rentabilidad de un período
   * cerrado no se mueva nunca.
   */
  costoCafeteria: doublePrecision('costo_cafeteria').notNull().default(0),
  /**
   * Cuándo se tocó ese número por última vez. NULA = nunca se cargó, que es
   * distinto de "vale cero". Solo se mueve cuando el valor CAMBIA: volver a
   * guardar lo mismo no reinicia el reloj, si no el dato no serviría para lo
   * único que sirve — ver cuál quedó viejo.
   */
  costoCafeteriaActualizado: timestamp('costo_cafeteria_actualizado', { withTimezone: true }),
  stockMin: doublePrecision('stock_min').notNull().default(0),
  /**
   * Redondeo de góndola propio. NULL = hereda el de configuración, que es lo
   * normal: así el redondeo se define una vez y solo se toca en el producto
   * que necesita otra cosa.
   */
  redondeo: integer('redondeo'),
  /*
   * % DE MERMA AL FRACCIONAR (0110): lo que se pierde al llenar paquetes. Solo
   * afecta el COSTO de los paquetes (y con él, su precio si va por margen):
   * costo del paquete = costo del kilo × kilos ÷ (1 − merma). 0 = sin merma.
   */
  merma: doublePrecision('merma').notNull().default(0),

  /* Tienda ------------------------------------------------------------- */
  /**
   * `publicado` quedó SIN uso en el sitio: el criterio de publicación es tener
   * precio en la lista Mayorista (regla del módulo Web). Se conserva la columna
   * por si algún día hace falta un veto manual, pero nada la lee.
   */
  publicado: boolean('publicado').notNull().default(false),
  /** Id del producto en la tienda externa. Genérico a propósito: hoy WooCommerce. */
  idExterno: text('id_externo').notNull().default(''),
  /**
   * Foto para el sitio web por URL EXTERNA. Vacío = se usa la imagen subida en
   * el módulo Web (`web_imagenes`) y, si tampoco hay, la genérica del sitio.
   */
  imagenUrl: text('imagen_url').notNull().default(''),
  /** Aparece en el carrusel "Destacados" del sitio. Se marca en el módulo Web. */
  destacado: boolean('destacado').notNull().default(false),
  /**
   * Piso de stock para la venta ONLINE: cuando el disponible de la
   * Distribuidora llega a este número, el sitio muestra "Sin stock" — lo que
   * queda se prioriza para fraccionar o para la venta minorista del mostrador.
   * 0 = sin piso (disponible hasta la última unidad). Se ajusta por producto
   * en el módulo Web.
   */
  webStockMin: doublePrecision('web_stock_min').notNull().default(0),
  /**
   * CONTROL DE STOCK DE ESTE PRODUCTO (0129, 3/10/2026). Tres estados:
   *   null  → como la configuración general (`controlStockGranel` /
   *           `controlStockEnteros`, según su tipo) — lo de siempre
   *   true  → se controla SIEMPRE, aunque la llave general esté apagada
   *   false → NO se controla, aunque la llave general esté prendida
   * Vale para el producto y sus paquetes. La lee UNA sola regla
   * (`stockSinControl` en inventario.service) y se cambia solo por
   * `PATCH /productos/:id/control-stock`, que deja el cambio en la auditoría.
   */
  controlStock: boolean('control_stock'),

  // Proveedor "activo" (con el que vino la última vez); define costo y precios.
  /*
   * NO hay `proveedorActivoId`: el proveedor que define el costo se deduce del
   * FORMATO DE COMPRA marcado con `usarParaPrecio`. Tener las dos cosas era
   * tener dos fuentes de verdad para el mismo dato, y con varios formatos por
   * proveedor el id del proveedor ya no alcanza para saber cuál manda.
   */
}, (t) => ({
  ixCodigo: index('ix_productos_codigo').on(t.codigoBarras),
  ixPropio: index('ix_productos_codigo_propio').on(t.codigoPropio),
  ixMarca: index('ix_productos_marca').on(t.marcaId),
  ixCategoria: index('ix_productos_categoria').on(t.categoriaId),
  // Parciales: el vacío es "sin código" y puede repetirse cuanto haga falta.
  uqPropio: uniqueIndex('uq_producto_codigo_propio').on(t.codigoPropio).where(sql`${t.codigoPropio} <> ''`),
  uqBarras: uniqueIndex('uq_producto_codigo_barras').on(t.codigoBarras).where(sql`${t.codigoBarras} <> ''`),
  uqDun: uniqueIndex('uq_producto_dun').on(t.dun).where(sql`${t.dun} <> ''`),
}));

/** Etiquetas de un producto (N a N). */
export const productoEtiquetas = pgTable('producto_etiquetas', {
  id: serial('id').primaryKey(),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'cascade' }),
  etiquetaId: integer('etiqueta_id').notNull().references(() => etiquetas.id, { onDelete: 'cascade' }),
}, (t) => ({
  uq: uniqueIndex('uq_producto_etiqueta').on(t.productoId, t.etiquetaId),
  ixEtiqueta: index('ix_producto_etiquetas_etiqueta').on(t.etiquetaId),
}));

/**
 * Presentaciones (tamaños fraccionables) de un producto a granel.
 *
 * La presentación define UNA sola cosa: **el tamaño**, o sea cuánto granel
 * consume cada paquete. Nada de plata vive acá.
 *
 * Tuvo un `recargo` (lo que se cobraba de más por fraccionar) porque el precio
 * era derivado de la madre: precio por kg de la lista × tamaño × recargo. Se
 * borró en la 0053: el paquete tiene **formato de venta propio** en
 * `producto_listas`, con su markup o su precio fijo, su caja por N y su mínimo,
 * igual que un producto. Un solo recargo no alcanzaba para expresar el
 * mostrador — y, peor, las 73 madres sin listas de venta dejaban a sus paquetes
 * sin precio real (el cálculo se caía al costo neto).
 *
 *     costo del paquete = costoNeto/kg × tamKg          ← sigue derivado
 *     precio            = su fila de producto_listas    ← ahora es propio
 */
export const presentaciones = pgTable('presentaciones', {
  id: serial('id').primaryKey(),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'cascade' }),
  tamKg: doublePrecision('tam_kg').notNull(),
  // Cada tamaño fraccionado lleva su propia etiqueta, así que su propio código.
  codigoBarras: text('codigo_barras').notNull().default(''),
}, (t) => ({
  ixCodigo: index('ix_presentaciones_codigo').on(t.codigoBarras),
  uqCodigo: uniqueIndex('uq_presentacion_codigo_barras').on(t.codigoBarras).where(sql`${t.codigoBarras} <> ''`),
  // "Los paquetes de este producto": se pregunta al fraccionar, al cotizar un
  // renglón y al armar el catálogo. Sin índice era recorrer la tabla entera.
  ixProducto: index('ix_presentaciones_producto').on(t.productoId),
}));

/* Costo de un producto según cada proveedor (descuento y flete en %). */
export const productoProveedores = pgTable('producto_proveedores', {
  id: serial('id').primaryKey(),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'cascade' }),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'cascade' }),
  /**
   * Unidades que trae el formato. "Caja x12" → 12. Es lo que permite comparar
   * dos proveedores que venden el mismo producto en bultos distintos: el costo
   * unitario los pone en la misma escala.
   */
  cantidad: doublePrecision('cantidad').notNull().default(1),
  /**
   * EL DISPLAY DENTRO DEL BULTO (0203), optativo y solo de los enteros:
   * unidades que trae UN display («display x12»). Los displays por bulto se
   * derivan (`cantidad` ÷ esto) y valen si dan justo (`displaysDe` en pricing).
   * No cambia el costo: sigue siendo del bulto y el unitario sale de `cantidad`.
   */
  porDisplay: doublePrecision('por_display'),
  /** Costo de lista del BULTO entero, sin descuentos ni flete. */
  costo: doublePrecision('costo').notNull().default(0),
  /**
   * Escala de descuentos del proveedor ("treinta y diez y cinco"). Se aplican
   * EN CASCADA, no se suman: 30 y 10 es 37%, no 40%. Por eso son cuatro campos
   * y no uno — así se cargan tal como los da el proveedor.
   */
  descuento: doublePrecision('descuento').notNull().default(0),
  descuento2: doublePrecision('descuento2').notNull().default(0),
  descuento3: doublePrecision('descuento3').notNull().default(0),
  descuento4: doublePrecision('descuento4').notNull().default(0),
  flete: doublePrecision('flete').notNull().default(0),
  /** Comisión del proveedor SIN FACTURA, % sobre la mercadería sin IVA (0157): va entera al costo. */
  comision: doublePrecision('comision').notNull().default(0),
  /**
   * De dónde sale el costo:
   *   'lista' — se carga el costo de lista y el sistema aplica descuentos y flete
   *   'final' — se carga directo el costo final CON IVA y se deriva hacia atrás
   *
   * Es un interruptor explícito a propósito. El sistema viejo cambiaba de modo
   * cuando el costo de lista quedaba en 0: alguien lo borraba para corregir un
   * tipeo y cambiaba el cálculo de todo el producto sin enterarse.
   */
  modoCosto: modoCostoEnum('modo_costo').notNull().default('lista'),
  /** Solo en modo 'final': costo del bulto CON IVA, tal como lo factura el proveedor. */
  costoFinal: doublePrecision('costo_final').notNull().default(0),
  /**
   * Qué parte del valor viene SIN FACTURA (0–100, 0072). 100 = liquidación
   * pura, 50 = mitad y mitad. Parte el costo en dos: el real (valúa stock y
   * pérdidas) y la base del precio, a la que la parte sin factura entra sin el
   * IVA que el negocio absorbe al vender — el "17,36%" del sistema viejo,
   * calculado por alícuota en vez de tipeado. Ver `costosFormato` en pricing.
   */
  porcSinFactura: doublePrecision('porc_sin_factura').notNull().default(0),
  /**
   * Este formato es el que define el costo con el que se calcula el precio de
   * venta. Uno solo por producto: el servicio lo garantiza al guardar.
   */
  usarParaPrecio: boolean('usar_para_precio').notNull().default(false),
  /**
   * El código con el que ESTE proveedor identifica al producto. Va acá y no en
   * `productos` porque el mismo artículo tiene un código distinto en cada
   * proveedor: ponerlo en el producto obligaría a elegir cuál de todos guardar.
   */
  codigoProveedor: text('codigo_proveedor').notNull().default(''),
}, (t) => ({
  // SIN índice único de (producto, proveedor): el mismo proveedor puede vender
  // el mismo producto en dos formatos (caja x12 y caja x24), y son dos filas.
  ixProducto: index('ix_producto_proveedores_producto').on(t.productoId),
  ixProveedor: index('ix_producto_proveedores_proveedor').on(t.proveedorId),
}));

/**
 * MAPEO APRENDIDO: el código del artículo EN LA FACTURA del proveedor → nuestro
 * producto. Es lo que hace que la lectura del PDF reconozca "33800 SALMON NAT
 * TROZOS" la segunda vez: la primera lo asocia el admin a mano en el alta, y al
 * GUARDAR el comprobante el sistema lo recuerda. Si se cancela, no se aprende.
 *
 * NO es lo mismo que `productoProveedores.codigoProveedor`: aquel es dato
 * curado del catálogo, y en la práctica vino del sistema viejo con corrimientos
 * (la factura real dice 10206 donde el catálogo dice 10200 para el mismo
 * artículo). Este se aprende de facturas CONFIRMADAS por una persona, y por eso
 * resuelve PRIMERO. Un mapeo mal aprendido se corrige solo: en la próxima
 * factura el admin cambia el producto del renglón y el guardado lo pisa.
 */
export const proveedorArticulos = pgTable('proveedor_articulos', {
  id: serial('id').primaryKey(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'cascade' }),
  /** El código tal como lo imprime la factura. */
  codigo: text('codigo').notNull(),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'cascade' }),
  /** La última descripción vista en el papel, para poder auditar el mapeo. */
  descripcion: text('descripcion').notNull().default(''),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  uqCodigo: uniqueIndex('uq_proveedor_articulo').on(t.proveedorId, t.codigo),
}));

/** De dónde salió un cambio de costo. Define cómo se lee la auditoría. */
export const origenCostoEnum = pgEnum('origen_costo', [
  'alta', 'manual', 'masiva', 'recepcion', 'reversion',
]);

/**
 * HISTORIAL DE COSTOS — append-only.
 * ============================================================================
 * `producto_proveedores` guarda el costo VIGENTE (desnormalizado, porque se lee
 * en cada cálculo de precio). Esta tabla guarda cómo se llegó hasta ahí.
 *
 * Cada fila lleva el valor anterior Y el nuevo. Es redundante a propósito:
 *  - deshacer es restaurar los `*Anterior` de la fila, sin buscar la anterior;
 *  - la fila se entiende sola al leerla ("pasó de 700 a 784").
 *
 * `lote` agrupa una actualización masiva: revertir = revertir el lote entero.
 */
export const productoProveedorCostos = pgTable('producto_proveedor_costos', {
  id: serial('id').primaryKey(),
  productoProveedorId: integer('producto_proveedor_id').notNull()
    .references(() => productoProveedores.id, { onDelete: 'cascade' }),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  costoAnterior: doublePrecision('costo_anterior').notNull().default(0),
  descuentoAnterior: doublePrecision('descuento_anterior').notNull().default(0),
  fleteAnterior: doublePrecision('flete_anterior').notNull().default(0),
  costo: doublePrecision('costo').notNull().default(0),
  descuento: doublePrecision('descuento').notNull().default(0),
  flete: doublePrecision('flete').notNull().default(0),
  // EL BULTO (0108): kg o unidades del formato antes y después. Nulo = esta
  // fila no tocó el bulto. Sin esto, anular una factura con el bulto mal
  // tipeado dejaba el $/kg —y la góndola— multiplicados.
  cantidadAnterior: doublePrecision('cantidad_anterior'),
  cantidad: doublePrecision('cantidad'),
  // El "precio final" del bulto en los formatos en modo final (0108): nulo =
  // esta fila no lo tocó.
  costoFinalAnterior: doublePrecision('costo_final_anterior'),
  costoFinal: doublePrecision('costo_final'),
  // La comisión del proveedor (0157): nula = esta fila no la tocó.
  comisionAnterior: doublePrecision('comision_anterior'),
  comision: doublePrecision('comision'),
  origen: origenCostoEnum('origen').notNull().default('manual'),
  // Cambio de PROVEEDOR ACTIVO. Mueve el precio tanto como un cambio de costo,
  // así que se audita en la misma tabla: sin esto, el historial no puede
  // explicar por qué cambió un precio. Nulos = esta fila no tocó el activo.
  activoAnterior: integer('activo_anterior'),
  activoNuevo: integer('activo_nuevo'),
  motivo: text('motivo').notNull().default(''),
  lote: text('lote').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  // Comprobante que originó el cambio, cuando vino de una recepción.
  comprobanteId: integer('comprobante_id'),
}, (t) => ({
  ixEntrada: index('ix_ppc_entrada').on(t.productoProveedorId, t.fecha),
  ixLote: index('ix_ppc_lote').on(t.lote),
}));

/* ==================================================================== *
 * FORMATO DE VENTA — cómo se vende cada producto
 * ==================================================================== *
 * El negocio NO se maneja por listas globales: se maneja por producto. La misma
 * lista "Mayorista 1" puede ir al 30% en un producto y al 50% en otro, así que
 * el markup NO puede vivir en la lista — vive en la fila producto × lista.
 *
 *   modalidades_venta   Agrupación visual: "Minorista", "Mayorista". Solo una
 *                       carpeta; no lleva markup ni condiciones.
 *   listas_venta        IDENTIDAD nada más: número + nombre dentro de la
 *                       modalidad, y el `orden` de preferencia. Ni un precio.
 *   producto_listas     EL FORMATO DE VENTA. Una fila = "este producto se vende
 *                       en esta lista, con este markup". Sin fila, el producto
 *                       NO se vende en esa lista (y punto: nada se hereda).
 *   reglas_marca        La ÚNICA regla global, porque alcanza a muchos
 *                       productos a la vez: "12 unidades de Coca-Cola habilitan
 *                       la modalidad Mayorista".
 *
 * Las tres puertas de acceso a una lista son un OR: la tiene asignada el
 * cliente, o el ticket llegó al mínimo de unidades del producto, o una regla de
 * marca (o el monto, que se configura aparte) desbloqueó su modalidad. Si el
 * producto no tiene fila en ninguna lista de la modalidad desbloqueada, no pasa
 * nada: no hay nada que asignarle.
 */

/**
 * Por qué un renglón terminó con la lista que tiene. Es lo que después permite
 * auditar si alguien está regalando precio mayorista a mano.
 */
export const origenListaEnum = pgEnum('origen_lista', [
  'base',      // el piso: la lista por defecto del sistema
  'cliente',   // una de las predeterminadas del cliente
  'auto',      // llegó al mínimo de unidades de ESE producto
  'manual',    // la eligió una persona
  'marca',     // una regla de marca desbloqueó la modalidad
  'monto',     // el monto del ticket la desbloqueó
  'bulto',     // el ticket lleva el bulto cerrado del producto (0127)
  /*
   * La casa se lo prometió por escrito (0061): el renglón viene de un
   * presupuesto confirmado y vigente, y se cobra al precio con el que se
   * cotizó aunque el de hoy sea otro. Es un origen propio y no 'manual'
   * porque son cosas opuestas: uno es un precio respaldado por un documento
   * y el otro es alguien tocándolo en el mostrador.
   */
  'presupuesto',
]);

export const modalidadesVenta = pgTable('modalidades_venta', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  orden: integer('orden').notNull().default(0),
  activa: boolean('activa').notNull().default(true),
});

/**
 * La lista es pura identidad. Todo lo que es plata o condición propia del
 * producto está en `producto_listas`.
 */
export const listasVenta = pgTable('listas_venta', {
  id: serial('id').primaryKey(),
  modalidadId: integer('modalidad_id').notNull().references(() => modalidadesVenta.id, { onDelete: 'cascade' }),
  /**
   * Número dentro de la modalidad ("Mayorista 1"). NO se reordena ni se
   * reutiliza: es parte de la identidad que referencian clientes y ventas
   * viejas. Dar de baja = `activa: false`, nunca renumerar.
   */
  numero: integer('numero').notNull(),
  nombre: text('nombre').notNull(),
  /** Preferencia: entre las listas que el renglón habilita, gana el orden menor. */
  orden: integer('orden').notNull().default(0),
  activa: boolean('activa').notNull().default(true),
  /**
   * El mínimo de unidades se cuenta entre los productos de la MISMA MARCA con
   * el MISMO PRECIO en esta lista, no por producto (0260, la ESPECIAL X3:
   * «2 Coca Original + 1 Zero = 3»).
   */
  combinaMarca: boolean('combina_marca').notNull().default(false),
}, (t) => ({
  uqNumero: uniqueIndex('uq_lista_modalidad_numero').on(t.modalidadId, t.numero),
  ixOrden: index('ix_listas_venta_orden').on(t.orden),
}));

/**
 * FORMATO DE VENTA de **lo que se vende**. La fila ES la habilitación: existe =
 * se vende así. No hay `disponible` porque borrar la fila dice lo mismo con una
 * sola verdad.
 *
 * "Lo que se vende" son DOS cosas y por eso `presentacionId` (0053):
 *
 *   presentacion_id NULL  el producto tal cual entra: la unidad, o el granel
 *                         por kg. Es el caso de siempre.
 *   presentacion_id = N   un PAQUETE fraccionado ("Lentejas · 500 g"), que se
 *                         cotiza solo: su markup, su caja por N, su mínimo y su
 *                         código. El costo sigue derivado de la madre
 *                         (costoNeto/kg × tamKg), el precio ya no.
 *
 * Misma tabla a propósito: un solo motor de precio (`precioVentaFila`), una sola
 * validación de códigos, un solo historial. Con una tabla aparte, la derivación
 * markup/precio-fijo y el redondeo de góndola habrían quedado escritos dos
 * veces — y cuando una regla de plata se escribe dos veces, una ya está mal.
 */
/** Cómo se define el precio de un formato de venta. */
export const modoPrecioEnum = pgEnum('modo_precio', [
  'markup',   // % sobre el costo neto: el precio acompaña al costo
  'precio',   // precio FINAL definido a mano: no se mueve aunque cambie el costo
]);

export const productoListas = pgTable('producto_listas', {
  id: serial('id').primaryKey(),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'cascade' }),
  /**
   * NULL = el producto tal cual. Con id = el paquete fraccionado que se cotiza
   * solo. `productoId` viaja igual en las filas de paquete (es el de su madre):
   * así "todo el formato de venta de esta familia" sigue siendo UNA consulta.
   */
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'cascade' }),
  listaId: integer('lista_id').notNull().references(() => listasVenta.id, { onDelete: 'cascade' }),
  /**
   * En cuántas unidades se vende este formato: 1 = por unidad (minorista),
   * 12 = por caja de 12 (mayorista). Es del PAR producto×lista — el mismo
   * alfajor se vende suelto en minorista y por caja en mayorista. En un paquete
   * son paquetes: "caja de 12 bolsas de 500 g".
   */
  unidades: doublePrecision('unidades').notNull().default(1),
  /**
   * Código de barras PROPIO del formato (el EAN de la caja). Escanearlo en la
   * caja carga las `unidades` del formato de una vez.
   */
  codigoBarras: text('codigo_barras').notNull().default(''),
  /** Cómo se define el precio (ver enum). */
  modoPrecio: modoPrecioEnum('modo_precio').notNull().default('markup'),
  /** % sobre el costo neto. Solo manda en modo 'markup'. */
  markup: doublePrecision('markup').notNull().default(0),
  /**
   * Precio FINAL (con IVA) del FORMATO completo, en modo 'precio': es el
   * número del cartel — "caja x12 $10.000". No se le aplica redondeo de
   * góndola: es la voluntad exacta del que lo fijó.
   */
  precioFijo: doublePrecision('precio_fijo').notNull().default(0),
  /**
   * Mínimo de unidades del producto en el ticket para habilitarla por sí sola.
   * 0 = sin puerta propia: se llega por el cliente, por regla de marca o por
   * monto. Se mide en CANTIDADES (no en pesos), que es lo que la hace estable
   * y permite aplicarla sin intervención.
   */
  unidadesMinimas: doublePrecision('unidades_minimas').notNull().default(0),
}, (t) => ({
  /*
   * DOS únicos parciales, no uno solo con la presentación adentro: en Postgres
   * los NULL son distintos entre sí, así que (5, NULL, 3) entraría dos veces y
   * la madre tendría dos precios para la misma lista.
   */
  uq: uniqueIndex('uq_producto_lista').on(t.productoId, t.listaId).where(sql`${t.presentacionId} IS NULL`),
  uqPres: uniqueIndex('uq_presentacion_lista').on(t.presentacionId, t.listaId).where(sql`${t.presentacionId} IS NOT NULL`),
  ixProd: index('ix_producto_listas_producto').on(t.productoId),
  ixPres: index('ix_producto_listas_presentacion').on(t.presentacionId),
  uqCodigo: uniqueIndex('uq_producto_lista_codigo').on(t.codigoBarras).where(sql`${t.codigoBarras} <> ''`),
}));

/**
 * Regla de marca: la única condición GLOBAL, porque por definición alcanza a
 * muchos productos. Desbloquea una MODALIDAD entera, no una lista: cada
 * producto entra con la lista de esa modalidad que tenga cargada, y el que no
 * tenga ninguna sigue con su precio de siempre.
 *
 * Pueden convivir varias (Coca-Cola desde 12, Quilmes desde 6).
 */
export const reglasMarca = pgTable('reglas_marca', {
  id: serial('id').primaryKey(),
  /**
   * Apunta a la marca por id, no por texto: renombrar "Coca Cola" a
   * "Coca-Cola" no puede desarmar la regla en silencio, y no hay que
   * normalizar acentos ni mayúsculas para comparar.
   */
  marcaId: integer('marca_id').notNull().references(() => marcas.id, { onDelete: 'cascade' }),
  unidadesMinimas: doublePrecision('unidades_minimas').notNull().default(0),
  modalidadId: integer('modalidad_id').notNull().references(() => modalidadesVenta.id, { onDelete: 'cascade' }),
  activa: boolean('activa').notNull().default(true),
}, (t) => ({
  uq: uniqueIndex('uq_regla_marca').on(t.marcaId, t.modalidadId),
}));

/* ==================================================================== *
 * EVOLUCIÓN DE PRECIOS — el precio de venta a lo largo del tiempo
 * ==================================================================== *
 * El precio no se edita: se DERIVA (costo × markup, redondeado). Por eso no
 * hay ningún evento natural de "cambió el precio" — cambia porque se movió una
 * palanca en otro lado. Esta tabla lo convierte en un hecho registrable:
 * después de cada operación que puede mover precios, un snapshot compara el
 * precio derivado actual contra el último registrado y anota SOLO lo que
 * cambió.
 *
 * Se guarda el precio FINAL (con IVA y redondeo de góndola): es el número de
 * la etiqueta, que es del que se habla cuando alguien pregunta "¿cuánto
 * aumentó?".
 */
export const origenPrecioEnum = pgEnum('origen_precio', [
  'inicial',         // primera vez que el producto×lista tiene precio
  'costo',           // cambió el costo del proveedor (manual/masiva/recepción)
  'formato_compra',  // se editó el formato de compra (cantidad, descuentos, flete…)
  'formato_venta',   // se editó el markup o las listas del producto
  'activacion',      // cambió QUÉ formato fija el precio
  'reversion',       // se deshizo un lote de costos
]);

export const precioHistorial = pgTable('precio_historial', {
  id: serial('id').primaryKey(),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'cascade' }),
  /** 0218: NULL = el producto suelto; con id = el precio de ESE paquete fraccionado. */
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'cascade' }),
  listaId: integer('lista_id').notNull().references(() => listasVenta.id, { onDelete: 'cascade' }),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  /** Null = alta: no había precio anterior contra el cual medir el %. */
  precioAnterior: doublePrecision('precio_anterior'),
  precio: doublePrecision('precio').notNull().default(0),
  origen: origenPrecioEnum('origen').notNull().default('costo'),
  detalle: text('detalle').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  ixProducto: index('ix_precio_historial_producto').on(t.productoId, t.fecha),
  ixFecha: index('ix_precio_historial_fecha').on(t.fecha),
}));

/* ==================================================================== *
 * OFERTAS — promociones del punto de venta
 * ==================================================================== *
 * Una oferta = un TIPO (la mecánica), un ALCANCE (a qué artículos les toca) y
 * CONDICIONES de vigencia (fechas, días, sucursales, medio de pago).
 *
 * La MISMA regla de oro del formato de venta: las mecánicas que se miden sobre
 * CANTIDADES (3×2, 2ª unidad, pack) son estables y se aplican solas; la de
 * MONTO del ticket se mide sobre pesos —aplicarla baja el total y podría
 * des-calificarse a sí misma— así que se SUGIERE y el cajero la aplica con un
 * clic.
 *
 * Por renglón aplica UNA sola oferta: la de mayor beneficio. Sin esa regla,
 * apilar promociones vuelve el ticket inexplicable (y el margen, negativo).
 */

export const tipoOfertaEnum = pgEnum('tipo_oferta', [
  'porcentaje',     // X% de descuento en el alcance
  'precio_fijo',    // precio de oferta por unidad (final, con IVA)
  'nxm',            // llevá N pagá M (3×2)
  'segunda_unidad', // 2ª unidad con X% de descuento
  'pack',           // N unidades por $X (final, con IVA)
  'combo',          // conjunto de productos DISTINTOS por $X (final, con IVA)
  'ticket',         // X% al total desde $monto — se sugiere, nunca sola
  'cantidad',       // desde N unidades del grupo (mezclando sabores), precio entre minorista y mayorista (0259)
]);

export const alcanceOfertaEnum = pgEnum('alcance_oferta', [
  'producto', 'marca', 'categoria', 'etiqueta',
  /**
   * UN paquete fraccionado ("Lentejas 500 g"), sin tocar el kilo suelto ni los
   * otros tamaños. Existe desde la 0054, cuando el paquete empezó a cotizarse
   * solo: antes la única forma de ponerlo en oferta era ponerle la oferta a la
   * madre, que se la aplicaba a todo.
   */
  'presentacion',
]);

export const ofertas = pgTable('ofertas', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  tipo: tipoOfertaEnum('tipo').notNull(),

  /* Parámetros de la mecánica: cada tipo usa los suyos y el resto queda en 0.
   * Columnas explícitas y no un JSON: el formulario y la validación saben
   * exactamente qué existe, y una consulta SQL puede leerlos sin parsear. */
  porcentaje: doublePrecision('porcentaje').notNull().default(0),   // porcentaje / segunda_unidad / ticket
  /** Precio FINAL (con IVA): es el número del cartel. El motor deriva el neto. */
  precio: doublePrecision('precio').notNull().default(0),           // precio_fijo / pack / combo
  lleva: doublePrecision('lleva').notNull().default(0),             // nxm / pack: N
  paga: doublePrecision('paga').notNull().default(0),               // nxm: M
  montoMinimo: doublePrecision('monto_minimo').notNull().default(0), // ticket

  /* Vigencia. Nulos/vacíos = sin límite. */
  desde: timestamp('desde', { withTimezone: true }),
  hasta: timestamp('hasta', { withTimezone: true }),
  /** Máscara de 7 chars lunes→domingo ('1111100' = hábiles). '' = todos. */
  dias: text('dias').notNull().default(''),
  /** Ids de sucursal en CSV. '' = todas. Chico y estable: no amerita tabla. */
  sucursales: text('sucursales').notNull().default(''),
  /** Medios de pago con que vale, CSV. '' = cualquiera. La de ticket: todo el ticket; las demás (3/12/2026): la parte en oferta. */
  mediosPago: text('medios_pago').notNull().default(''),

  /**
   * SOBRE QUÉ LISTAS DE PRECIO CORRE. Ids en CSV, '' = todas (0065).
   *
   * Reemplazó a `solo_precio_base`, que era un sí/no y solo sabía decir "que no
   * se sume al precio ya negociado de un mayorista". Esa protección sigue
   * disponible —se tilda únicamente la lista de mostrador— y ahora además se
   * puede lo que antes era imposible: una promo SOLO para Mayorista 1.
   *
   * Se compara contra la lista con la que el renglón quedó cotizado, no contra
   * el origen: si alguien lo pasó a mano a esa lista, está en esa lista.
   */
  listas: text('listas').notNull().default(''),
  /**
   * Cuando el alcance se resuelve por la MADRE (producto, marca, categoría o
   * etiqueta), ¿entran también sus paquetes fraccionados?
   *
   * Arranca APAGADO. Antes de la 0054 entraban siempre, pero por arrastre: el
   * motor compara el `productoId` del renglón y el de un paquete es el de su
   * madre. Con el paquete cotizándose solo, eso era un descuento que nadie
   * decidió. El alcance `presentacion` no mira este tilde: apunta al paquete a
   * propósito.
   */
  incluyeFraccionados: boolean('incluye_fraccionados').notNull().default(false),
  activa: boolean('activa').notNull().default(true),
  /**
   * OFERTA POR VENCIMIENTO (0187, 20/10/2026): para rematar mercadería por
   * vencer. Se marca sola al armarla desde Almacén › Vencimientos y se puede
   * tildar a mano; Ventas › Ofertas filtra por esto.
   */
  porVencer: boolean('por_vencer').notNull().default(false),
  /**
   * LA MANEJAN LAS REGLAS DE VENCIMIENTO (0188): la armó el sistema con la regla
   * del rango y la escala solo. Si una persona la edita, pasa a manual y el
   * sistema no la vuelve a tocar (salvo «Volver a la regla»).
   */
  autoVencimiento: boolean('auto_vencimiento').notNull().default(false),
  /** Cuándo se sacó la foto del stock al empezar (0189), aunque no haya dado filas. Null = todavía no. */
  fotoStockEn: timestamp('foto_stock_en', { withTimezone: true }),
  /** Quién la creó y cuándo (0187). Nulos en las anteriores: no se registraba. */
  creadoPor: integer('creado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).defaultNow(),
});

/** A qué artículos alcanza. Varias filas = unión (cualquiera la habilita). */
export const ofertaAlcances = pgTable('oferta_alcances', {
  id: serial('id').primaryKey(),
  ofertaId: integer('oferta_id').notNull().references(() => ofertas.id, { onDelete: 'cascade' }),
  tipo: alcanceOfertaEnum('tipo').notNull(),
  refId: integer('ref_id').notNull(),
}, (t) => ({
  uq: uniqueIndex('uq_oferta_alcance').on(t.ofertaId, t.tipo, t.refId),
}));

/** Componentes de un COMBO: qué productos y cuántos arman el conjunto. */
export const ofertaComponentes = pgTable('oferta_componentes', {
  id: serial('id').primaryKey(),
  ofertaId: integer('oferta_id').notNull().references(() => ofertas.id, { onDelete: 'cascade' }),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'cascade' }),
  cantidad: doublePrecision('cantidad').notNull().default(1),
}, (t) => ({
  uq: uniqueIndex('uq_oferta_componente').on(t.ofertaId, t.productoId),
}));

/**
 * Listas predeterminadas del cliente. Puede tener varias: al cotizar se prueban
 * por `listas_venta.orden` y gana la primera que el renglón califique.
 */
export const clienteListas = pgTable('cliente_listas', {
  id: serial('id').primaryKey(),
  clienteId: integer('cliente_id').notNull().references(() => clientes.id, { onDelete: 'cascade' }),
  listaId: integer('lista_id').notNull().references(() => listasVenta.id, { onDelete: 'cascade' }),
}, (t) => ({
  uq: uniqueIndex('uq_cliente_lista').on(t.clienteId, t.listaId),
}));

/* ---------------- Stock (Producto × Sucursal × Presentación × Estado) ---------------- */
export const stock = pgTable('stock', {
  id: serial('id').primaryKey(),
  /**
   * `restrict`, no cascade (0051): borrar un producto NO puede hacer
   * desaparecer existencias en silencio. El borrado real limpia antes las
   * filas en CERO (que no son información) y si queda cantidad, el candado
   * explícito del servicio corta con un mensaje entendible.
   */
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'cascade' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'cascade' }),
  estado: estadoStockEnum('estado').notNull().default('disponible'),
  cantidad: doublePrecision('cantidad').notNull().default(0),
}, (t) => ({
  /*
   * Sin este índice, cada consulta de existencias recorría la tabla ENTERA.
   * Se lee en cada carga del sistema y en cada venta (para saber si hay), así
   * que es de las más consultadas que hay. El orden de las columnas sigue al
   * de las consultas: primero se filtra por sucursal, después por producto.
   */
  ixSucProd: index('ix_stock_suc_prod').on(t.sucursalId, t.productoId),
  /*
   * Y por producto solo: es como se lee la foto de un producto después de
   * moverle stock (todas sus sucursales y estados, `fotoProducto`), que pasa
   * en cada fraccionamiento y cada movimiento manual.
   */
  ixProd: index('ix_stock_prod').on(t.productoId),
}));

/* ---------------- Movimientos (registro inmutable de altas/bajas) ---------------- */
export const movimientos = pgTable('movimientos', {
  id: serial('id').primaryKey(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  tipo: tipoMovEnum('tipo').notNull(),
  productoId: integer('producto_id').references(() => productos.id, { onDelete: 'set null' }),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'set null' }),
  signo: integer('signo').notNull().default(0),
  cantidad: doublePrecision('cantidad').notNull().default(0),
  unidad: text('unidad').notNull().default(''),
  motivo: text('motivo').notNull().default(''),
  presLabel: text('pres_label').notNull().default(''),
  estadoDesde: estadoStockEnum('estado_desde'),
  estadoHacia: estadoStockEnum('estado_hacia'),
  sucursalDestinoId: integer('sucursal_destino_id').references(() => sucursales.id, { onDelete: 'set null' }),
  vencimiento: timestamp('vencimiento', { withTimezone: true }),
  /**
   * Costo unitario CONGELADO al momento del movimiento (0 = no valuado).
   * Solo lo llenan las bajas por pérdida (merma / vencido / defectuoso): son
   * las que un reporte suma en pesos, y valuarlas al costo del día en que se
   * mira cambiaría retroactivamente un período ya cerrado.
   */
  costoUnitario: doublePrecision('costo_unitario').notNull().default(0),
  proveedorNombre: text('proveedor_nombre').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  refTransferenciaId: integer('ref_transferencia_id'),
  refIncidenciaId: integer('ref_incidencia_id'),
  /** El ajuste que nació de un control de stock apunta a su sesión (0066). */
  refConteoId: integer('ref_conteo_id'),
  descripcion: text('descripcion').notNull().default(''),
}, (t) => ({
  /*
   * ESTA TABLA NO TENÍA NI UN ÍNDICE, y es la que el propio código describe
   * como "crece sin techo": guarda cada alta y cada baja de mercadería desde
   * el día uno.
   *
   * La consultan el historial de movimientos (filtrando por producto y por
   * sucursal) y el catálogo público de la tienda, que busca los reingresos de
   * los últimos 14 días. Sin índice, cada una de esas consultas lee la tabla
   * completa de punta a punta — y cuanto más vieja la instalación, más tarda.
   * Es lento de a poco: no se nota el primer mes y ahoga al año.
   *
   * `fecha` va al revés (desc) porque siempre se pide lo último primero.
   */
  ixProdFecha: index('ix_mov_prod_fecha').on(t.productoId, t.fecha.desc()),
  ixSucTipoFecha: index('ix_mov_suc_tipo_fecha').on(t.sucursalId, t.tipo, t.fecha.desc()),
  /*
   * PRODUCTOS SIN MOVIMIENTO (0142): «la última venta de este producto EN
   * ESTE local» y «el último pase que entró o salió» son una sola lectura.
   * Sin ellos, cada pregunta recorría el producto en todos los locales.
   */
  ixProdSucFecha: index('ix_mov_prod_suc_fecha').on(t.productoId, t.sucursalId, t.fecha.desc()),
  ixPases: index('ix_mov_pases').on(t.productoId, t.sucursalId, t.fecha.desc()).where(sql`${t.tipo} = 'transferencia' AND ${t.signo} <> 0`),
  /* Gerencia › Auditoría (0144): ajustes y bajas del período. */
  ixAjustes: index('ix_mov_ajustes').on(t.fecha.desc())
    .where(sql`${t.tipo} IN ('ajuste', 'merma', 'vencido', 'defectuoso') AND ${t.signo} <> 0`),
}));

/* ---------------- Historial de fraccionamiento (0102) ---------------- */
/**
 * Las personas que fraccionan, sin usuario ni clave: el puesto trabaja con una
 * cuenta compartida. No se borran (el historial las nombra), se desactivan.
 * `sucursalId` null = trabaja en cualquier sucursal. El nombre es único sin
 * mirar mayúsculas (índice sobre `lower(btrim(nombre))`, en la migración).
 */
export const fraccionOperadores = pgTable('fraccion_operadores', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  activo: boolean('activo').notNull().default(true),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * El REGISTRO de fraccionado, como un comprobante: cabecera + renglones, y un
 * registro puede traer varios productos. `origen`: manual | correccion |
 * pedido. `kg` y `paquetes` van con SIGNO (una corrección puede devolver kilos
 * al granel) y desnormalizados para pintar la fila; los totales salen de los
 * renglones.
 */
export const fraccionamientos = pgTable('fraccionamientos', {
  id: serial('id').primaryKey(),
  /** Cuándo se HIZO. Asentado después, es el comienzo de ese turno. */
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  turno: text('turno').$type<'manana' | 'tarde'>().notNull(),
  /** Cuándo se CARGÓ. Igual a `fecha` si se cargó en el momento. */
  registradoEn: timestamp('registrado_en', { withTimezone: true }).notNull().defaultNow(),
  origen: text('origen').$type<'manual' | 'correccion' | 'pedido'>().notNull(),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  operadorId: integer('operador_id').references(() => fraccionOperadores.id, { onDelete: 'restrict' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  kg: doublePrecision('kg').notNull().default(0),
  paquetes: integer('paquetes').notNull().default(0),
  transferenciaId: integer('transferencia_id').references(() => transferencias.id, { onDelete: 'set null' }),
  motivo: text('motivo').notNull().default(''),
}, (t) => ({
  ixFecha: index('ix_fracc_fecha').on(t.fecha.desc(), t.id.desc()),
  ixSucFecha: index('ix_fracc_suc_fecha').on(t.sucursalId, t.fecha.desc()),
  ixOperFecha: index('ix_fracc_oper_fecha').on(t.operadorId, t.fecha.desc()),
}));

/**
 * Qué producto, de qué tamaño y cuántos paquetes. El tamaño se CONGELA al
 * fraccionar. `movimientoId`: el movimiento de stock de ese producto.
 */
export const fraccionamientoItems = pgTable('fraccionamiento_items', {
  id: serial('id').primaryKey(),
  fraccionamientoId: integer('fraccionamiento_id').notNull().references(() => fraccionamientos.id, { onDelete: 'cascade' }),
  productoId: integer('producto_id').references(() => productos.id, { onDelete: 'set null' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'set null' }),
  tamKg: doublePrecision('tam_kg').notNull(),
  paquetes: integer('paquetes').notNull(),
  movimientoId: integer('movimiento_id').references(() => movimientos.id, { onDelete: 'set null' }),
}, (t) => ({
  ixProd: index('ix_fracc_items_prod').on(t.productoId, t.fraccionamientoId),
}));

/* ---------------- Pedidos de fraccionado de la Distribuidora (0169) ---------------- */
/**
 * La Distribuidora se pide paquetes a sí misma (15/10/2026, pedido del dueño):
 * una lista de qué armar para su propia góndola. NO mueve stock: el stock se
 * mueve recién cuando el fraccionador registra lo que fraccionó desde el
 * pedido, y en esa misma transacción el pedido pasa a `hecho` y apunta al
 * registro (`fraccionamientoId`), que es donde se ve lo que de verdad se armó.
 */
export const fraccionPedidos = pgTable('fraccion_pedidos', {
  id: serial('id').primaryKey(),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'restrict' }),
  /** 0170: lo pide la caja (`caja`) o es la lista propia de la Distribuidora. */
  origen: text('origen').$type<'distribuidora' | 'caja'>().notNull().default('distribuidora'),
  /** `armando`, `rechazado` y `cancelado` (0171) son solo de la caja (0170). */
  estado: text('estado').$type<'pendiente' | 'armando' | 'hecho' | 'rechazado' | 'cancelado'>().notNull().default('pendiente'),
  observaciones: text('observaciones').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
  /** Cuándo y quién lo cerró: hecho o, en la caja, rechazado o cancelado. */
  hechoEn: timestamp('hecho_en', { withTimezone: true }),
  hechoPor: integer('hecho_por').references(() => usuarios.id, { onDelete: 'set null' }),
  fraccionamientoId: integer('fraccionamiento_id').references(() => fraccionamientos.id, { onDelete: 'set null' }),
  /** Caja (0170): quién lo tomó, con qué operador, el motivo del rechazo y cuándo el cajero vio cómo terminó. */
  tomadoEn: timestamp('tomado_en', { withTimezone: true }),
  tomadoPor: integer('tomado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  operadorId: integer('operador_id').references(() => fraccionOperadores.id, { onDelete: 'set null' }),
  motivo: text('motivo').notNull().default(''),
  vistoEn: timestamp('visto_en', { withTimezone: true }),
  /** 0172: cancelado mientras se armaba → fraccionado decidió (asentó lo armado o «no armé nada»). */
  cancelacionResueltaEn: timestamp('cancelacion_resuelta_en', { withTimezone: true }),
}, (t) => ({
  ixEstado: index('ix_fracc_pedidos_estado').on(t.estado, t.creadoEn.desc()),
  ixCajaUsuario: index('ix_fracc_pedidos_caja_usuario').on(t.usuarioId, t.creadoEn.desc()).where(sql`${t.origen} = 'caja'`),
}));

/** Qué paquete y cuántos. El tamaño se congela: si mañana se borra el paquete, el pedido sigue diciendo qué se pidió. */
export const fraccionPedidoItems = pgTable('fraccion_pedido_items', {
  id: serial('id').primaryKey(),
  pedidoId: integer('pedido_id').notNull().references(() => fraccionPedidos.id, { onDelete: 'cascade' }),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'cascade' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'set null' }),
  tamKg: doublePrecision('tam_kg').notNull(),
  paquetes: integer('paquetes').notNull(),
  /** 0171: la caja canceló este renglón (no se borra: queda en el registro y «Listo» no lo arma). */
  canceladoEn: timestamp('cancelado_en', { withTimezone: true }),
  /** 0174: fraccionado no lo preparó porque no hay stock (se desmarca mientras el pedido siga abierto). */
  sinStockEn: timestamp('sin_stock_en', { withTimezone: true }),
}, (t) => ({
  ixPedido: index('ix_fracc_pedido_items_pedido').on(t.pedidoId),
}));

/* ---------------- Control de stock (0066) ---------------- */
/**
 * El físico contra el virtual, como SESIÓN de trabajo: dura horas, se
 * interrumpe y la siguen personas distintas — el mismo problema del pedido de
 * mercadería y la misma solución. La sesión es DEL LOCAL, no de cada cajero.
 *
 * Las cuatro reglas que la forma sostiene (decisiones del dueño, 15/8/2026):
 *
 *  1. LA LISTA SE CONGELA AL ABRIR: la sesión nace con sus renglones (los de
 *     los filtros elegidos) en pendiente. Se cuenta la góndola de esa noche,
 *     no el catálogo vivo.
 *  2. POR DIFERENCIA, NUNCA ABSOLUTO: cada línea guarda el disponible del
 *     instante en que se contó. La discrepancia contado−virtual es un hecho
 *     que no caduca; pisar el stock con el contado resucitaría lo vendido
 *     entre contar y aplicar. Y como el control se hace con el local CERRADO,
 *     cualquier movimiento en el medio es una alarma, no un caso normal.
 *  3. CIEGO POR DEFECTO: se cuenta lo que hay, no lo que dice el sistema. Lo
 *     impone la API — una columna escondida en pantalla se lee con F12.
 *  4. LO NO CONTADO QUEDA COMO ESTÁ: jamás se pone en cero un pendiente.
 */
export const estadoConteoEnum = pgEnum('estado_conteo', ['en_curso', 'cerrado', 'aplicado', 'descartado']);

export const conteos = pgTable('conteos', {
  id: serial('id').primaryKey(),
  // RESTRICT: un conteo aplicado es historia contable de la sucursal.
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'restrict' }),
  nombre: text('nombre').notNull().default(''),
  /** Los filtros del alcance, congelados como texto humano ("Marca CUMANA"). */
  alcance: text('alcance').notNull().default(''),
  /** Quién responde por el conteo, escrito a mano al abrirlo (0154): puede no tener usuario. */
  responsable: text('responsable').notNull().default(''),
  ciego: boolean('ciego').notNull().default(true),
  estado: estadoConteoEnum('estado').notNull().default('en_curso'),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  cerradoEn: timestamp('cerrado_en', { withTimezone: true }),
  aplicadoEn: timestamp('aplicado_en', { withTimezone: true }),
  aplicadoPor: integer('aplicado_por').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  ixSucursal: index('ix_conteos_sucursal').on(t.sucursalId, t.estado),
}));

export const conteoItems = pgTable('conteo_items', {
  id: serial('id').primaryKey(),
  conteoId: integer('conteo_id').notNull().references(() => conteos.id, { onDelete: 'cascade' }),
  // RESTRICT: el conteo ES huella, y "eliminar" un producto existe solo para
  // el que no dejó ninguna (criterio de 0051).
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'restrict' }),
  /** Nombre y tamaño congelados al abrir: el reporte viejo se relee igual. */
  nombre: text('nombre').notNull().default(''),
  presLabel: text('pres_label').notNull().default(''),
  unidad: text('unidad').notNull().default('u'),
  /** NULL = pendiente. El 0 es un conteo real ("no hay ninguno"). */
  contado: doublePrecision('contado'),
  /** El disponible del instante del conteo: con esto la diferencia no caduca. */
  virtualAlContar: doublePrecision('virtual_al_contar'),
  contadoPor: integer('contado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  contadoEn: timestamp('contado_en', { withTimezone: true }),
  /** Marcado desde el reporte: diferencia grande → volver a la góndola. */
  recontar: boolean('recontar').notNull().default(false),
}, (t) => ({
  ixConteo: index('ix_conteo_items_conteo').on(t.conteoId),
  // COALESCE porque dos NULL no chocan en un UNIQUE: la madre es UNA fila.
  uqForma: uniqueIndex('uq_conteo_items_forma').on(t.conteoId, t.productoId, sql`COALESCE(${t.presentacionId}, 0)`),
}));

/* ---------------- Transferencias entre sucursales ---------------- */
/**
 * Transferencia entre sucursales — modelo PULL: la arma el DESTINO (el local
 * que necesita mercadería) y el origen la prepara, despacha y el solicitante
 * la recibe contando lo que llegó.
 *
 * El stock acompaña los estados:
 *   borrador    el que pide lo está ARMANDO (0055): no toca stock y el origen
 *               no lo ve — nadie prepara algo que se sigue escribiendo. Hay
 *               uno solo por ruta (índice parcial, 0056) porque el pedido es
 *               del LOCAL: el cajero que entra sigue la lista del anterior
 *   pendiente   documento de demanda: NO toca stock
 *   preparada   el origen la armó: disponible → comprometido (reserva)
 *   transito    salió: comprometido → en_transito (sigue siendo del origen)
 *   recibida    en_transito baja por lo RECIBIDO; el destino lo suma a
 *               disponible; la diferencia vuelve a comprometido en el origen
 *               atada a una incidencia automática
 */
export const transferencias = pgTable('transferencias', {
  id: serial('id').primaryKey(),
  /** Serie TR: se asigna al ENVIAR. Un borrador no tiene código todavía. */
  codigo: text('codigo').notNull().default(''),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  origenId: integer('origen_id').notNull().references(() => sucursales.id, { onDelete: 'restrict' }),
  destinoId: integer('destino_id').notNull().references(() => sucursales.id, { onDelete: 'restrict' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  estado: estadoTransferEnum('estado').notNull().default('pendiente'),
  /** Notas del circuito ("faltó espacio en el flete") — es columna y filtro en Operaciones. */
  observaciones: text('observaciones').notNull().default(''),
  /**
   * PREPARACIÓN EN DOS LISTAS. En el estado `preparada` (fase "En preparación")
   * el pedido se divide por tipo de producto: ENTEROS para el preparador y
   * GRANEL para el fraccionador. Cada encargado confirma la suya cuando la
   * mercadería está apartada — y ESE es el momento en que se reserva el stock
   * (disponible → comprometido). El despacho exige las dos confirmaciones.
   */
  enterosListo: boolean('enteros_listo').notNull().default(false),
  granelListo: boolean('granel_listo').notNull().default(false),
  /**
   * ENVÍO SIN PEDIDO (0272): lo cargó el ORIGEN, nadie se lo pidió. Nace
   * `preparada`, con todo su stock reservado y las listas confirmadas, y
   * despacharlo es el visto bueno de administración.
   */
  esEnvio: boolean('es_envio').notNull().default(false),
});

export const transferenciaItems = pgTable('transferencia_items', {
  id: serial('id').primaryKey(),
  transferenciaId: integer('transferencia_id').notNull().references(() => transferencias.id, { onDelete: 'cascade' }),
  /** `restrict` (0051): un remito viejo no puede quedar mutilado en silencio. */
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'set null' }),
  cantidad: doublePrecision('cantidad').notNull().default(0),
  /**
   * Lo que el origen PREPARÓ de verdad. Arranca igual a `cantidad` (lo pedido)
   * y el encargado lo ajusta durante la preparación: "pidieron 20, hay 14".
   * Es la cantidad que se reserva, se despacha y contra la que se recibe.
   */
  cantidadPreparada: doublePrecision('cantidad_preparada').notNull().default(0),
  /**
   * Lo que el destino CONTÓ al recibir. Null = todavía no se recibió. La
   * diferencia contra `cantidadPreparada` es lo que genera la incidencia automática.
   */
  cantidadRecibida: doublePrecision('cantidad_recibida'),
  /** Renglón que el ORIGEN sumó durante la preparación (llegó mercadería a último momento). */
  agregado: boolean('agregado').notNull().default(false),
  /** Observación del renglón: por qué va otra cantidad, o por qué se agregó. */
  motivo: text('motivo').notNull().default(''),
  /**
   * Costo neto unitario CONGELADO al despachar. Es lo que permite valuar la
   * operación "a costo" meses después aunque el costo del producto haya
   * cambiado — el remito viejo tiene que decir siempre lo mismo.
   */
  costoUnitario: doublePrecision('costo_unitario').notNull().default(0),
}, (t) => ({
  /*
   * Los renglones de un pedido. El borrador se guarda entero en cada
   * autoguardado (borrar los de ese pedido, insertar los nuevos) y cada
   * remito los lee al listar: sin índice, cada una de esas era recorrer TODOS
   * los renglones de TODOS los pedidos de la historia.
   */
  ixTransferencia: index('ix_transferencia_items_transferencia').on(t.transferenciaId),
}));

export const transferenciaHist = pgTable('transferencia_hist', {
  id: serial('id').primaryKey(),
  transferenciaId: integer('transferencia_id').notNull().references(() => transferencias.id, { onDelete: 'cascade' }),
  estado: estadoTransferEnum('estado').notNull(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  // Mismo motivo que los renglones: el historial se lee por pedido.
  ixTransferencia: index('ix_transferencia_hist_transferencia').on(t.transferenciaId),
}));

/* ---------------- Incidencias ---------------- */
export const incidencias = pgTable('incidencias', {
  id: serial('id').primaryKey(),
  codigo: text('codigo').notNull().default(''),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  tipo: text('tipo').notNull(),
  estado: estadoIncidenciaEnum('estado').notNull().default('pendiente'),
  responsableId: integer('responsable_id').references(() => usuarios.id, { onDelete: 'set null' }),
  motivo: text('motivo').notNull().default(''),
  /** `restrict` (0051): la incidencia es historia — no se borra por arrastre. */
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'cascade' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'set null' }),
  cantidad: doublePrecision('cantidad').notNull().default(0),
  unidad: text('unidad').notNull().default(''),
  resolucion: text('resolucion'),
  fechaResolucion: timestamp('fecha_resolucion', { withTimezone: true }),
  activa: boolean('activa').notNull().default(true),
  /* ---- VENTA SIN STOCK (0096) ----------------------------------------
   * La caja vendió algo que el sistema daba por agotado. No es un error del
   * sistema —vendió lo que se le pidió— sino la prueba de que el inventario
   * tenía MENOS de lo que había en la góndola, y hay que ir a contar.
   *
   * `cantidad` guarda la DIFERENCIA (lo que no estaba), igual que en el
   * faltante de una transferencia; estos tres dicen de dónde salió esa
   * diferencia, que es lo único con lo que se puede investigar después.
   */
  /** La venta que lo destapó. `set null`: la venta no se borra nunca, pero la
   *  incidencia es historia y no puede depender de que siga existiendo. */
  ventaId: integer('venta_id').references(() => ventas.id, { onDelete: 'set null' }),
  /** Cuánto decía el sistema que había JUSTO ANTES de esa venta. */
  disponibleAntes: doublePrecision('disponible_antes').notNull().default(0),
  /** Cuánto se vendió en ese renglón (cantidad + disponibleAntes = vendido). */
  vendido: doublePrecision('vendido').notNull().default(0),
}, (t) => ({
  /* Al anular una venta hay que encontrar y cerrar las suyas. */
  ixVenta: index('ix_incidencias_venta').on(t.ventaId),
  /* El listado trae SIEMPRE todas las abiertas y solo las últimas resueltas
   * (ver `incidenciasVigentes`): sin este índice, acotar costaba recorrer la
   * tabla entera — justo lo que acotar vino a evitar. */
  ixEstado: index('ix_incidencias_estado').on(t.estado, t.id),
}));

/**
 * STOCK CONTROLADO (0159): por sucursal y forma, la ÚLTIMA vez que su stock
 * quedó en lo real (control aplicado, ajuste a mano o ajuste de una venta sin
 * stock). Una venta sin stock de algo que nunca se controló no es un hallazgo:
 * el negativo es del número cargado, no de la góndola. Dato derivado: se va
 * con su producto, presentación o sucursal.
 */
export const stockControlado = pgTable('stock_controlado', {
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'cascade' }),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'cascade' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'cascade' }),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  /** De dónde salió, en palabras: «el control de stock «Marca X»», «un ajuste a mano». */
  origen: text('origen').notNull().default(''),
}, (t) => ({
  // COALESCE porque dos NULL no chocan en un UNIQUE: la madre es UNA fila.
  uqForma: uniqueIndex('uq_stock_controlado').on(t.sucursalId, t.productoId, sql`COALESCE(${t.presentacionId}, 0)`),
}));

/* ---------------- Facturación / comprobantes de compra ---------------- */
/**
 * Tipos de comprobante de COMPRA.
 *
 * `liquidacion` es el único NO FISCAL de la lista, y existe por un caso real:
 * hay proveedores que entregan mitad facturado y mitad sin factura. Esa segunda
 * mitad **entró al depósito y hay que pagarla**, así que tiene que estar en el
 * sistema o el stock y la deuda quedan mintiendo — pero NO lleva IVA, no tiene
 * CAE y no puede aparecer en nada fiscal.
 *
 * Por qué un tipo propio y no una factura con letra X ni un flag `fiscal:false`:
 * lo que importa es qué pasa cuando alguien se olvida. Con un tipo aparte, toda
 * consulta que pide "facturas" la excluye sola y hay que **optar por incluirla**;
 * con una letra o un flag, todo la incluye por defecto y hay que acordarse de
 * sacarla — y ese olvido infla el IVA computado, que es el lado caro del error.
 */
export const tipoComprobanteEnum = pgEnum('tipo_comprobante', [
  'orden_compra', 'remito', 'factura', 'liquidacion', 'nota_credito', 'nota_debito',
]);
export const estadoComprobanteEnum = pgEnum('estado_comprobante', ['borrador', 'confirmado', 'anulado']);
export const condicionPagoEnum = pgEnum('condicion_pago', ['contado', 'cuenta_corriente']);

/**
 * Comprobante de compra (document-centric). Una sola tabla para factura, remito,
 * nota de crédito/débito y orden de compra; el `tipo` define el circuito y su
 * impacto en stock (recepción) y en la cuenta corriente del proveedor.
 */
export const comprobantes = pgTable('comprobantes', {
  id: serial('id').primaryKey(),
  tipo: tipoComprobanteEnum('tipo').notNull(),
  letra: letraComprobanteEnum('letra').notNull().default('A'),
  puntoVenta: text('punto_venta').notNull().default('0001'),
  numero: integer('numero'),
  /**
   * CAE — el número con el que ARCA autorizó la factura del proveedor. NO se
   * tipea: sale del QR del papel (RG 4892), que es la única parte de la factura
   * que se puede leer sin interpretar la imagen. Guardarlo permite después
   * cruzar lo cargado contra "Mis Comprobantes" y encontrar facturas perdidas.
   */
  cae: text('cae').notNull().default(''),
  // Dos fechas distintas y las dos importan: `fecha` es la que trae el papel
  // del proveedor (define el período fiscal) y `fechaCarga` es cuándo se
  // registró en el sistema (dice cuándo entró de verdad a la operación).
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  fechaCarga: timestamp('fecha_carga', { withTimezone: true }).notNull().defaultNow(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  estado: estadoComprobanteEnum('estado').notNull().default('confirmado'),
  condicionPago: condicionPagoEnum('condicion_pago').notNull().default('cuenta_corriente'),
  vencimientoPago: timestamp('vencimiento_pago', { withTimezone: true }),
  // Si el comprobante ingresa mercadería (remito o factura con recepción) suma stock.
  recepcion: boolean('recepcion').notNull().default(false),
  /**
   * EL PIE DE LA FACTURA, en el orden en que lo lee el papel:
   *   subtotal de los ítems  (con los descuentos de cada renglón ya aplicados)
   *   − bonificación general (el descuento de pie: "Bonif. 21,38 %")
   *   = subtotalNeto         ← la base gravada
   *   + ivaTotal             (se calcula sobre el neto YA bonificado)
   *   + percepcionesTotal    (RG 5329, IIBB…, cada una en `comprobante_percepciones`)
   *   = total                ← lo que hay que pagarle al proveedor
   *
   * La bonificación se guarda como PORCENTAJE y como IMPORTE: el porcentaje es
   * lo que dice el papel, pero el importe manda — el proveedor redondea a su
   * manera y el total tiene que coincidir al centavo con la factura.
   */
  bonificacion: doublePrecision('bonificacion').notNull().default(0),
  bonificacionImporte: doublePrecision('bonificacion_importe').notNull().default(0),
  subtotalNeto: doublePrecision('subtotal_neto').notNull().default(0),
  ivaTotal: doublePrecision('iva_total').notNull().default(0),
  /** Suma de las percepciones. NO es IVA: es pago a cuenta de otro impuesto. */
  percepcionesTotal: doublePrecision('percepciones_total').notNull().default(0),
  total: doublePrecision('total').notNull().default(0),
  /**
   * LOS RENGLONES DE PRUEBA (0242): lo que se pidió para probar y no se dio de
   * alta. Están en el neto, el IVA y el total de arriba; no son productos (ver
   * `comprobantes/renglones-prueba.ts`).
   */
  renglonesPrueba: jsonb('renglones_prueba').$type<RenglonPrueba[]>().notNull().default([]),
  /**
   * LA VENTA POR BULTO CERRADO que esta factura pasó al bulto nuevo (0243):
   * la bolsa de 30 kg que llegó de 20. Se deshace al anular (ver
   * `comprobantes/venta-por-bulto.ts`).
   */
  ventasPorBulto: jsonb('ventas_por_bulto').$type<VentaPorBulto[]>().notNull().default([]),
  /**
   * Cuánto de este comprobante ya se le pagó al proveedor. Suma de las
   * imputaciones de `proveedor_pagos` — se recalcula, no se acumula. Sin esto
   * la cuenta corriente del proveedor solo podía crecer.
   */
  pagado: doublePrecision('pagado').notNull().default(0),
  /**
   * LA PARTE DE COFFIT (0101): el neto bonificado de los renglones marcados
   * `paraCafeteria`. Desnormalizado porque Gerencia y el resumen del café lo
   * suman por período en cada apertura. Sin IVA a propósito: el crédito
   * fiscal es del CUIT, y el CUIT es uno solo.
   */
  netoCafeteria: doublePrecision('neto_cafeteria').notNull().default(0),
  /**
   * LO QUE COFFIT PAGA DE ESTE PAPEL (0176): su parte a PRECIO FINAL —neto,
   * IVA y percepciones en proporción— (`finalCafeteria` en cafeteria/cuenta.ts).
   * Es lo que suma su cuenta corriente; el neto de arriba queda para Gerencia.
   */
  finalCafeteria: doublePrecision('final_cafeteria').notNull().default(0),
  /**
   * CUÁNDO ENTRA A LA CUENTA CON COFFIT, si no es su fecha (0120): una factura
   * con fecha de un mes ya cerrado entra el día que se carga. Vacía = su fecha.
   */
  cuentaFecha: timestamp('cuenta_fecha', { withTimezone: true }),
  // NC/ND referencian la factura que ajustan (sin FK dura para evitar autorreferencia).
  refComprobanteId: integer('ref_comprobante_id'),
  observaciones: text('observaciones').notNull().default(''),
  /** La anulación (0106): cuándo, quién y por qué. El comprobante no se borra. */
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  motivoAnulacion: text('motivo_anulacion').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  /**
   * LAS FACTURAS DEL MES QUE CUBREN ESTA ENTREGA (0158). Solo liquidaciones
   * (los remitos del mes pasan a serlo al facturar): sigue siendo la deuda sin
   * IVA que se paga, pero en el IVA ya no cuenta como «sin factura» — la cubren
   * esas facturas. Mientras esté puesta, no se anula sola.
   */
  facturacionMesId: integer('facturacion_mes_id'),
}, (t) => ({
  /**
   * EL MISMO COMPROBANTE NO SE CARGA DOS VECES.
   *
   * Faltaba: `ventas` y `cobranzas` ya lo tenían y compras no. Con carga manual
   * no molestaba porque el que cargaba se acordaba; con facturas que entran
   * desde una bandeja de papeles subidos, el duplicado deja de ser improbable y
   * pasa a ser cuestión de tiempo — y entra dos veces al stock y a la deuda.
   *
   * Va en la BASE y no solo en el servicio: dos pestañas en paralelo se pasan
   * por arriba de cualquier chequeo previo. Solo aplica con número cargado (una
   * orden de compra interna puede no tenerlo).
   */
  uqNumero: uniqueIndex('uq_comprobantes_numero')
    // Con la letra y sin los anulados (0107): ver la migración.
    .on(t.proveedorId, t.tipo, t.letra, t.puntoVenta, t.numero)
    .where(sql`${t.numero} is not null and ${t.estado} <> 'anulado'`),
  /**
   * "¿Qué notas ajustan a esta factura?" se pregunta MUCHO: una vez por cada
   * imputación (para saber el saldo real antes de aceptar un pago) y otra por
   * cada apertura de la bandeja de pagos. Sin índice cada una era un scan de la
   * tabla entera, en el camino de pagar. Parcial porque la enorme mayoría de los
   * comprobantes no referencia a nadie.
   */
  ixRef: index('ix_comprobantes_ref')
    .on(t.refComprobanteId)
    .where(sql`${t.refComprobanteId} is not null`),
  /**
   * POR PROVEEDOR NO HABÍA NINGÚN ÍNDICE USABLE, aunque `uq_comprobantes_numero`
   * lo lleve de primera columna: ese es PARCIAL (`where numero is not null`), y
   * un `where proveedor_id = X` no implica ese predicado, así que Postgres no
   * puede usarlo. Y por proveedor filtran el listado, la cuenta corriente, las
   * facturas que una nota puede ajustar y las dos consultas de la bandeja de
   * pago — todo el circuito de pagarle a alguien (0058).
   *
   * `estado` de segunda porque casi todas esas consultas descartan las anuladas.
   */
  ixProveedor: index('ix_comprobantes_proveedor').on(t.proveedorId, t.estado),
  ixFacturacionMes: index('ix_comprobantes_facturacion_mes').on(t.facturacionMesId).where(sql`${t.facturacionMesId} is not null`),
}));

/**
 * PERCEPCIONES — los impuestos que el proveedor cobra por adelantado.
 * ============================================================================
 * No son IVA: son pago a cuenta de OTRO impuesto (IVA RG 5329, Ingresos
 * Brutos, Ganancias), y al cierre hay que declarar cada una por separado. Por
 * eso van con nombre y alícuota propios y no sumadas en un "otros".
 *
 * Se configuran POR PROVEEDOR —cada uno cobra las suyas, algunos varias— y al
 * cargar la factura se ofrecen tildadas o no: el mismo proveedor a veces las
 * trae y a veces no, así que el papel siempre manda.
 */
export const basePercepcionEnum = pgEnum('base_percepcion', ['neto', 'total']);

export const proveedorPercepciones = pgTable('proveedor_percepciones', {
  id: serial('id').primaryKey(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'cascade' }),
  /** Como figura en la factura: "Perc. IVA RG 5329", "Perc. IIBB Formosa". */
  nombre: text('nombre').notNull(),
  alicuota: doublePrecision('alicuota').notNull().default(0),
  /** Sobre qué se calcula: el neto gravado (lo habitual) o el total con IVA. */
  base: basePercepcionEnum('base').notNull().default('neto'),
  activa: boolean('activa').notNull().default(true),
  /** De qué impuesto es (0132): iva | iibb | otro; '' = se deduce del nombre (`tipoPercepcion`). */
  tipo: text('tipo').notNull().default(''),
}, (t) => ({
  ixProveedor: index('ix_proveedor_percepciones').on(t.proveedorId),
}));

/**
 * Las percepciones de UN comprobante, con su nombre y alícuota COPIADOS: si
 * mañana cambia la alícuota del proveedor, la factura del año pasado tiene que
 * seguir explicando su propio total.
 */
export const comprobantePercepciones = pgTable('comprobante_percepciones', {
  id: serial('id').primaryKey(),
  comprobanteId: integer('comprobante_id').notNull().references(() => comprobantes.id, { onDelete: 'cascade' }),
  nombre: text('nombre').notNull(),
  alicuota: doublePrecision('alicuota').notNull().default(0),
  base: basePercepcionEnum('base').notNull().default('neto'),
  importe: doublePrecision('importe').notNull().default(0),
  /** De qué impuesto es (0132), copiado de la del proveedor; '' = se deduce del nombre. */
  tipo: text('tipo').notNull().default(''),
}, (t) => ({
  /** Se consulta por comprobante en cada listado y en cada detalle (0058). */
  ixComprobante: index('ix_comprobante_percepciones_comprobante').on(t.comprobanteId),
}));

export const comprobanteItems = pgTable('comprobante_items', {
  id: serial('id').primaryKey(),
  comprobanteId: integer('comprobante_id').notNull().references(() => comprobantes.id, { onDelete: 'cascade' }),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'set null' }),
  cantidad: doublePrecision('cantidad').notNull().default(0),
  costoUnitario: doublePrecision('costo_unitario').notNull().default(0),
  descuento: doublePrecision('descuento').notNull().default(0),
  iva: doublePrecision('iva').notNull().default(21),
  subtotal: doublePrecision('subtotal').notNull().default(0),
  /**
   * EL RENGLÓN ES DE COFFIT (0101): el producto era de uso exclusivo de la
   * cafetería cuando se cargó, o (0119) quien cargó la factura lo tildó «para
   * Coffit» — renglón por renglón o la factura entera. CONGELADO acá y no leído de la ficha, porque la
   * marca puede cambiar mañana y esta factura ya dijo de quién fue.
   */
  paraCafeteria: boolean('para_cafeteria').notNull().default(false),
  /**
   * EL BULTO CON QUE SE CARGÓ (0161): unidades (o kg) por bulto, congelado,
   * para mostrar el renglón como la factura («4 bultos × 14 u.»). NULL = por
   * unidad o sin dato.
   */
  porBulto: doublePrecision('por_bulto'),
  /** EL RENGLÓN SE CARGÓ POR DISPLAY (0203): unidades por display, congelado. NULL = no. */
  porDisplay: doublePrecision('por_display'),
  /** Los kg del papel si el renglón vino al peso (0250): la horma de «3,5 kg» que pesó 3,74. */
  kgPapel: doublePrecision('kg_papel'),
  /**
   * LO FACTURADO QUE NO ENTRA AL STOCK CON ESTE PAPEL (0248): lo que faltó en
   * la entrega, o lo que ya había entrado antes como «de más» y este papel
   * recién cobra. Al stock entra `cantidad − noEntra` (y sale eso al anular).
   */
  noEntra: doublePrecision('no_entra').notNull().default(0),
}, (t) => ({
  /** Lo comprado para Coffit por artículo, para el cupo de los envíos (0119). */
  ixCafe: index('ix_comprobante_items_cafe').on(t.productoId).where(sql`${t.paraCafeteria}`),
  /**
   * Igual que `venta_items`: los renglones se piden siempre por su documento.
   * Faltaba (0058) y era un scan completo en cada apertura de Facturación.
   */
  ixComprobante: index('ix_comprobante_items_comprobante').on(t.comprobanteId),
}));

/* ----------------------------------------------------------------------------
 * FACTURAS DEL MES (0158) — el proveedor que entrega con remitos sin IVA y
 * factura todo a fin de mes. Ver la migración.
 * --------------------------------------------------------------------------*/

/** El mes facturado de un proveedor: uno activo por mes; se anula, no se borra. */
export const facturacionesMes = pgTable('facturaciones_mes', {
  id: serial('id').primaryKey(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'restrict' }),
  /** 'AAAA-MM': el mes de las ENTREGAS (las facturas pueden tener fecha del siguiente). */
  mes: text('mes').notNull(),
  /** La de la mayoría de las entregas: ahí van la comisión y el IVA por sucursal. */
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  /** Lo que sumaban las entregas sin IVA al facturar: lo que se le paga. */
  netoDocumentos: doublePrecision('neto_documentos').notNull().default(0),
  estado: text('estado').notNull().default('activa'),
  observaciones: text('observaciones').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  motivoAnulacion: text('motivo_anulacion').notNull().default(''),
}, (t) => ({
  uq: uniqueIndex('uq_facturaciones_mes').on(t.proveedorId, t.mes).where(sql`${t.estado} = 'activa'`),
}));

/**
 * Cada factura del papel. SOLO FISCAL: su IVA es crédito y sus percepciones
 * pago a cuenta, por SU fecha; no mueve stock ni suma deuda (se pagan las
 * entregas sin IVA). La comisión que el proveedor cobra por ella es una
 * liquidación aparte, `comisionComprobanteId`: deuda sin IVA.
 */
export const facturacionesMesFacturas = pgTable('facturaciones_mes_facturas', {
  id: serial('id').primaryKey(),
  facturacionId: integer('facturacion_id').notNull().references(() => facturacionesMes.id, { onDelete: 'cascade' }),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'restrict' }),
  /** Falsa cuando se anuló su mes: deja de contar y libera el número. */
  activa: boolean('activa').notNull().default(true),
  letra: letraComprobanteEnum('letra').notNull(),
  puntoVenta: text('punto_venta').notNull(),
  numero: integer('numero').notNull(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull(),
  /** Cuándo se asentó en el sistema (0220). NULL en las anteriores: no se sabe. */
  creadoEn: timestamp('creado_en', { withTimezone: true }).defaultNow(),
  cae: text('cae').notNull().default(''),
  /** En la A, el neto gravado; en la B y la C (sin IVA discriminado), el importe sin percepciones. */
  neto: doublePrecision('neto').notNull(),
  iva: doublePrecision('iva').notNull().default(0),
  percIva: doublePrecision('perc_iva').notNull().default(0),
  percIibb: doublePrecision('perc_iibb').notNull().default(0),
  percOtras: doublePrecision('perc_otras').notNull().default(0),
  total: doublePrecision('total').notNull(),
  comision: doublePrecision('comision').notNull().default(0),
  comisionComprobanteId: integer('comision_comprobante_id').references(() => comprobantes.id, { onDelete: 'restrict' }),
}, (t) => ({
  uqNumero: uniqueIndex('uq_facturaciones_mes_facturas').on(t.proveedorId, t.letra, t.puntoVenta, t.numero).where(sql`${t.activa}`),
  ixFecha: index('ix_facturaciones_mes_facturas_fecha').on(t.fecha).where(sql`${t.activa}`),
  ixFacturacion: index('ix_facturaciones_mes_facturas_facturacion').on(t.facturacionId),
  ixComision: index('ix_facturaciones_mes_facturas_comision').on(t.comisionComprobanteId).where(sql`${t.comisionComprobanteId} is not null`),
}));

/* ----------------------------------------------------------------------------
 * FACTURAS POR PROCESAR — la bandeja de papeles subidos
 * --------------------------------------------------------------------------*/

/**
 * `pendiente` está esperando que alguien la revise · `cargada` se convirtió en
 * un comprobante (o se enganchó a uno que ya estaba cargado a mano) ·
 * `descartada` no correspondía (duplicada, ilegible, no era nuestra).
 */
export const estadoLecturaEnum = pgEnum('estado_lectura', ['pendiente', 'cargada', 'descartada']);

/**
 * UNA FACTURA SUBIDA, TODAVÍA NO CARGADA.
 * ============================================================================
 * Separa dos momentos que hoy son uno solo y no tienen por qué serlo: **recibir
 * el papel** (la cajera saca la foto cuando llega el camión) y **cargar la
 * factura** (el admin la procesa el viernes). Ese desacople es el que ahorra
 * tiempo de verdad; leer el QR es la yapa.
 *
 * NO es un comprobante en borrador, y no puede serlo: `comprobante_items`
 * exige `producto_id` y `comprobantes` exige `proveedor_id`, así que una
 * factura recién subida —con renglones que todavía no se reconocieron, o de un
 * CUIT que no está en el padrón— literalmente no se podría guardar ahí. El
 * comprobante se crea al confirmar, ya `confirmado`, por el camino que ya
 * funciona.
 *
 * El encabezado NO se adivina: sale del **QR de la RG 4892**, que es un JSON
 * dentro del papel. Eso da CUIT, tipo, punto de venta, número, fecha, total y
 * CAE con exactitud, sin interpretar la imagen. El `total` de ahí es el número
 * contra el que después se valida que los renglones cierren.
 */
export const facturaLecturas = pgTable('factura_lecturas', {
  id: serial('id').primaryKey(),
  estado: estadoLecturaEnum('estado').notNull().default('pendiente'),
  /** Si el QR se pudo leer. En false, todo el encabezado se carga a mano. */
  leido: boolean('leido').notNull().default(false),

  /* --- Lo que salió del QR (exacto, no interpretado) --- */
  cuit: text('cuit').notNull().default(''),                 // emisor
  tipo: tipoComprobanteEnum('tipo'),
  letra: letraComprobanteEnum('letra'),
  puntoVenta: text('punto_venta').notNull().default(''),
  numero: integer('numero'),
  fecha: timestamp('fecha', { withTimezone: true }),
  total: doublePrecision('total').notNull().default(0),
  cae: text('cae').notNull().default(''),
  moneda: text('moneda').notNull().default(''),
  /**
   * El CUIT al que la factura está dirigida. Se guarda para poder avisar
   * "esta factura no es nuestra": pasa cuando el proveedor factura a otra razón
   * social del mismo dueño, y cargarla mete crédito fiscal que no corresponde.
   */
  cuitReceptor: text('cuit_receptor').notNull().default(''),

  /* --- Resuelto por el sistema o corregido a mano --- */
  proveedorId: integer('proveedor_id').references(() => proveedores.id, { onDelete: 'set null' }),
  /** La sucursal que recibió la mercadería. NO está en el papel: se pregunta. */
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  /** Quién subió el papel (no necesariamente quién lo carga después). */
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  /** Con qué comprobante se cerró. Es el vínculo papel ↔ factura cargada. */
  comprobanteId: integer('comprobante_id').references(() => comprobantes.id, { onDelete: 'set null' }),
  observaciones: text('observaciones').notNull().default(''),
  /** sha256 del contenido: la misma foto subida dos veces se detecta al toque. */
  hash: text('hash').notNull().default(''),
  subidoEn: timestamp('subido_en', { withTimezone: true }).notNull().defaultNow(),
  /**
   * LA LECTURA CON IA (0153): '' sin leer · en_cola · leyendo · lista · error ·
   * tope (se llegó al gasto del mes). `ia` guarda lo que devolvió: encabezado,
   * renglones, pie, el control de la cuenta, el modelo y lo que costó.
   */
  iaEstado: text('ia_estado').notNull().default(''),
  ia: jsonb('ia').$type<Record<string, any> | null>(),
}, (t) => ({
  ixEstado: index('ix_factura_lecturas_estado').on(t.estado),
  // Para buscar si ya existe un comprobante con este número de este proveedor.
  ixNumero: index('ix_factura_lecturas_numero').on(t.proveedorId, t.numero),
  ixHash: index('ix_factura_lecturas_hash').on(t.hash),
}));

/**
 * El papel en sí. En tabla aparte —igual que `gasto_adjuntos` y `web_imagenes`—
 * para que el listado de la bandeja, que se pide entero y seguido, no arrastre
 * nunca los bytes.
 *
 * Es 1:N a propósito: una factura de tres páginas es UNA lectura con tres
 * fotos, no tres facturas.
 */
export const facturaArchivos = pgTable('factura_archivos', {
  id: serial('id').primaryKey(),
  lecturaId: integer('lectura_id').notNull().references(() => facturaLecturas.id, { onDelete: 'cascade' }),
  nombre: text('nombre').notNull().default(''),
  mime: text('mime').notNull().default('image/webp'),
  /** Base64 SIN el prefijo data-URL. */
  data: text('data').notNull(),
  subidoEn: timestamp('subido_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixLectura: index('ix_factura_archivos_lectura').on(t.lecturaId),
}));

/* ============================================================================
 * VENTAS
 * ==========================================================================*/

/**
 * Cliente. Más que una agenda: concentra las reglas comerciales que el circuito
 * de venta consulta (letra del comprobante, lista de precios, crédito).
 */
export const clientes = pgTable('clientes', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),                       // razón social
  nombreFantasia: text('nombre_fantasia').notNull().default(''),
  tipoDoc: tipoDocEnum('tipo_doc').notNull().default('dni'),
  numeroDoc: text('numero_doc').notNull().default(''),
  condicionIva: condicionIvaEnum('condicion_iva').notNull().default('consumidor_final'),
  direccion: text('direccion').notNull().default(''),
  localidad: text('localidad').notNull().default(''),
  telefono: text('telefono').notNull().default(''),
  email: text('email').notNull().default(''),
  // Comercial. Las listas del cliente están en `cliente_listas` (puede tener
  // varias predeterminadas); sin ninguna, se usa la lista base de la config.
  descuento: doublePrecision('descuento').notNull().default(0), // % general del cliente
  vendedorId: integer('vendedor_id').references(() => usuarios.id, { onDelete: 'set null' }),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  // Cuenta corriente
  ctaCteHabilitada: boolean('cta_cte_habilitada').notNull().default(false),
  limiteCredito: doublePrecision('limite_credito').notNull().default(0), // 0 = sin tope
  diasPlazo: integer('dias_plazo').notNull().default(0),
  observaciones: text('observaciones').notNull().default(''),
  // Baja lógica: un cliente con historial nunca se borra.
  activo: boolean('activo').notNull().default(true),
  // El "Consumidor Final" genérico del sistema: único, no editable en lo fiscal ni borrable.
  esConsumidorFinal: boolean('es_consumidor_final').notNull().default(false),
  /** 0146: lo que se le «vende» en el POS es un RETIRO sin costo (ver `retiros`), nunca una venta. Lo marca el superadmin. */
  retiroSinCosto: boolean('retiro_sin_costo').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixNombre: index('ix_clientes_nombre').on(t.nombre),
  ixDoc: index('ix_clientes_doc').on(t.tipoDoc, t.numeroDoc),
}));

/**
 * RETIROS SIN COSTO (0146): la mercadería que se llevan los socios. Documento
 * APARTE de las ventas: no toca caja, ventas, ARCA, IVA ni métricas de ventas.
 * Baja el stock (movimiento 'retiro') y congela el costo real de cada renglón.
 * Ver `retiros/retiros.module.ts`.
 */
export const retiros = pgTable('retiros', {
  id: serial('id').primaryKey(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  clienteId: integer('cliente_id').notNull().references(() => clientes.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  costoTotal: doublePrecision('costo_total').notNull().default(0),
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  anuladoMotivo: text('anulado_motivo').notNull().default(''),
}, (t) => ({
  ixCliente: index('ix_retiros_cliente').on(t.clienteId, t.fecha.desc()),
  ixFecha: index('ix_retiros_fecha').on(t.fecha),
}));
export const retiroItems = pgTable('retiro_items', {
  id: serial('id').primaryKey(),
  retiroId: integer('retiro_id').notNull().references(() => retiros.id, { onDelete: 'cascade' }),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'set null' }),
  /** El nombre CONGELADO ("Aceite x500"), como en el ticket. */
  nombre: text('nombre').notNull().default(''),
  cantidad: doublePrecision('cantidad').notNull(),
  /** El costo REAL por unidad del día (neto + la parte sin factura entera), igual que el de una venta (0072). */
  costoUnitario: doublePrecision('costo_unitario').notNull().default(0),
}, (t) => ({
  ixRetiro: index('ix_retiro_items_retiro').on(t.retiroId),
}));

/* ---------------- Caja (turnos del punto de venta) ---------------- */
export const estadoCajaEnum = pgEnum('estado_caja', ['abierta', 'cerrada']);
export const tipoMovCajaEnum = pgEnum('tipo_mov_caja', ['ingreso', 'egreso']);

/**
 * Turno de caja. Es lo PRIMERO del punto de venta: sin turno abierto no se
 * puede vender, y sin turno no hay forma de arquear ni de saber quién vendió
 * qué. Toda venta y toda cobranza en efectivo cuelgan de un turno.
 */
export const cajaSesiones = pgTable('caja_sesiones', {
  id: serial('id').primaryKey(),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'restrict' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  apertura: timestamp('apertura', { withTimezone: true }).notNull().defaultNow(),
  montoInicial: doublePrecision('monto_inicial').notNull().default(0),
  cierre: timestamp('cierre', { withTimezone: true }),
  // Al cerrar se cuenta el EFECTIVO; los demás medios se concilian por reporte.
  declaradoEfectivo: doublePrecision('declarado_efectivo').notNull().default(0),
  sistemaEfectivo: doublePrecision('sistema_efectivo').notNull().default(0),
  diferencia: doublePrecision('diferencia').notNull().default(0),
  // Foto de los totales por medio al momento del cierre (para el arqueo histórico).
  totales: jsonb('totales').notNull().default({}),
  estado: estadoCajaEnum('estado').notNull().default('abierta'),
  observaciones: text('observaciones').notNull().default(''),
  /*
   * EL CIERRE POR ENVÍO (0111): el conteo billete por billete ({ "20000": 3,
   * … }), lo que se envió y lo que quedó de fondo para el turno siguiente.
   * Null en los turnos cerrados por un jefe con el cierre de siempre.
   */
  billetes: jsonb('billetes'),
  envioEfectivo: doublePrecision('envio_efectivo'),
  fondoQueda: doublePrecision('fondo_queda'),
  /** Los billetes que van en el SOBRE (0130); lo que queda en la caja es `billetes` menos estos. */
  billetesEnvio: jsonb('billetes_envio'),
  /** El último día para cerrarla, fijado al abrir (0214): el próximo día de cierre del local. Vacío = local de todos los días. */
  cerrarHasta: date('cerrar_hasta', { mode: 'string' }),
  /** Quién cerró (0229): se elige al cerrar y firma con su PIN. Puede no ser el que abrió (`usuarioId`). */
  cerradoPor: integer('cerrado_por').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  ixSucursal: index('ix_caja_sesiones_sucursal').on(t.sucursalId, t.estado),
  /* UNA sola abierta por sucursal (0085): el candado vive en la base porque el
   * chequeo de la aplicación era un select fuera de transacción y un doble
   * clic abría dos turnos. Índice parcial: las cerradas no cuentan. */
  uqAbierta: uniqueIndex('uq_caja_abierta_por_sucursal').on(t.sucursalId)
    .where(sql`${t.estado} = 'abierta'`),
}));

/**
 * LOS CAMBIOS DE CAJERO DE UN TURNO (0229, pedido del dueño). El primero es el
 * que abrió (`caja_sesiones.usuario_id`); cada fila es alguien que tomó la caja
 * después: entró en la PC de la caja con su usuario (`ingreso`) o la tomó con
 * su PIN sin cambiar de sesión (`relevo`, 0088).
 */
export const cajaCajeros = pgTable('caja_cajeros', {
  id: serial('id').primaryKey(),
  cajaSesionId: integer('caja_sesion_id').notNull().references(() => cajaSesiones.id, { onDelete: 'cascade' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  desde: timestamp('desde', { withTimezone: true }).notNull().defaultNow(),
  origen: text('origen').$type<'ingreso' | 'relevo'>().notNull(),
  terminalId: integer('terminal_id').references(() => terminales.id, { onDelete: 'set null' }),
}, (t) => ({
  ixSesion: index('ix_caja_cajeros_sesion').on(t.cajaSesionId, t.id),
}));

/** Entradas y salidas de dinero que no son ventas ni cobranzas (retiros, gastos). */
export const cajaMovimientos = pgTable('caja_movimientos', {
  id: serial('id').primaryKey(),
  cajaSesionId: integer('caja_sesion_id').notNull().references(() => cajaSesiones.id, { onDelete: 'cascade' }),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  tipo: tipoMovCajaEnum('tipo').notNull(),
  motivo: text('motivo').notNull().default(''),
  importe: doublePrecision('importe').notNull().default(0),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  /** 0137: asentado por el superadmin DESPUÉS del cierre (el cajero se olvidó): recalcula el cierre. */
  posterior: boolean('posterior').notNull().default(false),
  /** 0137: solo el posterior se anula — tachado a la vista, deja de sumar. */
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  anuladoMotivo: text('anulado_motivo').notNull().default(''),
  /** 0192: el concepto (la lista del Cash Flow). NULL = motivo a mano de antes, o pago a proveedor / devolución. */
  conceptoId: integer('concepto_id').references((): AnyPgColumn => cashflowConceptos.id, { onDelete: 'restrict' }),
  /** 0221: el empleado del adelanto de sueldo (obligatorio con un concepto de adelanto). */
  personalId: integer('personal_id').references((): AnyPgColumn => personal.id, { onDelete: 'restrict' }),
  /** 0254: el mes de sueldo que se paga ('AAAA-MM'), con el concepto de sueldo (Sueldos › A pagar lo cuenta). */
  sueldoMes: text('sueldo_mes'),
  /** 0258: el vuelto en efectivo de una transferencia de más: el renglón de la venta que lo originó (muere con ella). */
  ventaPagoId: integer('venta_pago_id').references((): AnyPgColumn => ventaPagos.id, { onDelete: 'restrict' }),
}, (t) => ({
  ixSesion: index('ix_caja_mov_sesion').on(t.cajaSesionId),
}));

/**
 * Control de caja INTERMEDIO: un conteo de efectivo en medio del turno, sin
 * cerrar nada. Registra la foto del momento — cuánto debería haber (sistema),
 * cuánto se contó y la diferencia — para que el faltante se detecte a las
 * 14:00 y no recién en el cierre de la noche. Solo control: no mueve dinero.
 */
export const cajaControles = pgTable('caja_controles', {
  id: serial('id').primaryKey(),
  cajaSesionId: integer('caja_sesion_id').notNull().references(() => cajaSesiones.id, { onDelete: 'cascade' }),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  esperadoEfectivo: doublePrecision('esperado_efectivo').notNull().default(0),
  contadoEfectivo: doublePrecision('contado_efectivo').notNull().default(0),
  diferencia: doublePrecision('diferencia').notNull().default(0),
  observaciones: text('observaciones').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  /** El arqueo del día (0234): el conteo de la noche de un día que no es de cierre. */
  arqueoDia: boolean('arqueo_dia').notNull().default(false),
  /** El de la apertura (0239): lo que se encontró al abrir contra lo que dejó el cierre anterior. */
  apertura: boolean('apertura').notNull().default(false),
}, (t) => ({
  ixSesion: index('ix_caja_controles_sesion').on(t.cajaSesionId),
}));

/**
 * Los comprobantes que emite el sistema. Las notas van POR LETRA (0076): ARCA
 * no tiene "nota de crédito" a secas — tiene una por letra, con su código y su
 * numeración propia (3/8/13 para las de crédito), y la letra tiene que ser la
 * misma que la del comprobante que ajusta.
 */
export const tipoVentaEnum = pgEnum('tipo_venta', [
  'ticket',
  'factura_a', 'factura_b', 'factura_c',
  'nota_credito_a', 'nota_credito_b', 'nota_credito_c',
  /*
   * LA DEVOLUCIÓN DE UN TICKET. Por dentro es una nota de crédito —resta,
   * apunta a la venta que deshace, va por renglones— y por eso lleva el mismo
   * prefijo: todo lo que suma con signo (`like 'nota_credito%'`) la trata
   * bien sin tocar una línea. Pero NO es un comprobante fiscal: no tiene
   * letra, no va a ARCA y no entra al débito fiscal (que lista sus tipos uno
   * por uno). Es al ticket lo que la nota de crédito es a la factura.
   */
  'nota_credito_ticket',
  'nota_debito_a', 'nota_debito_b', 'nota_debito_c',
]);
export const estadoVentaEnum = pgEnum('estado_venta', [
  'borrador', 'confirmada', 'anulada', 'pendiente_cae',
]);
export const medioPagoEnum = pgEnum('medio_pago', [
  'efectivo', 'transferencia', 'tarjeta_debito', 'tarjeta_credito', 'cheque', 'qr', 'otro',
  // 0068 · para PAGOS A PROVEEDOR (el POS no los ofrece — cada DTO whitelistea
  // sus medios): el depósito bancario y el echeq de la cartera propia.
  'deposito', 'echeq',
  // 0095 · TRANSFERENCIA A CUENTA DE PROVEEDOR: el cliente le transfiere
  // directo al proveedor y esa plata nunca pasa por la cuenta propia. Es un
  // medio distinto de 'transferencia' a propósito: en el arqueo, en los
  // reportes y en la conciliación bancaria no puede contarse como plata
  // que entró al banco.
  'transferencia_proveedor',
  // 0228 · LO PAGÓ COFFIT: un pago a proveedor que hizo Coffit con su plata.
  // Salda la factura, no toca caja ni Mis cuentas, y entra a favor de Coffit
  // en la cuenta entre los dos negocios (cafeteria/cuenta.ts).
  'pago_coffit',
  // 0236 · EL CAMBIO: la nota de crédito de una devolución paga la venta que
  // se arma en el momento. No es plata que entra: la caja no la espera.
  'nota_credito',
]);

/* ============================================================================
 * DESCUENTOS CON NOMBRE — los que el dueño autoriza de antemano
 * ============================================================================
 * Distintos de las otras tres cosas que ya bajan un precio, y por eso tabla
 * propia:
 *   · el descuento del CLIENTE es un atributo de con quién se vende;
 *   · el descuento MANUAL del renglón es una decisión del vendedor, acotada por
 *     el tope de descuento a mano de cada usuario (0147);
 *   · la OFERTA es una promoción del catálogo, con su propia mecánica (3×2,
 *     precio fijo) y su propio alcance por producto.
 * Esto es otra cosa: una autorización con nombre ("Empleados", "Atención por
 * tardanza") que el dueño crea una vez y la cajera elige en el momento.
 *
 * TRES DECISIONES QUE EXPLICAN LA FORMA DE LA TABLA (14/8/2026):
 *
 * 1. `listaId` es OBLIGATORIO. El descuento no cae sobre el subtotal de la
 *    venta: cae sobre los renglones de SU lista. Si un cliente lleva algo de
 *    Minorista y algo de Mayorista 1, un descuento de Mayorista 1 toca solo esa
 *    parte. Eso es lo que vuelve coherente el "uno por lista": dos descuentos
 *    de la misma lista competirían por los mismos renglones, y uno de "todas
 *    las listas" competiría contra todos.
 *
 * 2. `sucursalId` NULO significa TODAS. Es lo contrario de la lista a
 *    propósito: el alcance geográfico es una restricción opcional, el de lista
 *    es la identidad del descuento.
 *
 * 3. `requiereAdmin` existe porque el porcentaje de acá **saltea el tope del
 *    vendedor**: lo autorizó el dueño al crearlo, no la cajera al tipearlo. Sin
 *    esta bandera, publicar un descuento del 25% equivaldría a subirle el tope
 *    a todo el mundo, y el tope de descuento a mano del usuario dejaría de significar algo.
 */
export const descuentos = pgTable('descuentos', {
  id: serial('id').primaryKey(),
  /** Único: dos "Empleados" en el desplegable de la caja es una trampa. */
  nombre: text('nombre').notNull(),
  porcentaje: doublePrecision('porcentaje').notNull().default(0),
  /**
   * VALE TODO EL DÍA. Se guarda el instante final del día elegido en hora
   * argentina, así una comparación simple ya es correcta y nadie tiene que
   * acordarse de sumar un día. Nulo = sin vencimiento.
   */
  vence: timestamp('vence', { withTimezone: true }),
  /**
   * LOS DÍAS EN QUE VALE (0197): la misma máscara que las ofertas, lunes →
   * domingo ('0010000' = solo los miércoles). Vacío = todos los días.
   */
  dias: text('dias').notNull().default(''),
  /**
   * CON QUÉ SE PUEDE PAGAR (0208): lista separada por comas, '' = cualquier
   * forma. Si tiene medios, el pago es al contado y TODO con medios de la
   * lista (repartido entre ellos está bien). Ver ventas/medios-descuento.ts.
   */
  mediosPago: text('medios_pago').notNull().default(''),
  /**
   * SIN USO desde 0208 (era UN solo medio). Se sigue escribiendo cuando hay un
   * único medio para que el contenedor viejo funcione durante el deploy;
   * borrarla en una migración posterior.
   */
  medioPago: medioPagoEnum('medio_pago'),
  listaId: integer('lista_id').notNull().references(() => listasVenta.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'cascade' }),
  requiereAdmin: boolean('requiere_admin').notNull().default(false),
  activo: boolean('activo').notNull().default(true),
  /**
   * 0149: el % PAGANDO EN EFECTIVO de otro descuento. Es un descuento más
   * («solo con Efectivo») enlazado al general: se crea, edita y borra desde él,
   * y la caja ofrece pasar de uno al otro al cobrar.
   */
  efectivoDeId: integer('efectivo_de_id').references((): AnyPgColumn => descuentos.id, { onDelete: 'cascade' }),
}, (t) => ({
  uqNombre: uniqueIndex('uq_descuentos_nombre').on(t.nombre),
  uqEfectivoDe: uniqueIndex('uq_descuentos_efectivo_de').on(t.efectivoDeId).where(sql`${t.efectivoDeId} IS NOT NULL`),
  // El POS pregunta "cuáles sirven para ESTE ticket": activos, de estas listas.
  ixVigentes: index('ix_descuentos_vigentes').on(t.activo, t.listaId),
}));

/**
 * Comprobante de VENTA. Tabla propia (no reusa `comprobantes`): la numeración la
 * asigna el sistema, lleva CAE, y su libro IVA es otro. `estado` nunca vuelve
 * atrás: una venta confirmada se anula o se corrige por nota de crédito.
 */
export const ventas = pgTable('ventas', {
  id: serial('id').primaryKey(),
  tipo: tipoVentaEnum('tipo').notNull().default('ticket'),
  puntoVenta: text('punto_venta').notNull().default('0001'),
  // Se asigna recién al CONFIRMAR: los borradores del punto de venta todavía no
  // consumen numeración (por eso el índice único de abajo es parcial).
  numero: integer('numero'),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  clienteId: integer('cliente_id').notNull().references(() => clientes.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  cajaSesionId: integer('caja_sesion_id').references(() => cajaSesiones.id, { onDelete: 'set null' }),
  estado: estadoVentaEnum('estado').notNull().default('confirmada'),
  condicionPago: condicionPagoEnum('condicion_pago').notNull().default('contado'),
  vencimientoPago: timestamp('vencimiento_pago', { withTimezone: true }),
  /**
   * Tiene renglones a precio mayorista (0128): congelado al confirmar. A cuenta
   * corriente, esta factura se cobra solo con los medios del mayorista.
   */
  mayorista: boolean('mayorista').notNull().default(false),
  /** De qué presupuesto nació esta venta (null = venta de mostrador común). */
  presupuestoId: integer('presupuesto_id'),
  listaPrecio: text('lista_precio').notNull().default(''),
  subtotalNeto: doublePrecision('subtotal_neto').notNull().default(0),
  descuentoTotal: doublePrecision('descuento_total').notNull().default(0),
  ivaTotal: doublePrecision('iva_total').notNull().default(0),
  total: doublePrecision('total').notNull().default(0),
  // Facturación electrónica (ARCA). Vacío mientras se opere con ticket interno.
  cae: text('cae').notNull().default(''),
  caeVencimiento: timestamp('cae_vencimiento', { withTimezone: true }),
  /*
   * ARCA CAÍDO ≠ VENTA CAÍDA (0073). Si el cajero pidió factura y ARCA no
   * contesta, la venta se confirma IGUAL como ticket provisorio —el cliente
   * está parado enfrente— y queda marcada acá: pendiente de emitir el
   * comprobante fiscal. La pestaña "Sin facturar" del listado vive de este
   * flag, y "Facturar ahora" lo reintenta. `facturarMotivo` guarda por qué
   * quedó pendiente (el error de ARCA), para que el reintento no sea a ciegas.
   */
  facturarPendiente: boolean('facturar_pendiente').notNull().default(false),
  facturarMotivo: text('facturar_motivo').notNull().default(''),
  /*
   * POR QUÉ QUEDÓ SIN FACTURAR (0109): `true` = ARCA no respondió (caído, sin
   * red) y el reintento sale solo cuando vuelva; `false` = ARCA RECHAZÓ por un
   * dato (o la facturación no está configurada) y hay que corregir antes. El
   * ticket del cliente dice "servicio caído" SOLO en el primer caso.
   */
  facturarPorCaida: boolean('facturar_por_caida').notNull().default(true),
  /*
   * EL NÚMERO RESERVADO ANTES DE LLAMAR A ARCA (0075) — la pieza que evita
   * facturas duplicadas.
   *
   * El caso que cubre: se manda `FECAESolicitar`, ARCA lo procesa y emite, y
   * la respuesta se pierde (timeout, corte, el contenedor que se reinicia).
   * Para nosotros falló; para ARCA la factura EXISTE. Sin este rastro, el
   * reintento pediría el número siguiente y emitiría una SEGUNDA factura de la
   * misma venta — y una factura con CAE no se borra, se corrige con nota de
   * crédito.
   *
   * Con esto, antes de reintentar se consulta este número: si ya salió y los
   * datos coinciden, se ADOPTA el CAE en vez de emitir de nuevo.
   *
   * Se escribe ANTES del pedido y se limpia cuando la emisión cierra bien.
   */
  facturarCbteNro: integer('facturar_cbte_nro'),
  facturarCbteTipo: integer('facturar_cbte_tipo'),
  /*
   * FACTURA A UN CUIT DESDE LA CAJA (0125). Los datos del comprador CONGELADOS
   * al emitir: la factura, su reimpresión, el QR, la nota de crédito y el
   * reintento de una caída salen con ESTOS datos, no con los de «Consumidor
   * Final» (el cliente de la venta) ni con los que tenga el cliente mañana.
   * `null` = venta común: el comprador es el cliente de la venta, como siempre.
   * `manual` = ARCA no respondió y los cargó quien cobró (para revisar).
   */
  receptor: jsonb('receptor').$type<ReceptorVenta | null>(),
  refVentaId: integer('ref_venta_id'),                    // NC/ND → venta que ajustan
  observaciones: text('observaciones').notNull().default(''),
  /*
   * QUIÉN ANULÓ, CUÁNDO Y POR QUÉ (0059).
   *
   * Anular una venta al contado le baja el efectivo esperado al arqueo, así que
   * es la operación con la que se tapa un faltante: la venta desaparece del
   * turno, el stock vuelve, y el cierre cuadra en cero. Sin estas tres columnas
   * la anulación era anónima.
   */
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
  anuladoMotivo: text('anulado_motivo').notNull().default(''),
  /*
   * ARMAR Y COBRAR SON DOS ACTOS (0060). `usuarioId` es de quien armó el ticket;
   * esta columna, de quien lo cobró. Antes se guardaba uno solo y encima el
   * equivocado: confirmar pisaba al vendedor del borrador con el de quien
   * apretaba F2, así que el ticket que armó Marta toda la mañana terminaba a
   * nombre de Juan — en el listado, en los reportes por vendedor y en el
   * movimiento de stock.
   */
  cobradoPor: integer('cobrado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  /**
   * EL CAMBIO (0236), solo en notas de crédito: el cliente devolvió y se lleva
   * otra cosa en el momento. La nota queda como crédito para esa venta (medio
   * `nota_credito` en `venta_pagos.nc_venta_id`) y lo que sobra se devuelve en
   * el acto: en efectivo del turno o por el mismo medio con que se cobró.
   */
  cambio: boolean('cambio').notNull().default(false),
  cambioEfectivo: doublePrecision('cambio_efectivo').notNull().default(0),
  cambioMedio: doublePrecision('cambio_medio').notNull().default(0),
  /**
   * VENDER SIN INTERNET (0273). `claveLocal`: el nombre único que le puso la PC
   * a la venta que guardó sin conexión (subirla dos veces no la duplica).
   * `sinInternet`: cuándo se vendió y se subió, y qué revisar; vacío = común.
   * `facturaFecha`: con qué fecha emitió ARCA, si no es la de la venta.
   */
  claveLocal: uuid('clave_local'),
  sinInternet: text('sin_internet').notNull().default(''),
  facturaFecha: timestamp('factura_fecha', { withTimezone: true }),
}, (t) => ({
  ixCliente: index('ix_ventas_cliente').on(t.clienteId),
  ixFecha: index('ix_ventas_fecha').on(t.fecha),
  // Parcial: varios borradores conviven sin número; los emitidos no se repiten.
  uqNumero: uniqueIndex('uq_ventas_numero')
    .on(t.tipo, t.puntoVenta, t.numero)
    .where(sql`${t.numero} is not null`),
  uqClaveLocal: uniqueIndex('uq_ventas_clave_local').on(t.claveLocal).where(sql`${t.claveLocal} is not null`),
  ixAbiertas: index('ix_ventas_abiertas').on(t.sucursalId, t.estado),
  /* El arqueo suma las ventas del turno en cada cierre y en cada control. */
  ixCajaSesion: index('ix_ventas_caja_sesion').on(t.cajaSesionId),
  /* Gerencia › Auditoría (0144): las anuladas del período, sin recorrer las ventas. */
  ixAnuladas: index('ix_ventas_anuladas').on(t.anuladoEn).where(sql`${t.estado} = 'anulada'`),
}));

export const ventaItems = pgTable('venta_items', {
  id: serial('id').primaryKey(),
  ventaId: integer('venta_id').notNull().references(() => ventas.id, { onDelete: 'cascade' }),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'set null' }),
  cantidad: doublePrecision('cantidad').notNull().default(0),
  // Con qué lista se vendió ESTE renglón. Las condiciones se evalúan por
  // renglón (12 unidades de una marca habilitan solo esos renglones), así que
  // un mismo ticket puede mezclar listas con total normalidad.
  //   · `listaId` es la referencia estable, para reportes y agrupaciones.
  //   · `lista` es el nombre CONGELADO al momento de vender, para que un ticket
  //     viejo se reimprima igual aunque después se renombre o se dé de baja.
  //   · `listaOrigen` dice por qué quedó esa: es lo que permite auditar si
  //     alguien aplica precio mayorista a mano a quien no califica.
  listaId: integer('lista_id').references(() => listasVenta.id, { onDelete: 'set null' }),
  lista: text('lista').notNull().default(''),
  listaOrigen: origenListaEnum('lista_origen').notNull().default('base'),
  // Se guardan los DOS precios: sin el de lista no se puede auditar el descuento.
  precioLista: doublePrecision('precio_lista').notNull().default(0),
  descuento: doublePrecision('descuento').notNull().default(0),
  precioUnitario: doublePrecision('precio_unitario').notNull().default(0),
  iva: doublePrecision('iva').notNull().default(21),
  /**
   * Oferta aplicada al renglón (una sola: la de mayor beneficio).
   *   · `ofertaId` referencia estable para reportes.
   *   · `oferta` nombre CONGELADO al vender, como `lista`.
   *   · `ofertaDescuento` importe NETO que se restó — sin él no se puede
   *     auditar cuánto costó la promoción.
   */
  ofertaId: integer('oferta_id').references(() => ofertas.id, { onDelete: 'set null' }),
  oferta: text('oferta').notNull().default(''),
  ofertaDescuento: doublePrecision('oferta_descuento').notNull().default(0),
  /**
   * Descuento CON NOMBRE que ganó en este renglón, con la misma pareja
   * id + texto congelado que `lista` y `oferta`, y por el mismo motivo: un
   * ticket de hace seis meses tiene que reimprimirse diciendo "Empleados"
   * aunque ese descuento se haya renombrado o dado de baja.
   *
   * Se llena SOLO si el nombrado ganó. La regla es "gana el mayor" contra lo
   * que el renglón ya traía (descuento del cliente o puesto a mano), así que un
   * renglón con 25% de cliente y un nombrado del 20% queda en 25% y con esto en
   * nulo: el descuento no se aplicó ahí, y el reporte de cuánto costó cada
   * autorización no tiene que contarlo.
   */
  descuentoId: integer('descuento_id').references(() => descuentos.id, { onDelete: 'set null' }),
  descuentoNombre: text('descuento_nombre').notNull().default(''),
  /**
   * EL DESCUENTO PROPIO DEL RENGLÓN, antes de que el nombrado se lo pise.
   *
   * `descuento` guarda el que se COBRÓ; este, el que decidió una persona: el del
   * cliente, o el que puso el vendedor a mano. Cuando no hay nombrado los dos
   * valen lo mismo, y por eso parece redundante. No lo es.
   *
   * Sin esto, reabrir un borrador es una trampa: el 25% de "Atención por
   * tardanza" volvería al POS como si lo hubiera tipeado el vendedor, y el
   * autoguardado siguiente lo mandaría de vuelta como descuento manual — que el
   * servidor rebota contra el tope de descuento a mano del usuario antes de llegar a aplicar el
   * nombrado. El ticket quedaría sin poder guardarse, con un error sobre un
   * número que nadie escribió. Y quitar el nombrado en pantalla dejaría el
   * renglón en 0 en vez de volver al 10% que el cliente tiene por contrato.
   */
  descuentoBase: doublePrecision('descuento_base').notNull().default(0),
  /**
   * EL CUPÓN DE LA TIENDA (0190): de qué cupón vino parte del descuento del
   * renglón y cuánto fue (neto, sin IVA). Solo informa: la plata ya está en
   * `descuento`. Es lo que Métricas y la pantalla de cupones miden.
   */
  cuponId: integer('cupon_id').references(() => cupones.id, { onDelete: 'set null' }),
  cuponDescuento: doublePrecision('cupon_descuento').notNull().default(0),
  subtotal: doublePrecision('subtotal').notNull().default(0),
  /*
   * EL COSTO CONGELADO AL VENDER (0072) — sin esto no hay margen posible: el
   * costo de hoy no es el de la venta de marzo. Los tres son NULL en los
   * renglones anteriores a la migración ("sin dato" no es "costó cero": las
   * métricas los saltean y dicen cuántos son).
   *
   *   costoUnitario         el costo REAL por unidad (neto facturado + parte
   *                         sin factura entera). margen real = neto − esto.
   *   ivaAbsorbidoUnitario  la parte de ese costo que es IVA que el negocio
   *                         absorbe al vender (0 si vino todo facturado).
   *                         margen aparente = margen real + esto.
   *   porcSinFactura        el % del formato al momento de vender — congelado
   *                         para agrupar sin que el pasado cambie de bando.
   */
  costoUnitario: doublePrecision('costo_unitario'),
  ivaAbsorbidoUnitario: doublePrecision('iva_absorbido_unitario'),
  porcSinFactura: doublePrecision('porc_sin_factura'),
  refItemId: integer('ref_item_id'),                      // NC parcial → ítem original
}, (t) => ({
  ixVenta: index('ix_venta_items_venta').on(t.ventaId),
  /* Gerencia › Auditoría (0144): solo los renglones con precio o descuento puesto a mano. */
  ixAMano: index('ix_venta_items_a_mano').on(t.ventaId)
    .where(sql`${t.listaOrigen} = 'manual' OR (${t.descuento} > 0 AND ${t.descuentoId} IS NULL AND ${t.ofertaDescuento} = 0)`),
}));

/**
 * Cargos que no son mercadería: envío por Uber/cadete, packaging, un ajuste
 * puntual. Van como tabla y no como una columna suelta porque una venta puede
 * llevar más de uno y cada uno tiene su propia alícuota de IVA.
 */
export const ventaExtras = pgTable('venta_extras', {
  id: serial('id').primaryKey(),
  ventaId: integer('venta_id').notNull().references(() => ventas.id, { onDelete: 'cascade' }),
  concepto: text('concepto').notNull().default(''),
  importe: doublePrecision('importe').notNull().default(0),   // neto, sin IVA
  iva: doublePrecision('iva').notNull().default(21),
}, (t) => ({
  ixVenta: index('ix_venta_extras_venta').on(t.ventaId),
}));

export const ventaPagos = pgTable('venta_pagos', {
  id: serial('id').primaryKey(),
  ventaId: integer('venta_id').notNull().references(() => ventas.id, { onDelete: 'cascade' }),
  medio: medioPagoEnum('medio').notNull().default('efectivo'),
  /** Lo que se cobra por este medio, RECARGO INCLUIDO: es lo que pasa por el posnet. */
  importe: doublePrecision('importe').notNull().default(0),
  referencia: text('referencia').notNull().default(''),
  /**
   * EL PLAN DE CUOTAS (0100). Nula = no corresponde (efectivo, débito) o una
   * tarjeta cobrada sin plan; no es lo mismo que 1, que es "se eligió una
   * cuota". Solo puede ser uno de los planes que existen en configuración.
   */
  cuotas: integer('cuotas'),
  /**
   * CUÁNTO DE `importe` ES RECARGO, congelado al cobrar igual que el costo en
   * un renglón. Cambiar el % en configuración mañana no puede mover lo que ya
   * se cobró: la caja de un día cerrado dejaría de cerrar.
   *
   * Es la parte del cobro que NO es venta de mercadería, y es lo que permite
   * responder "cuánto me llevó la financiación este mes" sin estimar nada.
   */
  recargo: doublePrecision('recargo').notNull().default(0),
  /** Medio `nota_credito` (0236): la nota de crédito del cambio que paga esta parte. */
  ncVentaId: integer('nc_venta_id').references(() => ventas.id, { onDelete: 'restrict' }),
  /**
   * VUELTO EN EFECTIVO DE UNA TRANSFERENCIA (0258): lo que el cliente transfirió
   * DE MÁS por este renglón y la caja le devolvió en efectivo. `importe` sigue
   * siendo lo que paga de la venta; lo transferido es `importe + vuelto`. Solo
   * en «Transferencia» y «Transf. a proveedor»; el egreso del cajón es el
   * `caja_movimientos` con este `venta_pago_id`.
   */
  vuelto: doublePrecision('vuelto').notNull().default(0),
}, (t) => ({
  ixVenta: index('ix_venta_pagos_venta').on(t.ventaId),
  ixNc: index('ix_venta_pagos_nc').on(t.ncVentaId).where(sql`${t.ncVentaId} is not null`),
}));

/* ---------------- Cobranzas (recibos) ---------------- */
export const estadoCobranzaEnum = pgEnum('estado_cobranza', ['confirmada', 'anulada']);

/**
 * Recibo de cobranza. Es el gemelo de la orden de pago a proveedores:
 * medios de pago (N) + imputación a comprobantes de venta (N). Lo que no se
 * imputa queda `aCuenta` y sigue bajando el saldo del cliente.
 */
export const cobranzas = pgTable('cobranzas', {
  id: serial('id').primaryKey(),
  puntoVenta: text('punto_venta').notNull().default('0001'),
  numero: integer('numero').notNull().default(0),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  clienteId: integer('cliente_id').notNull().references(() => clientes.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  cajaSesionId: integer('caja_sesion_id').references(() => cajaSesiones.id, { onDelete: 'set null' }),
  total: doublePrecision('total').notNull().default(0),
  aCuenta: doublePrecision('a_cuenta').notNull().default(0),
  estado: estadoCobranzaEnum('estado').notNull().default('confirmada'),
  observaciones: text('observaciones').notNull().default(''),
  /* Gemelas de las de `ventas` (0059): anular un recibo le saca la plata al
   * arqueo del turno y le sube el saldo al cliente. Es la misma maniobra. */
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
  anuladoMotivo: text('anulado_motivo').notNull().default(''),
}, (t) => ({
  ixCliente: index('ix_cobranzas_cliente').on(t.clienteId),
  uqNumero: uniqueIndex('uq_cobranzas_numero').on(t.puntoVenta, t.numero),
  /* El arqueo lo consulta dos veces por cierre y no tenía índice. */
  ixCajaSesion: index('ix_cobranzas_caja_sesion').on(t.cajaSesionId),
}));

export const cobranzaPagos = pgTable('cobranza_pagos', {
  id: serial('id').primaryKey(),
  cobranzaId: integer('cobranza_id').notNull().references(() => cobranzas.id, { onDelete: 'cascade' }),
  medio: medioPagoEnum('medio').notNull().default('efectivo'),
  importe: doublePrecision('importe').notNull().default(0),
  referencia: text('referencia').notNull().default(''),
}, (t) => ({
  ixCobranza: index('ix_cobranza_pagos_cobranza').on(t.cobranzaId),
}));

export const cobranzaImputaciones = pgTable('cobranza_imputaciones', {
  id: serial('id').primaryKey(),
  cobranzaId: integer('cobranza_id').notNull().references(() => cobranzas.id, { onDelete: 'cascade' }),
  ventaId: integer('venta_id').notNull().references(() => ventas.id, { onDelete: 'restrict' }),
  importe: doublePrecision('importe').notNull().default(0),
}, (t) => ({
  ixCobranza: index('ix_cobranza_imput_cobranza').on(t.cobranzaId),
  ixVenta: index('ix_cobranza_imput_venta').on(t.ventaId),
}));

/* ---------------- Presupuestos (pedidos mayoristas) ---------------- */
/**
 * La BANDEJA DE ENTRADA de los pedidos mayoristas: hoy llegan por WhatsApp,
 * mañana entrarán solos desde la tienda web. NO es un comprobante fiscal ni
 * toca la caja — es una cotización con ciclo de vida:
 *
 *   borrador → enviado (precios congelados + vencimiento) → confirmado
 *   (el cliente dijo sí: acá SE RESERVA el stock mientras se arma el pedido)
 *   → cerrado (se convirtió en venta real, ref. `ventaId`) | cancelado
 *
 * "Vencido" no es un estado: es un ENVIADO cuya fecha pasó — se calcula al
 * mirarlo, sin procesos nocturnos. Un confirmado nunca vence solo: tiene
 * mercadería apartada; se cierra o se cancela a mano.
 */
/* La venta recuerda de qué presupuesto nació (reportes: cuánto entra por pedidos). */
/**
 * `pendiente` es EXCLUSIVO de los pedidos web: llegó desde el sitio y nadie de
 * la casa lo miró todavía. Aceptarlo lo convierte en `enviado` (la palabra de
 * la empresa); rechazarlo lo cancela. Los cotizados a mano nunca pasan por acá.
 */
export const estadoPresupuestoEnum = pgEnum('estado_presupuesto', [
  'borrador', 'enviado', 'confirmado', 'cerrado', 'cancelado', 'pendiente',
]);

export const presupuestos = pgTable('presupuestos', {
  id: serial('id').primaryKey(),
  codigo: text('codigo').notNull().default(''),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  /**
   * NULLABLE a propósito: un pedido web de un DNI desconocido llega SIN cliente
   * (los datos del formulario esperan en `webCliente`) y el alta se decide al
   * aceptar la orden — así una prueba o un spam no ensucian la base.
   */
  clienteId: integer('cliente_id').references(() => clientes.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'restrict' }),
  /** Quién lo cotizó (el admin) y a quién se le delegó el armado/cierre. */
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  vendedorId: integer('vendedor_id').references(() => usuarios.id, { onDelete: 'set null' }),
  estado: estadoPresupuestoEnum('estado').notNull().default('borrador'),
  /** Cómo se entrega: retiro en local | cadete | camioneta de la empresa. */
  entrega: text('entrega').notNull().default('retiro'),
  /** Se fija al ENVIAR: fecha de envío + validez configurada. */
  vencimiento: timestamp('vencimiento', { withTimezone: true }),
  ventaId: integer('venta_id').references(() => ventas.id, { onDelete: 'set null' }),
  /** true = al confirmar SE RESERVÓ stock; el cierre o la cancelación lo liberan. */
  reservado: boolean('reservado').notNull().default(false),
  /**
   * De dónde nació: 'manual' (cotizado en el POS) | 'web' (pedido del sitio).
   * Columna propia y no una marca en observaciones: el texto lo escribe el
   * cliente y pisaba la única forma de saber el origen.
   */
  origen: text('origen').notNull().default('manual'),
  /**
   * Foto del formulario del sitio: { nombre, apellido, telefono, dni }.
   * Queda SIEMPRE en los pedidos web (aunque el DNI haya matcheado un cliente):
   * es el registro de qué dijo el cliente, con su teléfono del momento.
   */
  webCliente: jsonb('web_cliente'),
  /** 0173: de qué modo de la tienda vino la orden web (null = no es del sitio). */
  modoTienda: text('modo_tienda').$type<'mayorista' | 'minorista'>(),
  /**
   * EL CUPÓN DE LA TIENDA MINORISTA (0190), congelado al pedir: el código como
   * lo escribió, lo que descontó en la mercadería (final, con IVA) y el envío
   * que regaló un cupón de envío gratis (null = no regaló o se coordinaba).
   */
  cuponId: integer('cupon_id').references(() => cupones.id, { onDelete: 'set null' }),
  cuponCodigo: text('cupon_codigo').notNull().default(''),
  cuponDescuento: doublePrecision('cupon_descuento').notNull().default(0),
  cuponEnvio: doublePrecision('cupon_envio'),
  observaciones: text('observaciones').notNull().default(''),
  /** Totales CONGELADOS al cotizar: son la palabra dada al cliente. */
  subtotalNeto: doublePrecision('subtotal_neto').notNull().default(0),
  ivaTotal: doublePrecision('iva_total').notNull().default(0),
  total: doublePrecision('total').notNull().default(0),
}, (t) => ({
  /*
   * La tabla no tenía NINGÚN índice (0060). El primero es el que más duele: el
   * contador de pedidos web pendientes lo pollea CADA navegador abierto, cada
   * 30 segundos, y hacía scan completo de una tabla que crece todos los días.
   */
  ixEstadoOrigen: index('ix_presupuestos_estado_origen').on(t.estado, t.origen),
  ixCliente: index('ix_presupuestos_cliente').on(t.clienteId),
}));

export const presupuestoItems = pgTable('presupuesto_items', {
  id: serial('id').primaryKey(),
  presupuestoId: integer('presupuesto_id').notNull().references(() => presupuestos.id, { onDelete: 'cascade' }),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'set null' }),
  /** Etiquetas congeladas: el papel dice lo mismo aunque se renombre el producto. */
  nombre: text('nombre').notNull().default(''),
  detalle: text('detalle').notNull().default(''),
  cantidad: doublePrecision('cantidad').notNull().default(0),
  /** Lo que el vendedor ARMÓ de verdad. Null = todavía no se armó (= pedida). */
  cantidadArmada: doublePrecision('cantidad_armada'),
  /**
   * Paquetes de este renglón que faltaba armar al confirmar (0206): están reservados
   * como GRANEL (× su tamaño) y se fraccionan al cargar lo armado. Lo reservado del
   * renglón es siempre `cantidad − porArmar` paquetes más ese granel.
   */
  porArmar: integer('por_armar').notNull().default(0),
  /** Precio NETO unitario congelado + condiciones con las que se cotizó. */
  precioLista: doublePrecision('precio_lista').notNull().default(0),
  descuento: doublePrecision('descuento').notNull().default(0),
  iva: doublePrecision('iva').notNull().default(21),
  lista: text('lista').notNull().default(''),
  /*
   * La lista con la que se cotizó, por ID (0060). `lista` de arriba es su nombre
   * congelado para el papel; este es el que el sistema puede verificar. Sin él,
   * cerrar el presupuesto en el POS mandaba el precio sin decir de dónde salía y
   * el portero de precios lo tomaba por un precio pisado a mano.
   */
  listaId: integer('lista_id').references(() => listasVenta.id, { onDelete: 'set null' }),
  ofertaNombre: text('oferta_nombre').notNull().default(''),
  /** La oferta que cotizó el renglón, por id (0180): el nombre de al lado puede repetirse. */
  ofertaId: integer('oferta_id').references(() => ofertas.id, { onDelete: 'set null' }),
  /**
   * La parte del `descuento` que es del CUPÓN (0190), como fracción (0,1 = 10 %):
   * el descuento total es 1 − (1 − el del barrio)(1 − este). Con eso la caja
   * sabe cuánto del descuento del renglón fue el cupón, a cualquier cantidad.
   */
  cuponPct: doublePrecision('cupon_pct').notNull().default(0),
  motivo: text('motivo').notNull().default(''),
}, (t) => ({
  ixPresupuesto: index('ix_presupuesto_items_presupuesto').on(t.presupuestoId),
  ixOferta: index('ix_presupuesto_items_oferta').on(t.ofertaId).where(sql`oferta_id is not null`),
}));

/* ---------------- Imágenes del sitio web ---------------- */
/**
 * Imágenes que carga el módulo Web: fotos de producto, imagen de categoría,
 * logo de marca y banners del sitio. POLIMÓRFICA (`tipo` + `refId`, sin FK):
 * una tabla y un endpoint en vez de cuatro. El binario vive como base64 y se
 * sirve por `GET /tienda/imagenes/:tipo/:refId` — el catálogo público solo
 * lleva la URL, nunca los bytes.
 */
export const tipoImagenWebEnum = pgEnum('tipo_imagen_web', ['producto', 'categoria', 'marca', 'banner', 'logo', 'favicon', 'compartir']);

export const webImagenes = pgTable('web_imagenes', {
  id: serial('id').primaryKey(),
  tipo: tipoImagenWebEnum('tipo').notNull(),
  refId: integer('ref_id').notNull(),
  mime: text('mime').notNull().default('image/jpeg'),
  /** Base64 SIN el prefijo data-URL. */
  data: text('data').notNull(),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  uqRef: uniqueIndex('uq_web_imagen').on(t.tipo, t.refId),
}));

/* ---------------- Cash Flow: la caja central de efectivo del dueño (0133) ---------------- */
/** Una sola fila: desde qué día arranca el control y con cuánto efectivo en mano. */
export const cashflowCaja = pgTable('cashflow_caja', {
  id: serial('id').primaryKey(),
  fechaInicio: date('fecha_inicio').notNull(),
  saldoInicial: doublePrecision('saldo_inicial').notNull().default(0),
  abiertaEn: timestamp('abierta_en', { withTimezone: true }).notNull().defaultNow(),
  abiertaPor: integer('abierta_por').references(() => usuarios.id, { onDelete: 'set null' }),
  observaciones: text('observaciones').notNull().default(''),
  /** 0145: desde qué diferencia se propone mandar una caja a «Cajas a controlar». */
  umbralControlar: doublePrecision('umbral_controlar').notNull().default(5000),
});
/**
 * CAJAS A CONTROLAR (0145): el turno que el dueño marcó al ver una diferencia
 * grande (en el sobre, el cierre o un control), hasta que la resuelva. Una
 * sola pendiente por turno. Ver `cashflow/a-controlar.ts`.
 */
export const cajasAControlar = pgTable('cajas_a_controlar', {
  id: serial('id').primaryKey(),
  cajaSesionId: integer('caja_sesion_id').notNull().references(() => cajaSesiones.id, { onDelete: 'cascade' }),
  /** Dónde se marcó: 'sobre' | 'cierre' | 'control'. */
  origen: text('origen').notNull(),
  nota: text('nota').notNull().default(''),
  marcadaEn: timestamp('marcada_en', { withTimezone: true }).notNull().defaultNow(),
  marcadaPor: integer('marcada_por').references(() => usuarios.id, { onDelete: 'set null' }),
  resueltaEn: timestamp('resuelta_en', { withTimezone: true }),
  resueltaPor: integer('resuelta_por').references(() => usuarios.id, { onDelete: 'set null' }),
  resolucion: text('resolucion').notNull().default(''),
}, (t) => ({
  uqPendiente: uniqueIndex('uq_caja_a_controlar_pendiente').on(t.cajaSesionId).where(sql`${t.resueltaEn} IS NULL`),
}));
/** Los motivos de ingreso/egreso que configura el dueño. `clase` gasto = crea el gasto en Gastos. */
export const cashflowConceptos = pgTable('cashflow_conceptos', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  tipo: text('tipo').notNull(),
  clase: text('clase').notNull().default('movimiento'),
  gastoCategoriaId: integer('gasto_categoria_id').references(() => gastoCategorias.id, { onDelete: 'set null' }),
  activo: boolean('activo').notNull().default(true),
  orden: integer('orden').notNull().default(0),
  /** 0192: dónde se ofrece (al menos uno) y si la descripción es obligatoria. La misma lista sirve a las dos cajas. */
  enCashflow: boolean('en_cashflow').notNull().default(true),
  enCaja: boolean('en_caja').notNull().default(true),
  pideDetalle: boolean('pide_detalle').notNull().default(false),
  /** 0226: el egreso se puede pasar a la cuenta de un proveedor (antes: solo si el nombre decía «depósito»). */
  aplicaProveedor: boolean('aplica_proveedor').notNull().default(false),
});
/** El control de un sobre: lo que mandó el cajero contra lo que contó el dueño. Uno vigente por sobre. */
export const cashflowSobres = pgTable('cashflow_sobres', {
  id: serial('id').primaryKey(),
  cajaSesionId: integer('caja_sesion_id').notNull().references(() => cajaSesiones.id, { onDelete: 'restrict' }),
  enviado: doublePrecision('enviado').notNull(),
  contado: doublePrecision('contado').notNull(),
  diferencia: doublePrecision('diferencia').notNull(),
  motivo: text('motivo').notNull().default(''),
  controladoEn: timestamp('controlado_en', { withTimezone: true }).notNull().defaultNow(),
  controladoPor: integer('controlado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  anuladoMotivo: text('anulado_motivo').notNull().default(''),
  /** 0136: sobre que NO corresponde (ya en el saldo inicial, extraviado): sin ingreso y sin faltante al cajero. */
  descartado: boolean('descartado').notNull().default(false),
  /** 0136: el conteo a ciegas del dueño, billete por billete (+ monedas y otros). */
  billetes: jsonb('billetes').notNull().default({}),
  otros: doublePrecision('otros').notNull().default(0),
}, (t) => ({
  ixSesion: index('ix_cashflow_sobres_sesion').on(t.cajaSesionId),
}));
/** «Contar mi caja» (0134): lo contado billete por billete contra lo que debía haber. */
export const cashflowConteos = pgTable('cashflow_conteos', {
  id: serial('id').primaryKey(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  billetes: jsonb('billetes').notNull().default({}),
  otros: doublePrecision('otros').notNull().default(0),
  contado: doublePrecision('contado').notNull(),
  esperado: doublePrecision('esperado').notNull(),
  diferencia: doublePrecision('diferencia').notNull(),
  ajustado: boolean('ajustado').notNull().default(false),
  motivo: text('motivo').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  /** 0136: lo que había en sobres sin controlar al contar (explica un «sobrante» que era un sobre). */
  enTransito: doublePrecision('en_transito').notNull().default(0),
});
/** El libro: cada ingreso y egreso con su origen. No se borra: se anula con motivo. */
export const cashflowMovimientos = pgTable('cashflow_movimientos', {
  id: serial('id').primaryKey(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  tipo: text('tipo').notNull(),
  origen: text('origen').notNull(),
  importe: doublePrecision('importe').notNull(),
  conceptoId: integer('concepto_id').references(() => cashflowConceptos.id, { onDelete: 'restrict' }),
  sobreId: integer('sobre_id').references(() => cashflowSobres.id, { onDelete: 'restrict' }),
  pagoId: integer('pago_id').references(() => proveedorPagos.id, { onDelete: 'restrict' }),
  gastoId: integer('gasto_id').references(() => gastos.id, { onDelete: 'restrict' }),
  /** El ajuste de un conteo (0134). */
  conteoId: integer('conteo_id').references(() => cashflowConteos.id, { onDelete: 'restrict' }),
  /** Efectivo por transferencia (0191): quién transfirió y a qué cuenta. NULL = salió en efectivo. */
  cambioPor: text('cambio_por'),
  cambioCuenta: text('cambio_cuenta'),
  detalle: text('detalle').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  anuladoMotivo: text('anulado_motivo').notNull().default(''),
  /** 0221: el empleado del adelanto de sueldo (obligatorio con un concepto de adelanto). */
  personalId: integer('personal_id').references((): AnyPgColumn => personal.id, { onDelete: 'restrict' }),
  /** 0254: el mes de sueldo que se paga ('AAAA-MM'), con el concepto de sueldo (Sueldos › A pagar lo cuenta). */
  sueldoMes: text('sueldo_mes'),
}, (t) => ({
  ixFecha: index('ix_cashflow_mov_fecha').on(t.fecha),
}));

/**
 * DEPÓSITOS DEL COLABORADOR (0262). El dueño pide el depósito con el MISMO pago
 * de la caja central (`pago`: el cuerpo de `/cashflow/pagos`, con facturas,
 * fletes y parte de Coffit); el colaborador lo hace y sube la foto, y recién ahí
 * nacen el pago al proveedor y el egreso del Cash Flow (`movimientoId`). Si eso
 * falla, el depósito igual queda hecho y `errorPago` dice qué falta resolver.
 * La foto va en la fila pero las listas nunca la seleccionan.
 */
export const depositos = pgTable('depositos', {
  id: serial('id').primaryKey(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'restrict' }),
  /** La cuenta de la ficha: se muestra viva hasta depositar; `cuentaUsada` la congela. */
  cuentaId: integer('cuenta_id').references(() => proveedorCuentas.id, { onDelete: 'set null' }),
  importe: doublePrecision('importe').notNull(),
  pago: jsonb('pago').$type<Record<string, unknown>>().notNull(),
  paraCuando: date('para_cuando', { mode: 'string' }),
  nota: text('nota').notNull().default(''),
  /** pendiente → depositado → controlado; pendiente → no_pude (vuelve a pendiente al corregirlo); pendiente/no_pude → cancelado. */
  estado: text('estado').notNull().default('pendiente'),
  motivo: text('motivo').notNull().default(''),
  pedidoPor: integer('pedido_por').references(() => usuarios.id, { onDelete: 'set null' }),
  pedidoEn: timestamp('pedido_en', { withTimezone: true }).notNull().defaultNow(),
  depositadoPor: integer('depositado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  depositadoEn: timestamp('depositado_en', { withTimezone: true }),
  fechaDeposito: date('fecha_deposito', { mode: 'string' }),
  comprobante: text('comprobante').notNull().default(''),
  cuentaUsada: text('cuenta_usada').notNull().default(''),
  fotoNombre: text('foto_nombre').notNull().default(''),
  fotoMime: text('foto_mime'),
  /** Base64 SIN el prefijo data-URL, igual que `gasto_adjuntos`. */
  fotoData: text('foto_data'),
  movimientoId: integer('movimiento_id').references(() => cashflowMovimientos.id, { onDelete: 'set null' }),
  errorPago: text('error_pago').notNull().default(''),
  controladoPor: integer('controlado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  controladoEn: timestamp('controlado_en', { withTimezone: true }),
}, (t) => ({
  ixEstado: index('ix_depositos_estado').on(t.estado, t.id),
}));

/**
 * Telemetría ANÓNIMA del sitio web: qué se mira y cuánto tiempo. La sesión es
 * un UUID que vive en el navegador del visitante — sin nombre, sin IP, sin
 * cookie de terceros. `productoId` va SIN foreign key a propósito: es registro
 * histórico, no debe frenar un borrado de producto ni encarecer cada insert.
 *
 * Tipos: 'vista_pagina' (ruta) · 'vista_producto' (productoId + segundos EN
 * PANTALLA medidos por visibilidad real) · 'agregar_carrito' (productoId).
 */
export const webEventos = pgTable('web_eventos', {
  id: serial('id').primaryKey(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  sesion: text('sesion').notNull().default(''),
  /** En qué modo de la tienda pasó (0179): las métricas van separadas por modo. */
  modo: text('modo').$type<'mayorista' | 'minorista'>().notNull().default('mayorista'),
  /** vista_pagina · vista_producto · agregar_carrito · busqueda · pedido (0179: el pedido enviado, para el embudo). */
  tipo: text('tipo').notNull(),
  ruta: text('ruta').notNull().default(''),
  productoId: integer('producto_id'),
  /** Con qué oferta estaba publicado el producto en ese momento (0180); lo pone el servidor. Sin FK: la oferta se puede borrar. */
  ofertaId: integer('oferta_id'),
  segundos: doublePrecision('segundos').notNull().default(0),
  /** Solo en `llegada` (0194): el canal por el que entró la sesión (lo clasifica el servidor, ver web/origen-llegada.ts). */
  origen: text('origen'),
  /** Solo en `llegada` (0194): el sitio que la mandó o la campaña. */
  origenDetalle: text('origen_detalle'),
  /** Solo en `llegada` (0195): el link medible por el que entró la sesión. */
  linkId: integer('link_id').references(() => webLinks.id, { onDelete: 'set null' }),
}, (t) => ({
  ixFecha: index('ix_web_eventos_fecha').on(t.fecha),
  ixModoFecha: index('ix_web_eventos_modo_fecha').on(t.modo, t.fecha),
  ixProducto: index('ix_web_eventos_producto').on(t.productoId),
  ixOferta: index('ix_web_eventos_oferta').on(t.ofertaId).where(sql`oferta_id is not null`),
  ixLink: index('ix_web_eventos_link').on(t.linkId).where(sql`link_id is not null`),
  ixSesion: index('ix_web_eventos_sesion').on(t.sesion),
}));

/**
 * LINKS MEDIBLES (0195): un código corto (`/l/<codigo>` en la tienda) que lleva
 * a `destino` en un `modo`. `canal` viaja como utm_source para «De dónde
 * llegan». Desactivado, el link sigue abriendo la tienda pero ya no cuenta.
 */
export const webLinks = pgTable('web_links', {
  id: serial('id').primaryKey(),
  codigo: text('codigo').notNull().unique(),
  nombre: text('nombre').notNull(),
  modo: text('modo').$type<'mayorista' | 'minorista'>().notNull(),
  destino: text('destino').notNull().default('/'),
  canal: text('canal').notNull().default(''),
  activo: boolean('activo').notNull().default(true),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
});

/**
 * «EMPEZAR DE 0» LAS MÉTRICAS DE UNA TIENDA (0194): una fila por cada vez. Las
 * métricas de ese modo cuentan desde la última; la telemetría anterior se borra.
 */
export const webMetricasReinicios = pgTable('web_metricas_reinicios', {
  id: serial('id').primaryKey(),
  modo: text('modo').$type<'mayorista' | 'minorista'>().notNull(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  eventosBorrados: integer('eventos_borrados').notNull().default(0),
}, (t) => ({
  ixModo: index('ix_web_metricas_reinicios_modo').on(t.modo, t.fecha),
}));

/**
 * INGRESO A LA TIENDA MAYORISTA (0155): una fila por DNI. `pendiente` hasta que
 * alguien del ERP decide; `bloqueado` = rechazado o deshabilitado (no entra ni
 * puede volver a pedir). `clienteId`: su ficha (la que ya tenía ese DNI, o la
 * que se crea al habilitar).
 */
export const tiendaAccesos = pgTable('tienda_accesos', {
  id: serial('id').primaryKey(),
  dni: text('dni').notNull(),
  nombre: text('nombre').notNull(),
  /** 10 dígitos (área + abonado), como los guarda `telefonoArgentino`. */
  whatsapp: text('whatsapp').notNull(),
  localidad: text('localidad').notNull().default(''),
  cuit: text('cuit').notNull().default(''),
  clienteId: integer('cliente_id').references(() => clientes.id, { onDelete: 'set null' }),
  estado: text('estado').$type<'pendiente' | 'habilitado' | 'bloqueado'>().notNull().default('pendiente'),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  resueltoEn: timestamp('resuelto_en', { withTimezone: true }),
  resueltoPor: integer('resuelto_por').references(() => usuarios.id, { onDelete: 'set null' }),
  avisadoRecibidaEn: timestamp('avisado_recibida_en', { withTimezone: true }),
  avisadoHabilitadoEn: timestamp('avisado_habilitado_en', { withTimezone: true }),
  ultimoIngreso: timestamp('ultimo_ingreso', { withTimezone: true }),
}, (t) => ({
  uxDni: uniqueIndex('ux_tienda_accesos_dni').on(t.dni),
  ixEstado: index('ix_tienda_accesos_estado').on(t.estado, t.creadoEn),
}));

/** El aparato que ingresó a la tienda (0155): solo el HASH del token; vence a los 90 días sin uso. */
export const tiendaSesiones = pgTable('tienda_sesiones', {
  tokenHash: text('token_hash').primaryKey(),
  /** De UN acceso mayorista o de UN comprador minorista (0178), nunca de los dos (CHECK en la migración). */
  accesoId: integer('acceso_id').references(() => tiendaAccesos.id, { onDelete: 'cascade' }),
  compradorId: integer('comprador_id').references((): any => tiendaCompradores.id, { onDelete: 'cascade' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  expiraEn: timestamp('expira_en', { withTimezone: true }).notNull(),
}, (t) => ({
  ixAcceso: index('ix_tienda_sesiones_acceso').on(t.accesoId),
  ixComprador: index('ix_tienda_sesiones_comprador').on(t.compradorId),
}));

/**
 * EL COMPRADOR MINORISTA (0173): su teléfono (10 dígitos, área + abonado) es la
 * clave. Desde 0178 ingresa con él para ver precios y comprar: se registra con
 * nombre, apellido y dirección y entra en el momento; el ERP lo puede bloquear.
 */
export const tiendaCompradores = pgTable('tienda_compradores', {
  id: serial('id').primaryKey(),
  telefono: text('telefono').notNull().unique(),
  nombre: text('nombre').notNull().default(''),
  apellido: text('apellido').notNull().default(''),
  /* Sus direcciones, con nombre, en `tienda_direcciones` (0200). */
  pedidos: integer('pedidos').notNull().default(0),
  /** Bloqueado desde el ERP (0178): no entra y se le cierran las sesiones. */
  bloqueado: boolean('bloqueado').notNull().default(false),
  ultimoIngreso: timestamp('ultimo_ingreso', { withTimezone: true }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * LAS DIRECCIONES GUARDADAS DEL COMPRADOR MINORISTA (0200): hasta dos, con
 * nombre («Casa», «Trabajo»). Se eligen en el checkout; el navegador las ve a
 * medias (con un WhatsApp ajeno no se ven los datos de nadie).
 */
export const tiendaDirecciones = pgTable('tienda_direcciones', {
  id: serial('id').primaryKey(),
  compradorId: integer('comprador_id').notNull().references(() => tiendaCompradores.id, { onDelete: 'cascade' }),
  nombre: text('nombre').notNull(),
  direccion: text('direccion').notNull(),
  localidad: text('localidad').notNull().default(''),
  referencia: text('referencia').notNull().default(''),
  /** Dónde recibe (0185), marcado en el mapa del checkout: con él se sabe su barrio. El navegador no lo ve. */
  lat: doublePrecision('lat'),
  lng: doublePrecision('lng'),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * LOS BARRIOS DEL ENVÍO MINORISTA (0185): el contorno que dibuja el dueño en
 * Tienda online › Configuración y su costo de envío (null = sin costo propio).
 */
export const barrios = pgTable('barrios', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  /** [[lat, lng], …], al menos 3 puntos. */
  poligono: jsonb('poligono').$type<[number, number][]>().notNull(),
  costoEnvio: doublePrecision('costo_envio'),
  activo: boolean('activo').notNull().default(true),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
});

/** Las promos por barrio (0185): envío gratis, envío a precio fijo o descuento %, por días y fechas. */
export const barrioPromos = pgTable('barrio_promos', {
  id: serial('id').primaryKey(),
  barrioIds: jsonb('barrio_ids').$type<number[]>().notNull().default([]),
  /** 'envio_gratis' | 'envio_fijo' | 'descuento' */
  tipo: text('tipo').notNull(),
  /** $ del envío (envio_fijo) o % (descuento); 0 en envio_gratis. */
  valor: doublePrecision('valor').notNull().default(0),
  /** Días de la semana (0 = domingo); vacío = todos. */
  dias: jsonb('dias').$type<number[]>().notNull().default([]),
  desde: date('desde'),
  hasta: date('hasta'),
  minimo: doublePrecision('minimo').notNull().default(0),
  activa: boolean('activa').notNull().default(true),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
});

/* ============================================================================
 * GASTOS — lo que la empresa PAGA y no es mercadería
 * ==========================================================================*/
/**
 * Por qué NO reusa `comprobantes` (el de compras):
 *   - Un comprobante de compra tiene ÍTEMS con producto y mueve stock; un gasto
 *     no tiene producto ninguno: tiene una categoría contable.
 *   - El comprobante alimenta el costo del catálogo y el precio de venta; el
 *     gasto no toca ni un precio.
 *   - Mezclarlos obligaría a que la mitad de las columnas fueran nulas en la
 *     mitad de las filas, y a filtrar por tipo en cada consulta de compras.
 *
 * Lo que SÍ comparten es el proveedor (misma tabla) y el libro de IVA compras,
 * que se arma con la unión de los dos — cada uno con su consulta.
 */
export const tipoGastoEnum = pgEnum('tipo_gasto', ['fijo', 'variable']);
export const tipoDocGastoEnum = pgEnum('tipo_doc_gasto', [
  'factura', 'ticket', 'recibo', 'nota_credito', 'otro',
]);
export const estadoGastoEnum = pgEnum('estado_gasto', ['pendiente', 'pagado', 'anulado']);
export const frecuenciaGastoEnum = pgEnum('frecuencia_gasto', [
  'mensual', 'bimestral', 'trimestral', 'semestral', 'anual',
]);

/**
 * Plan de gastos: la lista de rubros contra la que se imputa cada gasto. El
 * `tipo` (fijo/variable) es lo que hace útil el reporte de gerencia: el
 * alquiler no se compara con el combustible.
 *
 * No se borran si tienen gastos imputados (restrict): la historia tiene que
 * seguir siendo explicable. Se dan de baja con `activa: false`.
 */
export const gastoCategorias = pgTable('gasto_categorias', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  tipo: tipoGastoEnum('tipo').notNull().default('variable'),
  descripcion: text('descripcion').notNull().default(''),
  activa: boolean('activa').notNull().default(true),
  orden: integer('orden').notNull().default(0),
  /**
   * CÓMO ENTRA EN RESULTADOS (0152): `normal` va como gasto fijo o variable
   * según `tipo`; `sueldos` cede ante la planilla de empleados; `iibb`,
   * `municipalidad` y `comisiones` son el pago REAL que reemplaza al estimado
   * del mes; `financiero` va abajo del operativo; `ganancias` no entra (manda
   * el estimado del año) y `fuera` no es gasto del resultado.
   */
  resultado: text('resultado').notNull().default('normal'),
  /** Un gasto de este rubro SIN local: true = se reparte entre los locales por ventas; false = «Administración». */
  reparte: boolean('reparte').notNull().default(true),
}, (t) => ({
  uqNombre: uniqueIndex('uq_gasto_categoria_nombre').on(t.nombre),
}));

/**
 * El gasto: un comprobante que la empresa recibió y tiene que pagar.
 *
 * `proveedorId` es opcional a propósito: el ticket de nafta o la changa del
 * momento no justifican dar de alta un proveedor, y obligar a hacerlo termina
 * en un "Varios" que junta todo. Para esos casos queda `proveedorTexto`, que
 * es dato descriptivo y nada más — sin proveedor no hay cuenta corriente.
 *
 * `pagado` está DESNORMALIZADO (es la suma de las imputaciones que apuntan a
 * este gasto) porque la bandeja de cuentas a pagar lo filtra y ordena en cada
 * carga. Se recalcula dentro de la misma transacción que la imputación.
 */
/**
 * A qué negocio se imputa el gasto. Mismo CUIT, misma empresa, pero el dueño
 * tiene DOS negocios (la distribuidora y la cafetería): separar la imputación
 * es lo que permite responder "¿cuánto me cuesta la cafetería por mes?" sin
 * inventar un CUIT ni una sucursal con stock.
 */
export const negocioGastoEnum = pgEnum('negocio_gasto', ['distribuidora', 'cafeteria']);

export const gastos = pgTable('gastos', {
  id: serial('id').primaryKey(),
  // La del papel (define el período) y la de carga (cuándo entró al sistema).
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  fechaCarga: timestamp('fecha_carga', { withTimezone: true }).notNull().defaultNow(),
  tipoDoc: tipoDocGastoEnum('tipo_doc').notNull().default('factura'),
  letra: letraComprobanteEnum('letra').notNull().default('B'),
  /** Libre: los servicios numeran como se les da la gana ("0002-00013456"). */
  numero: text('numero').notNull().default(''),
  proveedorId: integer('proveedor_id').references(() => proveedores.id, { onDelete: 'restrict' }),
  proveedorTexto: text('proveedor_texto').notNull().default(''),
  categoriaId: integer('categoria_id').notNull().references(() => gastoCategorias.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  descripcion: text('descripcion').notNull().default(''),
  condicionPago: condicionPagoEnum('condicion_pago').notNull().default('contado'),
  vencimiento: timestamp('vencimiento', { withTimezone: true }),
  neto: doublePrecision('neto').notNull().default(0),
  iva: doublePrecision('iva').notNull().default(0),
  /**
   * TODO lo que suma abajo del IVA, junto. Se mantiene porque es lo que leen
   * el resumen y los listados; su DETALLE son las tres columnas de abajo
   * (0071) y la diferencia, si la hay, es lo que se cargó sin detallar.
   */
  otros: doublePrecision('otros').notNull().default(0),
  /*
   * El pie abierto (0071). No es cosmética: cada uno termina en un lugar
   * distinto — la percepción de D.G.R. se computa contra Ingresos Brutos, la
   * de D.G.I. contra el impuesto nacional, y los impuestos internos no se
   * recuperan (son costo). En una sola bolsa eso no se puede reclamar.
   */
  impInternos: doublePrecision('imp_internos').notNull().default(0),
  percDgi: doublePrecision('perc_dgi').notNull().default(0),
  percDgr: doublePrecision('perc_dgr').notNull().default(0),
  total: doublePrecision('total').notNull().default(0),
  pagado: doublePrecision('pagado').notNull().default(0),
  estado: estadoGastoEnum('estado').notNull().default('pendiente'),
  negocio: negocioGastoEnum('negocio').notNull().default('distribuidora'),
  /** Cuándo entra a la cuenta con Coffit si su fecha cae en un mes cerrado (0120). */
  cuentaFecha: timestamp('cuenta_fecha', { withTimezone: true }),
  /** Si lo generó un gasto fijo, de cuál salió (para no duplicar el período). */
  recurrenteId: integer('recurrente_id'),
  /** El mes al que corresponde (0152, devengado; día 1). Vacío = el mes de `fecha`. */
  periodo: date('periodo', { mode: 'string' }),
  /** 0216: repartido entre locales por % (copiado de su gasto fijo). Con reparto no hay local. */
  reparto: jsonb('reparto').$type<RepartoLocal[] | null>(),
  /** La NC de un gasto (0115): contra qué gasto descuenta. Su saldo baja por la NC. */
  refGastoId: integer('ref_gasto_id'),
  observaciones: text('observaciones').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  ixFecha: index('ix_gastos_fecha').on(t.fecha),
  ixEstado: index('ix_gastos_estado').on(t.estado, t.vencimiento),
  ixCategoria: index('ix_gastos_categoria').on(t.categoriaId),
  ixProveedor: index('ix_gastos_proveedor').on(t.proveedorId),
  // La previa de gastos fijos consulta por esta columna DENTRO de la
  // transacción que bloquea las plantillas: sin índice es un seq scan de la
  // tabla entera con las filas tomadas.
  ixRecurrente: index('ix_gastos_recurrente').on(t.recurrenteId),
}));

/**
 * LOS RENGLONES DEL GASTO (0067): concepto + monto FINAL, como se lee del
 * papel ("abono $45.000, reconexión $8.000"). El total del gasto es la suma.
 * Reemplazaron a la descripción libre en la carga — `gastos.descripcion` se
 * escribe sola con los conceptos para que listados y búsquedas sigan andando,
 * y los gastos viejos (sin renglones) conservan la suya.
 */
export const gastoItems = pgTable('gasto_items', {
  id: serial('id').primaryKey(),
  gastoId: integer('gasto_id').notNull().references(() => gastos.id, { onDelete: 'cascade' }),
  concepto: text('concepto').notNull().default(''),
  monto: doublePrecision('monto').notNull().default(0),
  /** 0196: unidades del renglón, opcional (NULL = no va por unidad). El precio por unidad se calcula: monto / cantidad. */
  cantidad: doublePrecision('cantidad'),
  /*
   * EL FLETE DE MERCADERÍA (0244). En la factura de un transporte (`proveedores.traeMercaderia`)
   * cada renglón dice de dónde vino: 'proveedor' (de quién trajo y, cuando se sabe, de qué
   * factura o remito suyo) u 'otro' (algo que no es de un proveedor). NULL = renglón de un
   * gasto común, o de un flete cargado antes de la regla (sin asignar todavía).
   * `fleteReferencia` es el número de la factura o el remito del proveedor tal como se
   * escribió cuando todavía no estaba cargada; al cargarla se vincula (`fleteComprobanteId`).
   */
  fleteOrigen: text('flete_origen').$type<'proveedor' | 'otro'>(),
  fleteProveedorId: integer('flete_proveedor_id').references((): AnyPgColumn => proveedores.id, { onDelete: 'set null' }),
  fleteComprobanteId: integer('flete_comprobante_id').references((): AnyPgColumn => comprobantes.id, { onDelete: 'set null' }),
  fleteReferencia: text('flete_referencia').notNull().default(''),
  /** Cuándo quedó atado a su papel (0266, lo anota un trigger): ese día entra la parte de Coffit a su cuenta. */
  fleteVinculadoEn: timestamp('flete_vinculado_en', { withTimezone: true }),
}, (t) => ({
  ixGasto: index('ix_gasto_items_gasto').on(t.gastoId),
  ixFleteProveedor: index('ix_gasto_items_flete_proveedor').on(t.fleteProveedorId).where(sql`${t.fleteOrigen} = 'proveedor'`),
  ixFleteComprobante: index('ix_gasto_items_flete_comprobante').on(t.fleteComprobanteId).where(sql`${t.fleteComprobanteId} is not null`),
}));

/* ============================================================================
 * ENVÍOS A CAFETERÍA — el puente con coffit
 * ============================================================================
 * La cafetería es del MISMO dueño y el MISMO CUIT, pero su stock lo maneja
 * OTRO sistema (coffit). Por eso esto NO es una transferencia entre
 * sucursales: no hay receptor en el ERP. Es un PUNTO DE SALIDA — la mercadería
 * egresa del stock de la distribuidora valorizada A COSTO (congelado en el
 * documento, porque los costos cambian) y ahí termina la responsabilidad del
 * ERP. El ERP nunca muestra existencias de Cafetería: dos sistemas contando la
 * misma leche siempre terminan descuadrando.
 *
 * Los renglones llevan SNAPSHOT (nombre, unidad, códigos): el remito que lee
 * coffit tiene que decir lo mismo dentro de seis meses aunque el producto se
 * renombre, y el código de barras es la clave del mapeo del lado coffit.
 */
/*
 * Sin `tipo_envio_cafe` ni `destino_envio_cafe` desde el 9/8/2026: no hay
 * devoluciones (coffit recibe y punto: una corrección es EDITAR el envío), y el
 * destino de cada renglón (venta/uso) es una decisión DE COFFIT — el ERP la
 * pedía, la guardaba y jamás la leía. La clasificación vive donde vive el stock.
 */
/**
 * Ciclo de vida en DOS estados: el envío nace 'enviado' (egresa stock y congela
 * costo en el mismo acto — con el envío ya se da por hecho que coffit lo
 * recibió) y solo puede pasar a 'anulado' (reversión completa). Las etapas
 * pedido/transito/recibido se colapsaron el 9/8/2026: eran teatro de un viaje
 * que en la práctica es cruzar la calle, y cada etapa era un lugar más donde
 * el estado del ERP y el de coffit podían divergir.
 */
export const estadoEnvioCafeEnum = pgEnum('estado_envio_cafe', ['enviado', 'anulado']);
/**
 * En qué unidad habla `cantidad`, EXPLÍCITO. Antes se deducía de si
 * `presentacionId` venía en null — la ambigüedad exacta que puede convertir 10
 * paquetes de 500 g en 10 kg del lado de coffit.
 *   granel  → cantidad en KG (tamKg = 1)
 *   paquete → cantidad en PAQUETES de la presentación (tamKg = kg por paquete)
 *   unidad  → cantidad en UNIDADES de producto entero (tamKg = 0: no aplica)
 */
export const modoEnvioCafeEnum = pgEnum('modo_envio_cafe', ['granel', 'paquete', 'unidad']);
/**
 * HACIA DÓNDE VA LA MERCADERÍA (0097). El documento es el MISMO en los dos
 * sentidos —cabecera, renglones, remito, versión, anulación—; lo único que
 * cambia es de qué lado se mueve el stock y de dónde sale el costo:
 *
 *   · `salida`  — la distribuidora le manda al café. El stock EGRESA y el
 *     costo lo sabe el ERP (el del formato de compra).
 *   · `entrada` — el café manda lo que elabora a una sucursal, para
 *     venderse en el mostrador. El stock INGRESA y el costo lo DECLARA la
 *     cafetería, porque es la única que lo sabe.
 *
 * Un sentido nuevo en vez de una tabla nueva: duplicar la tabla habría
 * duplicado el remito, el editar, el anular, la métrica y el sync — cinco
 * lugares que después hay que acordarse de cambiar juntos.
 */
export const sentidoEnvioCafeEnum = pgEnum('sentido_envio_cafe', ['salida', 'entrada']);

/**
 * EL PEDIDO DE LA CAFETERÍA — la demanda, no el envío.
 *
 * Lo arma el usuario del rol Cafetería desde SU pantalla (el ERP con una sola
 * sección visible): elige del catálogo completo con disponibilidad a la vista.
 * NO toca stock ni congela costo — es un pedido, la vieja lección: la realidad
 * entra recién con el ENVÍO, que se crea desde el pedido y lo cierra.
 *
 *   pendiente ──tomar──► armando ──convertir en envío──► enviado
 *        └──────────────anular (con motivo)──────────────► anulado
 */
export const estadoPedidoCafeEnum = pgEnum('estado_pedido_cafe', ['pendiente', 'armando', 'enviado', 'anulado']);

export const pedidosCafeteria = pgTable('pedidos_cafeteria', {
  id: serial('id').primaryKey(),
  codigo: text('codigo').notNull().default(''),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  /** Quién lo pidió (el usuario del rol Cafetería). */
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  /**
   * A QUÉ SUCURSAL SE LE PIDE (0098). Es obligatoria para los pedidos nuevos
   * —la API la exige— y NULA para los que ya existían, que iban "a la
   * distribuidora" implícitamente.
   *
   * Manda: cada sucursal ve solo los suyos, y el envío que cumple el pedido
   * sale de ESTA sucursal y de ninguna otra. El jefe los ve todos.
   */
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'restrict' }),
  estado: estadoPedidoCafeEnum('estado').notNull().default('pendiente'),
  observaciones: text('observaciones').notNull().default(''),
  motivoAnulacion: text('motivo_anulacion').notNull().default(''),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  // El badge y el aviso del admin preguntan esto en cada poll.
  ixEstado: index('ix_pedidos_cafe_estado').on(t.estado),
  // Las dos juntas porque siempre se preguntan juntas: "los pendientes DE ESTA sucursal".
  ixSucursal: index('ix_pedidos_cafe_sucursal').on(t.sucursalId, t.estado),
}));

export const pedidoCafeteriaItems = pgTable('pedido_cafeteria_items', {
  id: serial('id').primaryKey(),
  pedidoId: integer('pedido_id').notNull().references(() => pedidosCafeteria.id, { onDelete: 'cascade' }),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'restrict' }),
  cantidad: doublePrecision('cantidad').notNull().default(0),
  /* Snapshot para que el pedido histórico siga siendo legible tal como se pidió. */
  nombre: text('nombre').notNull().default(''),
  unidad: text('unidad').notNull().default(''),
});

export const enviosCafeteria = pgTable('envios_cafeteria', {
  id: serial('id').primaryKey(),
  codigo: text('codigo').notNull().default(''),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  /** De qué sucursal sale la mercadería. */
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'restrict' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  estado: estadoEnvioCafeEnum('estado').notNull().default('enviado'),
  /** 'salida' es lo que existía; 'entrada' es el camino de vuelta (0097). */
  sentido: sentidoEnvioCafeEnum('sentido').notNull().default('salida'),
  /** Suma de renglones a costo — lo que este envío le "cuesta" a la cafetería. */
  totalCosto: doublePrecision('total_costo').notNull().default(0),
  observaciones: text('observaciones').notNull().default(''),
  motivoAnulacion: text('motivo_anulacion').notNull().default(''),
  /**
   * EL PULSO PARA COFFIT. Un envío enviado se puede EDITAR (y anular), así que
   * coffit necesita saber que algo cambió después de haberlo ingresado:
   * `version` sube en cada cambio y `actualizadoEn` es el cursor de
   * sincronización (GET /cafeteria/sync?desde=… devuelve lo tocado desde ahí).
   */
  version: integer('version').notNull().default(1),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
  /**
   * El pedido que este envío vino a cumplir (null = envío espontáneo). Una
   * sola dirección a propósito: el envío conoce su origen y el pedido se
   * resuelve por consulta — dos punteros cruzados terminan en desacuerdo.
   * Viaja en el sync: coffit puede cruzar su pedido con lo que llegó.
   */
  pedidoId: integer('pedido_id'),
  /**
   * EL CONTROL DEL QUE RECIBE (0113, 27/9/2026). Todo envío nace `pendiente` y
   * lo cierra el otro lado contando contra el remito: `recibido` si llegó todo,
   * `con_diferencias` si faltó algo (y cada faltante abre una incidencia). En
   * una ENTRADA el stock de la sucursal recién se mueve acá, con lo contado.
   * Los envíos de antes del control quedaron `recibido` (su stock ya se movió).
   */
  recepcion: text('recepcion').notNull().default('pendiente'),
  recibidoEn: timestamp('recibido_en', { withTimezone: true }),
  recibidoPor: integer('recibido_por').references(() => usuarios.id, { onDelete: 'set null' }),
  recepcionObs: text('recepcion_obs').notNull().default(''),
}, (t) => ({
  ixFecha: index('ix_envios_cafe_fecha').on(t.fecha),
  // La consulta de sincronización de coffit entra por acá.
  ixActualizado: index('ix_envios_cafe_actualizado').on(t.actualizadoEn),
  /** Las diferencias al recibir cuentan en la fecha de recepción (0120). */
  ixRecibido: index('ix_envios_cafe_recibido').on(t.recibidoEn),
}));

export const envioCafeteriaItems = pgTable('envio_cafeteria_items', {
  id: serial('id').primaryKey(),
  envioId: integer('envio_id').notNull().references(() => enviosCafeteria.id, { onDelete: 'cascade' }),
  /**
   * productoId + presentacionId son LA CLAVE ESTABLE para coffit: seriales
   * inmutables. Coffit matchea a mano una vez (su almacén "Sabor y Aroma") y el
   * mapeo no se rompe aunque acá se recodifique o renombre el producto —
   * códigos y nombre viajan solo como legibles.
   */
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'restrict' }),
  /** En qué unidad habla `cantidad` (ver el enum): la trampa del 20× cerrada. */
  modo: modoEnvioCafeEnum('modo').notNull().default('unidad'),
  cantidad: doublePrecision('cantidad').notNull().default(0),
  /** Kg por unidad de cantidad (granel: 1, paquete: tamKg de la presentación, unidad: 0). */
  tamKg: doublePrecision('tam_kg').notNull().default(0),
  /**
   * Costo unitario CONGELADO al enviar ($/kg, $/paquete o $/unidad). Editar el
   * envío NO re-valúa los renglones que ya estaban: solo un renglón nuevo entra
   * al costo del día. Re-valuar sería cambiar retroactivamente cuánto costó la
   * cafetería en un período ya mirado.
   */
  costoUnitario: doublePrecision('costo_unitario').notNull().default(0),
  /**
   * El mismo costo AL NETO (0176). En la salida `costoUnitario` es el PRECIO
   * FINAL —lo que Coffit paga— y este el neto, que es el que suma Gerencia (las
   * compras de la empresa son netas). En la entrada son iguales: lo que declara
   * Coffit.
   */
  costoNeto: doublePrecision('costo_neto').notNull().default(0),
  /* Snapshot para el remito y para que la pantalla de matcheo en coffit sea legible. */
  nombre: text('nombre').notNull().default(''),
  unidad: text('unidad').notNull().default(''),
  /**
   * SALIÓ DEL STOCK EXCLUSIVO DEL CAFÉ (0101): el producto era `soloCafeteria`
   * al enviar, o sea que su costo YA se le imputó a Coffit al comprarlo. Lo
   * que NO lleva la marca salió del stock propio de la distribuidora y es
   * recién este envío el que le mueve la plata. Congelado por el mismo motivo
   * que el costo: la marca de la ficha cambia, la historia no.
   */
  exclusivo: boolean('exclusivo').notNull().default(false),
  /**
   * CUÁNTO DEL RENGLÓN YA LO HABÍA PAGADO COFFIT (0119), en la unidad del
   * renglón. Un exclusivo es el renglón entero; un artículo compartido que se
   * tildó «para Coffit» en una factura toma de lo comprado y todavía no
   * mandado. Solo `cantidad - cantidadExclusiva` mueve plata entre los dos
   * negocios. `exclusivo` queda en true si hay algo de esto.
   */
  cantidadExclusiva: doublePrecision('cantidad_exclusiva').notNull().default(0),
  codigoBarras: text('codigo_barras').notNull().default(''),
  codigoPropio: text('codigo_propio').notNull().default(''),
  /** Lo que contó el que recibió (0113). Nulo = todavía no se recibió. */
  cantidadRecibida: doublePrecision('cantidad_recibida'),
});

/* ============================================================================
 * LA CUENTA CORRIENTE ENTRE SABOR Y AROMA Y COFFIT (0120)
 * ==========================================================================*/
/**
 * Lo que NO sale de un documento: saldo inicial, pagos, compensaciones,
 * ajustes y el stock que pasa a Coffit al marcar un artículo exclusivo. El
 * resto de la cuenta (compras, envíos, entradas, gastos) se calcula de los
 * documentos — ver `cafeteria/cuenta.ts`.
 *
 * `aFavor` dice a quién le suma: 'sya' = Coffit le debe más a Sabor y Aroma
 * (o S&A le pagó a Coffit); 'coffit' = baja lo que Coffit debe (Coffit pagó,
 * o S&A le reconoce algo). El importe siempre positivo.
 */
export const coffitMovimientos = pgTable('coffit_movimientos', {
  id: serial('id').primaryKey(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  tipo: text('tipo').notNull(),
  aFavor: text('a_favor').notNull(),
  importe: doublePrecision('importe').notNull(),
  descripcion: text('descripcion').notNull().default(''),
  medio: text('medio').notNull().default(''),
  referencia: text('referencia').notNull().default(''),
  productoId: integer('producto_id').references(() => productos.id, { onDelete: 'set null' }),
  /** En `marca_exclusivo`: cuánto stock (kg o u.) pasó a Coffit. Suma a su cupo. */
  cantidad: doublePrecision('cantidad'),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  anulado: boolean('anulado').notNull().default(false),
  motivoAnulacion: text('motivo_anulacion').notNull().default(''),
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
}, (t) => ({
  ixFecha: index('ix_coffit_mov_fecha').on(t.fecha),
}));

/**
 * EL CIERRE MENSUAL: el saldo congelado hasta `hasta` (inclusive) y la foto de
 * los renglones que lo explican. Después de un cierre no se carga ni se toca
 * nada con fecha de ese período; las correcciones van como ajuste del mes en
 * curso. Solo el último cierre se puede reabrir (queda anulado, con motivo).
 */
export const coffitCierres = pgTable('coffit_cierres', {
  id: serial('id').primaryKey(),
  desde: date('desde', { mode: 'string' }),
  hasta: date('hasta', { mode: 'string' }).notNull(),
  saldoAnterior: doublePrecision('saldo_anterior').notNull().default(0),
  totales: jsonb('totales').notNull().default({}),
  saldoFinal: doublePrecision('saldo_final').notNull().default(0),
  detalle: jsonb('detalle').notNull().default([]),
  observaciones: text('observaciones').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  anulado: boolean('anulado').notNull().default(false),
  motivoAnulacion: text('motivo_anulacion').notNull().default(''),
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
});

/* ============================================================================
 * PAGOS A PROVEEDORES — la plata que sale, en un solo lugar
 * ==========================================================================*/
/**
 * El pago es DEL PROVEEDOR, no del documento. Ese giro es lo que hace posible
 * el caso real: llega el pedido de Coca-Cola a la sucursal, la cajera paga
 * $100.000 del cajón y NO carga la factura (no le corresponde). Al otro día el
 * admin carga la factura y aplica ese pago.
 *
 * Si el pago colgara del documento, ese pago no podría existir hasta que
 * alguien cargue la factura — y la plata ya salió del cajón a las 10:40.
 *
 * Tres invariantes que sostienen todo:
 *
 *   1. La plata sale UNA SOLA VEZ, al crear el pago. Aplicarlo después a una
 *      factura es una IMPUTACIÓN: mueve a qué se debe, no vuelve a mover plata.
 *   2. Un pago sin imputar todavía NO es un gasto ni un costo: es un crédito
 *      contra el proveedor. Contarlo como gasto y después contar la factura
 *      duplicaría el mes.
 *   3. `aplicado` y los `pagado` de los documentos se RECALCULAN sumando las
 *      imputaciones — nunca sumando o restando deltas. Un recálculo no puede
 *      desincronizarse; una aritmética incremental sí, y en silencio.
 */
export const estadoPagoProvEnum = pgEnum('estado_pago_prov', ['activo', 'anulado']);
/**
 * A qué mundo pertenece el pago: compras de mercadería o gastos. Lo elige la
 * cajera al registrar el egreso y NO se puede inferir del proveedor — el que
 * provee las dos cosas es ambiguo. Reparte las bandejas (Compras › Pagos en
 * sucursal vs Gastos › Pagos en sucursal) y RESTRINGE la aplicación: un pago
 * de mercadería solo se aplica a comprobantes de compra, uno de gastos solo a
 * gastos. Si la cajera se equivocó, el destino se corrige mientras el pago no
 * tenga nada aplicado.
 */
export const destinoPagoProvEnum = pgEnum('destino_pago_prov', ['mercaderia', 'gastos']);

/**
 * MIS CUENTAS (0207): las cuentas propias de las que sale una transferencia
 * (Mercado Pago, un banco…). Se cargan en Cash Flow › Configuración; con al
 * menos una activa, todo pago por transferencia dice de cuál salió. No se
 * borran: se desactivan. El nombre no se repite sin mirar mayúsculas (índice
 * sobre `lower(nombre)`, en la migración).
 */
export const cuentasPropias = pgTable('cuentas_propias', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  /** Alias, CVU o lo que sirva para reconocerla. */
  detalle: text('detalle').notNull().default(''),
  activa: boolean('activa').notNull().default(true),
  /** La cuenta de Mercado Pago conectada al ERP (0247): a esa le suman los cobros que baja la conciliación. Una sola. */
  esMercadoPago: boolean('es_mercado_pago').notNull().default(false),
  /**
   * De quién es la cuenta (0256): 'sya' (Sabor y Aroma) o 'coffit'. Una
   * transferencia de Sabor y Aroma sale de una suya; «Lo pagó Coffit», de una de
   * Coffit. Las de Coffit no cuentan en «¿Dónde está mi plata?».
   */
  negocio: text('negocio').notNull().default('sya'),
});

/**
 * SALDOS CARGADOS A MANO (0247, «¿Dónde está mi plata?»): lo que el dueño ve en
 * la app de cada cuenta. `estimado` es lo que el ERP calculaba en ese momento
 * (el saldo anterior + lo que entró − lo que se pagó desde ahí); `diferencia`
 * = saldo − estimado: plata que se movió por fuera del ERP. Null en el primero.
 */
export const cuentaSaldos = pgTable('cuenta_saldos', {
  id: serial('id').primaryKey(),
  cuentaPropiaId: integer('cuenta_propia_id').notNull().references(() => cuentasPropias.id, { onDelete: 'restrict' }),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  saldo: doublePrecision('saldo').notNull(),
  estimado: doublePrecision('estimado'),
  diferencia: doublePrecision('diferencia'),
  nota: text('nota').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  anuladoMotivo: text('anulado_motivo').notNull().default(''),
  /**
   * El saldo AL CIERRE DE UN DÍA (0252), cargado mirando el resumen para cerrar
   * un mes pasado: `fecha` es el último instante de ese día y todo lo pagado o
   * cobrado ese día ya está adentro, se haya cargado cuando sea.
   */
  alCierre: boolean('al_cierre').notNull().default(false),
});

export const proveedorPagos = pgTable('proveedor_pagos', {
  id: serial('id').primaryKey(),
  /** La hora exacta en que la plata salió del cajón. Es dato de control. */
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  /** Cuándo se asentó en el sistema (0220). NULL en los anteriores: no se sabe. */
  creadoEn: timestamp('creado_en', { withTimezone: true }).defaultNow(),
  /**
   * Opcional SOLO para el pago que nace pegado a su documento (el ticket de
   * nafta que no tiene proveedor cargado). Un pago a cuenta —el que va a
   * aplicarse después— exige proveedor: sin él no hay cuenta a la que imputar.
   */
  proveedorId: integer('proveedor_id').references(() => proveedores.id, { onDelete: 'restrict' }),
  medio: medioPagoEnum('medio').notNull().default('efectivo'),
  importe: doublePrecision('importe').notNull().default(0),
  /** En qué bandeja vive y contra qué documentos puede aplicarse. */
  destino: destinoPagoProvEnum('destino').notNull().default('mercaderia'),
  /** Suma de las imputaciones. Desnormalizado: la bandeja lo filtra siempre. */
  aplicado: doublePrecision('aplicado').notNull().default(0),
  /**
   * EL FLETE QUE EL PROVEEDOR DESCUENTA (0069). La mercadería vino con flete,
   * la cajera se lo pagó al fletero en efectivo y el proveedor lo reconoce
   * restándolo de su factura: no es un gasto nuestro, es plata de la cuenta
   * del proveedor pagada a un tercero.
   *
   * Solo tiene sentido con `destino = 'mercaderia'`: el flete que se le paga
   * a un fletero propio —el que factura a nombre nuestro y nadie descuenta—
   * es un GASTO y va por su módulo, no por acá.
   *
   * La consecuencia importante está en la aplicación: un flete nunca es el
   * saldo completo de la factura ni una cuota pactada, así que el candado del
   * modo "por facturas" lo rechazaba. Marcado, queda exento de ese candado.
   */
  esFlete: boolean('es_flete').notNull().default(false),
  /** Qué se pagó, en palabras del cajero: "pedido Coca-Cola", "plomero baño". */
  concepto: text('concepto').notNull().default(''),
  /** Nº de remito, de transferencia, quién lo recibió. */
  referencia: text('referencia').notNull().default(''),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  cajaSesionId: integer('caja_sesion_id').references(() => cajaSesiones.id, { onDelete: 'set null' }),
  /** El egreso que este pago generó en la caja, si salió de un turno. */
  cajaMovimientoId: integer('caja_movimiento_id').references(() => cajaMovimientos.id, { onDelete: 'set null' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  estado: estadoPagoProvEnum('estado').notNull().default('activo'),
  observaciones: text('observaciones').notNull().default(''),
  /**
   * EFECTIVO POR TRANSFERENCIA (0175): quién hizo el cambio. Se le dio efectivo
   * y esa persona le transfirió al proveedor: el pago es por transferencia (lo
   * que recibió el proveedor) pero la plata salió como efectivo. Null = no.
   */
  cambioPor: text('cambio_por'),
  /** De qué cuenta propia salió (0207): solo un pago por transferencia de un solo medio. */
  cuentaPropiaId: integer('cuenta_propia_id').references(() => cuentasPropias.id, { onDelete: 'restrict' }),
  /** 0215: otra cuenta, escrita a mano («la de mi hermano»), en vez de una de Mis cuentas. */
  cuentaAMano: text('cuenta_a_mano'),
  /**
   * La transferencia que un cliente le hizo DIRECTO a este proveedor (0246): el
   * renglón de la venta que la cobró. Muere con la venta; no se anula ni se
   * modifica desde Pagos, se deshace desde el detalle de la venta.
   */
  ventaPagoId: integer('venta_pago_id').references((): AnyPgColumn => ventaPagos.id, { onDelete: 'restrict' }),
}, (t) => ({
  ixProveedor: index('ix_proveedor_pagos_proveedor').on(t.proveedorId, t.estado),
  ixFecha: index('ix_proveedor_pagos_fecha').on(t.fecha),
  ixCaja: index('ix_proveedor_pagos_caja').on(t.cajaSesionId),
  uqVentaPago: uniqueIndex('uq_proveedor_pagos_venta_pago').on(t.ventaPagoId).where(sql`${t.ventaPagoId} IS NOT NULL AND ${t.estado} = 'activo'`),
}));

/**
 * A qué documento se aplica un pago. Muchos a muchos de verdad: un pago de
 * $100.000 puede cubrir dos facturas chicas, y una factura puede quedar
 * cubierta por dos pagos de dos cajeras distintas.
 *
 * El documento es un gasto O un comprobante de compra — las dos puntas del
 * mismo padrón de proveedores. Dos columnas nulables con un CHECK de "una y
 * solo una" en vez de un `tipo`+`id` genérico: así la base sigue garantizando
 * la integridad referencial en los dos casos (ver migración 0033).
 */
export const proveedorImputaciones = pgTable('proveedor_imputaciones', {
  id: serial('id').primaryKey(),
  pagoId: integer('pago_id').notNull().references(() => proveedorPagos.id, { onDelete: 'cascade' }),
  gastoId: integer('gasto_id').references(() => gastos.id, { onDelete: 'cascade' }),
  comprobanteId: integer('comprobante_id').references(() => comprobantes.id, { onDelete: 'cascade' }),
  /** Un ajuste al debe (0249): en cuenta libre se paga por fecha, como una factura. */
  ajusteId: integer('ajuste_id').references((): AnyPgColumn => proveedorAjustes.id, { onDelete: 'cascade' }),
  importe: doublePrecision('importe').notNull().default(0),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  ixPago: index('ix_prov_imput_pago').on(t.pagoId),
  ixAjuste: index('ix_prov_imput_ajuste').on(t.ajusteId),
  ixGasto: index('ix_prov_imput_gasto').on(t.gastoId),
  ixComprobante: index('ix_prov_imput_comprobante').on(t.comprobanteId),
}));

/**
 * Gasto FIJO: la plantilla de lo que se repite todos los meses (alquiler,
 * internet, seguro). No es un gasto todavía — es el recordatorio de que va a
 * llegar. El módulo genera el gasto real del período con un clic, y la
 * generación es idempotente: se comprueba contra los gastos ya emitidos por
 * esta plantilla, no contra un flag que se puede desincronizar.
 */
export const gastosRecurrentes = pgTable('gastos_recurrentes', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  categoriaId: integer('categoria_id').notNull().references(() => gastoCategorias.id, { onDelete: 'restrict' }),
  proveedorId: integer('proveedor_id').references(() => proveedores.id, { onDelete: 'set null' }),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  /** Referencia, no verdad: el importe real lo trae la factura del mes. */
  importeEstimado: doublePrecision('importe_estimado').notNull().default(0),
  frecuencia: frecuenciaGastoEnum('frecuencia').notNull().default('mensual'),
  /** Día del mes en que vence (1–31, se recorta al último día si no existe). */
  diaVencimiento: integer('dia_vencimiento').notNull().default(10),
  activo: boolean('activo').notNull().default(true),
  observaciones: text('observaciones').notNull().default(''),
  /** 0216: desde qué mes corre (día 1) y hasta cuál (null = sigue). En esos meses el estado de resultados pone el estimado si no hay gasto cargado. */
  desde: date('desde', { mode: 'string' }).notNull(),
  hasta: date('hasta', { mode: 'string' }),
  /** 0216: repartido entre locales por % ([{ sucursalId, pct }], suma 100). Manda sobre el local. */
  reparto: jsonb('reparto').$type<RepartoLocal[] | null>(),
}, (t) => ({
  ixActivo: index('ix_gastos_recurrentes_activo').on(t.activo),
}));

/**
 * Foto del comprobante. Vive en su propia tabla para que el listado de gastos
 * —que se pide entero y seguido— no arrastre nunca los bytes: se piden aparte,
 * solo cuando alguien abre el detalle.
 */
export const gastoAdjuntos = pgTable('gasto_adjuntos', {
  id: serial('id').primaryKey(),
  gastoId: integer('gasto_id').notNull().references(() => gastos.id, { onDelete: 'cascade' }),
  nombre: text('nombre').notNull().default(''),
  mime: text('mime').notNull().default('image/webp'),
  /** Base64 SIN el prefijo data-URL, igual que `web_imagenes`. */
  data: text('data').notNull(),
  subidoEn: timestamp('subido_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixGasto: index('ix_gasto_adjuntos_gasto').on(t.gastoId),
}));

/* ============================================================================
 * VENCIMIENTOS — la lista de control de fechas, SIN lote
 * ============================================================================
 * El registro NO es stock: es un vigía. "De este producto hay 6 unidades que
 * vencen el 15/9 en Express 2" — el sistema avisa a tiempo (7/15/30 días) para
 * promocionar o reubicar antes de tirar. La realidad del stock entra recién
 * cuando algo VENCIÓ y se procesa: ahí se genera la baja real (movimiento tipo
 * 'vencido') por las unidades que no se salvaron. Es la versión sin lote de los
 * vencimientos que se quitaron del modelo original (aquéllos eran por lote).
 *
 * El costo viaja CONGELADO al registrar (lección de cafetería): la pérdida de
 * marzo no puede cambiar en julio porque subió el catálogo.
 */

/** El control como acto: quién caminó qué sucursal y cuánto anotó. */
export const vencimientoSesiones = pgTable('vencimiento_sesiones', {
  id: serial('id').primaryKey(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'restrict' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  totalItems: integer('total_items').notNull().default(0),
  totalUnidades: doublePrecision('total_unidades').notNull().default(0),
}, (t) => ({
  ixFecha: index('ix_venc_sesiones_fecha').on(t.fecha),
}));

export const vencimientos = pgTable('vencimientos', {
  id: serial('id').primaryKey(),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'restrict' }),
  sesionId: integer('sesion_id').references(() => vencimientoSesiones.id, { onDelete: 'set null' }),
  /**
   * DATE pelado, sin zona horaria: es la fecha impresa en el paquete, no un
   * instante. Los "días para vencer" se calculan SIEMPRE contra el día de
   * Argentina (now() AT TIME ZONE), nunca contra CURRENT_DATE del server en
   * UTC — a la noche ya es "mañana" en UTC y adelantaría los vencidos.
   */
  fechaVencimiento: date('fecha_vencimiento').notNull(),
  cantidad: doublePrecision('cantidad').notNull().default(0),
  /** Congelado al registrar, con el costo real del formato activo de ese día. */
  costoUnitario: doublePrecision('costo_unitario').notNull().default(0),
  /* Snapshot para listar y exportar sin joins (patrón pedidos de cafetería). */
  nombre: text('nombre').notNull().default(''),
  unidad: text('unidad').notNull().default(''),
  codigoBarras: text('codigo_barras').notNull().default(''),
  observaciones: text('observaciones').notNull().default(''),
  /* El cierre del ciclo: venció → se procesa. Cuántas se salvaron vendiéndose
   * y cuántas se perdieron; la pérdida REAL es costo × (cantidad − vendidas). */
  unidadesVendidas: doublePrecision('unidades_vendidas').notNull().default(0),
  procesado: boolean('procesado').notNull().default(false),
  procesadoEn: timestamp('procesado_en', { withTimezone: true }),
  /** La baja real generada al procesar (movimiento 'vencido'), si se generó. */
  mermaMovimientoId: integer('merma_movimiento_id'),
  /** La oferta REAL armada desde este registro (Ventas › Ofertas, aplica en caja). */
  ofertaId: integer('oferta_id').references(() => ofertas.id, { onDelete: 'set null' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixFechaVenc: index('ix_vencimientos_fecha').on(t.fechaVencimiento),
  ixSucursal: index('ix_vencimientos_sucursal').on(t.sucursalId),
  ixProducto: index('ix_vencimientos_producto').on(t.productoId),
  ixProcesado: index('ix_vencimientos_procesado').on(t.procesado),
}));

/**
 * LOS CUPONES DE LA TIENDA MINORISTA (0190): un código que el cliente escribe
 * en el checkout. La cuenta y la validación viven en `cupones/reglas.ts`.
 *   · tipo: `porcentaje` (valor = %, con `tope` en $ opcional), `monto` (valor
 *     = $ finales) o `envio_gratis`.
 *   · cuándo: `desde`/`hasta`, `dias` (máscara lunes→domingo, '' = todos) y
 *     `horaDesde`/`horaHasta` ('HH:MM', '' = todo el día; puede cruzar medianoche).
 *   · cómo: `mediosPago` (CSV, '' = cualquiera), `entrega` ('' / retiro / envio),
 *     `montoMinimo` (lo que lleva en productos, $ finales), `marcas` y
 *     `categorias` (CSV, '' = todo).
 *   · cuántas veces: `usosMax` (0 = sin tope), `usosPorCliente` (0 = sin tope)
 *     y `soloPrimeraCompra`.
 * No se suma a una oferta: corre en los productos SIN oferta, como el del barrio.
 */
export const cupones = pgTable('cupones', {
  id: serial('id').primaryKey(),
  codigo: text('codigo').notNull(),
  descripcion: text('descripcion').notNull().default(''),
  activo: boolean('activo').notNull().default(true),
  tipo: text('tipo').notNull().$type<'porcentaje' | 'monto' | 'envio_gratis'>(),
  valor: doublePrecision('valor').notNull().default(0),
  tope: doublePrecision('tope').notNull().default(0),
  montoMinimo: doublePrecision('monto_minimo').notNull().default(0),
  desde: timestamp('desde', { withTimezone: true }),
  hasta: timestamp('hasta', { withTimezone: true }),
  dias: text('dias').notNull().default(''),
  horaDesde: text('hora_desde').notNull().default(''),
  horaHasta: text('hora_hasta').notNull().default(''),
  mediosPago: text('medios_pago').notNull().default(''),
  entrega: text('entrega').notNull().default(''),
  marcas: text('marcas').notNull().default(''),
  categorias: text('categorias').notNull().default(''),
  usosMax: integer('usos_max').notNull().default(0),
  usosPorCliente: integer('usos_por_cliente').notNull().default(1),
  soloPrimeraCompra: boolean('solo_primera_compra').notNull().default(false),
  /** Sin código (0199): el checkout lo aplica solo si se cumplen sus condiciones (el medio de pago, casi siempre). */
  automatico: boolean('automatico').notNull().default(false),
  /** También en los productos con oferta (0199): las comunes (NutriOfertas) y las por vencer (NutriRescate). Por defecto no. */
  enOfertas: boolean('en_ofertas').notNull().default(false),
  enRescate: boolean('en_rescate').notNull().default(false),
  creadoPor: integer('creado_por').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  uqCodigo: uniqueIndex('uq_cupones_codigo').on(t.codigo),
}));

/**
 * LA FOTO DEL STOCK AL EMPEZAR UNA OFERTA (0189): el disponible de cada
 * artículo que alcanza, en cada sucursal donde corre. La toma `OfertasService`
 * al crearla (o al arrancar, si era programada) y Métricas la compara con lo
 * vendido con la oferta. `presentacionId` 0 = el producto suelto.
 */
export const ofertaStockInicial = pgTable('oferta_stock_inicial', {
  ofertaId: integer('oferta_id').notNull().references(() => ofertas.id, { onDelete: 'cascade' }),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'cascade' }),
  presentacionId: integer('presentacion_id').notNull().default(0),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'cascade' }),
  cantidad: doublePrecision('cantidad').notNull().default(0),
  tomadoEn: timestamp('tomado_en', { withTimezone: true }).notNull().defaultNow(),
  /** Tomada apenas arrancó la oferta; si no, la oferta ya venía corriendo. */
  alEmpezar: boolean('al_empezar').notNull().default(false),
}, (t) => ({
  pk: primaryKey({ columns: [t.ofertaId, t.productoId, t.presentacionId, t.sucursalId] }),
}));

/**
 * LAS REGLAS DE OFERTA POR RANGO (0188): una fila por rango (`vigente` = +30,
 * `d30`, `d15`, `d7`). La cuenta y la validación viven en
 * `vencimientos/reglas.ts`; la base solo asegura lo que no puede faltar.
 */
export const vencimientoReglas = pgTable('vencimiento_reglas', {
  rango: text('rango').primaryKey(),
  mecanica: text('mecanica').notNull(),
  valor: doublePrecision('valor').notNull().default(0),
  lleva: integer('lleva').notNull().default(0),
  paga: integer('paga').notNull().default(0),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
});

/* ---------------- Configuración (clave → JSON) ---------------- */
/**
 * Preferencias por área (`clave` = 'ventas', luego 'compras', …). Un JSON por
 * área evita una migración por cada opción nueva; el backend valida contra un
 * catálogo de defaults y descarta claves desconocidas.
 */
export const configuracion = pgTable('configuracion', {
  id: serial('id').primaryKey(),
  clave: text('clave').notNull(),
  valor: jsonb('valor').notNull().default({}),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  uqClave: uniqueIndex('uq_configuracion_clave').on(t.clave),
}));

/* ---------------- ARCA · el ticket de acceso (0074) ---------------- */
/**
 * EL TICKET DE ACCESO DEL WSAA, CACHEADO. No es una optimización: **ARCA
 * rechaza pedir uno nuevo mientras haya otro vigente** ("Ya posee un TA
 * válido"). Dura ~12 horas, así que sin esta tabla el primer reinicio de la
 * API deja la facturación trabada hasta que el anterior venza.
 *
 * `service` incluye el ENTORNO (`wsfe` vs `wsfe@prod`) y esa es la trampa §9.7
 * de la guía: un ticket de homologación no sirve en producción, pero con la
 * misma clave de cache el sistema le manda al ARCA real el permiso de pruebas
 * — lo rechaza, y como el viejo sigue vigente tampoco entrega uno nuevo. Doce
 * horas de facturas trabadas el primer día en producción.
 *
 * NO guarda secretos propios: `token` y `sign` son credenciales EFÍMERAS que
 * ARCA emite. La clave privada nunca toca la base.
 */
/** El comprador congelado en una venta facturada a un CUIT (0125). */
export interface ReceptorVenta {
  nombre: string;
  tipoDoc: 'cuit';
  numeroDoc: string;
  condicionIva: 'responsable_inscripto' | 'monotributo' | 'exento' | 'consumidor_final' | 'no_categorizado';
  direccion: string;
  localidad: string;
  /** true = ARCA no respondió y los datos los cargó quien cobró. */
  manual: boolean;
}

/*
 * LAS CONSULTAS AL PADRÓN DE ARCA (0125), guardadas unos días: el mismo CUIT
 * no se le vuelve a preguntar a ARCA en cada venta (responde al instante y no
 * depende de que ARCA esté arriba). `datos` es lo que devolvió, ya traducido.
 */
export const padronCuit = pgTable('padron_cuit', {
  cuit: text('cuit').primaryKey(),
  datos: jsonb('datos').notNull(),
  consultadoEn: timestamp('consultado_en', { withTimezone: true }).notNull().defaultNow(),
});

/* ============================================================================
 * COBRO CON QR DE MERCADO PAGO (0126). Ver `mercadopago/`.
 * ========================================================================== */
export const mpSucursales = pgTable('mp_sucursales', {
  sucursalId: integer('sucursal_id').primaryKey().references(() => sucursales.id, { onDelete: 'cascade' }),
  mpStoreId: text('mp_store_id').notNull(),
  externalId: text('external_id').notNull(),
  creadaEn: timestamp('creada_en', { withTimezone: true }).notNull().defaultNow(),
});

export const mpCajas = pgTable('mp_cajas', {
  id: serial('id').primaryKey(),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'cascade' }),
  terminalId: integer('terminal_id').references(() => terminales.id, { onDelete: 'set null' }),
  nombre: text('nombre').notNull(),
  mpPosId: text('mp_pos_id').notNull().default(''),
  externalPosId: text('external_pos_id').notNull(),
  qrImagen: text('qr_imagen').notNull().default(''),
  qrPdf: text('qr_pdf').notNull().default(''),
  activa: boolean('activa').notNull().default(true),
  creadaEn: timestamp('creada_en', { withTimezone: true }).notNull().defaultNow(),
});

export const mpCobros = pgTable('mp_cobros', {
  id: serial('id').primaryKey(),
  ventaId: integer('venta_id').notNull().references(() => ventas.id, { onDelete: 'cascade' }),
  cajaId: integer('caja_id').notNull().references(() => mpCajas.id),
  sucursalId: integer('sucursal_id').notNull(),
  orderId: text('order_id'),
  estado: text('estado').notNull().default('esperando'),
  monto: doublePrecision('monto').notNull(),
  confirmar: jsonb('confirmar').notNull(),
  paymentId: text('payment_id').notNull().default(''),
  detalle: text('detalle').notNull().default(''),
  /**
   * Con qué pagó el cliente (0131): { tipo, metodo, cuotas, comision,
   * interesCliente, neto, total, consultado, intentos }. Lo trae Mercado Pago
   * al cerrar el cobro; NULL = todavía no se consultó.
   */
  pagoInfo: jsonb('pago_info'),
  usuarioId: integer('usuario_id'),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
});

/* ============================================================================
 * VENTAS › CONCILIACIÓN MP (0232). Ver `mercadopago/conciliacion.ts`.
 * ========================================================================== */
/** Un atado: `auto` y `manual` unen cobros del ERP con pagos de Mercado Pago; `sin_venta` y `sin_mp` explican lo que queda de un solo lado. */
export const mpConciliaciones = pgTable('mp_conciliaciones', {
  id: serial('id').primaryKey(),
  tipo: text('tipo').notNull().$type<'auto' | 'manual' | 'sin_venta' | 'sin_mp'>(),
  motivo: text('motivo').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
});

/** Un pago que entró a la cuenta de Mercado Pago (se baja solo). `aMano`: alguien deshizo su atado; el automático no lo vuelve a tocar. */
export const mpMovimientos = pgTable('mp_movimientos', {
  id: text('id').primaryKey(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull(),
  estado: text('estado').notNull(),
  familia: text('familia').notNull().$type<'qr' | 'tarjeta' | 'transferencia'>(),
  tipo: text('tipo').notNull().default(''),
  metodo: text('metodo').notNull().default(''),
  operacion: text('operacion').notNull().default(''),
  cuotas: integer('cuotas').notNull().default(1),
  bruto: doublePrecision('bruto').notNull().default(0),
  comision: doublePrecision('comision').notNull().default(0),
  neto: doublePrecision('neto').notNull().default(0),
  devuelto: doublePrecision('devuelto').notNull().default(0),
  liberacion: timestamp('liberacion', { withTimezone: true }),
  posId: text('pos_id').notNull().default(''),
  storeId: text('store_id').notNull().default(''),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  pagador: text('pagador').notNull().default(''),
  referencia: text('referencia').notNull().default(''),
  actualizadoMp: timestamp('actualizado_mp', { withTimezone: true }).notNull(),
  traidoEn: timestamp('traido_en', { withTimezone: true }).notNull().defaultNow(),
  conciliacionId: integer('conciliacion_id').references(() => mpConciliaciones.id, { onDelete: 'set null' }),
  aMano: boolean('a_mano').notNull().default(false),
});

/** Los renglones de pago del ERP de cada atado: de una venta o de un recibo (uno de los dos). */
export const mpConciliacionErp = pgTable('mp_conciliacion_erp', {
  id: serial('id').primaryKey(),
  conciliacionId: integer('conciliacion_id').notNull().references(() => mpConciliaciones.id, { onDelete: 'cascade' }),
  ventaPagoId: integer('venta_pago_id').unique().references(() => ventaPagos.id, { onDelete: 'cascade' }),
  cobranzaPagoId: integer('cobranza_pago_id').unique().references(() => cobranzaPagos.id, { onDelete: 'cascade' }),
  /** El medio que tenía el renglón antes de corregirlo con lo que dijo Mercado Pago (0233); NULL = no se tocó. Deshacer lo devuelve. */
  medioAnterior: medioPagoEnum('medio_anterior'),
});

export const arcaTokens = pgTable('arca_tokens', {
  service: text('service').primaryKey(),
  token: text('token').notNull(),
  sign: text('sign').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/* ============================================================================
 * MÓDULO PROVEEDORES (0068) — lo que la app externa de cuentas por pagar
 * tenía y este sistema no: la relación con el proveedor ALREDEDOR de la
 * factura. La deuda misma NO vive acá — nace en `comprobantes` y se cancela
 * en `proveedor_pagos`, como siempre. Este bloque agrega el vencimiento como
 * entidad (compromisos), la cartera de echeqs, los ajustes manuales del
 * estado de cuenta, el kanban de pedidos y las cuentas bancarias.
 * ============================================================================ */

/** Cuentas bancarias del proveedor (CBU o alias + descripción). Dato de
 *  referencia puro: borrado físico, sin historia. */
export const proveedorCuentas = pgTable('proveedor_cuentas', {
  id: serial('id').primaryKey(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'cascade' }),
  cbuAlias: text('cbu_alias').notNull().default(''),
  /** A nombre de quién está (0095): "3 Arroyos" cobra en la cuenta de una
   *  persona, y es lo que el cliente necesita ver antes de transferir. */
  titular: text('titular').notNull().default(''),
  descripcion: text('descripcion').notNull().default(''),
}, (t) => ({
  ixProv: index('ix_proveedor_cuentas_prov').on(t.proveedorId),
}));

export const estadoPedidoProvEnum = pgEnum('estado_pedido_prov', ['solicitado', 'pedido', 'recibido', 'retomar']);

/**
 * El kanban de pedidos al proveedor: pizarra interna admin ↔ encargado de
 * compras. NO toca stock ni deuda (eso pasa al confirmar la factura). Los
 * ítems van en `notas` a propósito: son notas informales, no renglones.
 * `pedidoEnviado` y `revisadoAt` solo significan algo en 'solicitado' y se
 * resetean en cada cambio de estado (regla de la app original).
 */
export const pedidosProveedor = pgTable('pedidos_proveedor', {
  id: serial('id').primaryKey(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'cascade' }),
  estado: estadoPedidoProvEnum('estado').notNull().default('solicitado'),
  notas: text('notas').notNull().default(''),
  fechaAlta: timestamp('fecha_alta', { withTimezone: true }).notNull().defaultNow(),
  fechaPedido: timestamp('fecha_pedido', { withTimezone: true }),
  fechaRecepcion: timestamp('fecha_recepcion', { withTimezone: true }),
  pedidoEnviado: boolean('pedido_enviado').notNull().default(false),
  /** Cuándo se marcó «pedido enviado» (0267): la tarjeta verde dice «enviado hace N días». */
  pedidoEnviadoEn: timestamp('pedido_enviado_en', { withTimezone: true }),
  /** Fecha y no booleano: la tarjeta dice "lo viste hace N días". */
  revisadoAt: timestamp('revisado_at', { withTimezone: true }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  /** «Ya está» del aviso de factura sin cargar (0222): deja de avisar por esta tarjeta. */
  facturaResueltaEn: timestamp('factura_resuelta_en', { withTimezone: true }),
  facturaResueltaPor: integer('factura_resuelta_por').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  ixEstado: index('ix_pedidos_proveedor_estado').on(t.estado, t.proveedorId),
  ixRecepcion: index('ix_pedidos_proveedor_recepcion').on(t.fechaRecepcion),
  /** Una sola tarjeta abierta por proveedor (0223): la orden de pedido usa la que ya está. */
  uqAbierta: uniqueIndex('uq_pedidos_proveedor_abierta').on(t.proveedorId).where(sql`${t.estado} <> 'recibido'`),
}));

/**
 * EL ÚLTIMO PEDIDO DE LA ORDEN DE PEDIDO (0165, 13/10/2026): el mensaje tal
 * cual se copió o se mandó por WhatsApp, UNO por proveedor (cada pedido pisa
 * al anterior). Solo para mirarlo la próxima vez: no toca stock, deuda ni la
 * pizarra de Pedidos.
 */
export const ultimoPedidoProveedor = pgTable('ultimo_pedido_proveedor', {
  proveedorId: integer('proveedor_id').primaryKey().references(() => proveedores.id, { onDelete: 'cascade' }),
  texto: text('texto').notNull(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
});

/** Un renglón de lo pedido: la cantidad en lo que se pidió (`unidad`: bolsas, bultos, u., kg). */
export type RenglonEnviado = { productoId: number; cantidad: number; unidad: string };

/**
 * LO QUE SE LE PIDIÓ AL PROVEEDOR (0235, 19/11/2026): cada orden de pedido
 * anotada en Proveedores › Pedidos deja sus renglones. La próxima orden de ese
 * proveedor muestra, producto por producto, cuánto se pidió la vez anterior.
 */
export const pedidosProveedorEnviados = pgTable('pedidos_proveedor_enviados', {
  id: serial('id').primaryKey(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'cascade' }),
  pedidoId: integer('pedido_id').references(() => pedidosProveedor.id, { onDelete: 'set null' }),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  renglones: jsonb('renglones').$type<RenglonEnviado[]>().notNull(),
}, (t) => ({
  ixProv: index('ix_pedidos_proveedor_enviados_prov').on(t.proveedorId, t.id),
}));

export const origenCompromisoEnum = pgEnum('origen_compromiso', ['factura', 'manual']);

/**
 * COMPROMISOS — el vencimiento como entidad (las "Ctas Ctes" de la app).
 * Nace de la factura confirmada de un proveedor diferido (editable, en cuotas
 * si la factura viene partida) o a mano. `pagado` NO se tipea: lo administra
 * el puente de pagos — el pago que salda la factura lo cierra en la misma
 * transacción, y anular/desaplicar ese pago lo reabre. `echeqId` decide la
 * vitrina (los echeq viven en su sección): en la app era un LIKE sobre el
 * nombre de la forma; acá es un dato. Un echeq tiene un compromiso por cada
 * factura que cubre (0205).
 */
export const proveedorCompromisos = pgTable('proveedor_compromisos', {
  id: serial('id').primaryKey(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'restrict' }),
  /* SET NULL como red ante un DELETE manual; el camino real es que anular la
   * factura borre sus compromisos pendientes en el servicio. */
  comprobanteId: integer('comprobante_id').references(() => comprobantes.id, { onDelete: 'set null' }),
  importe: doublePrecision('importe').notNull().default(0),
  fechaEmision: timestamp('fecha_emision', { withTimezone: true }).notNull().defaultNow(),
  fechaVenc: timestamp('fecha_venc', { withTimezone: true }).notNull(),
  origen: origenCompromisoEnum('origen').notNull().default('manual'),
  /** El echeq que paga esta parte de la factura (0205). Null = deuda común (Cuentas corrientes). */
  echeqId: integer('echeq_id').references((): AnyPgColumn => proveedorEcheqs.id, { onDelete: 'set null' }),
  /** "Cuota 2 de 3" cuando la factura vino partida. NULL = único. */
  cuota: integer('cuota'),
  cuotas: integer('cuotas'),
  pagado: boolean('pagado').notNull().default(false),
  /** Qué pago lo cerró — la llave para REABRIRLO si ese pago muere. */
  pagoId: integer('pago_id').references(() => proveedorPagos.id, { onDelete: 'set null' }),
  obs: text('obs').notNull().default(''),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixPendientes: index('ix_compromisos_pendientes').on(t.pagado, t.fechaVenc),
  ixComprobante: index('ix_compromisos_comprobante').on(t.comprobanteId),
  ixProveedor: index('ix_compromisos_proveedor').on(t.proveedorId, t.pagado),
  ixEcheq: index('ix_compromisos_echeq').on(t.echeqId),
}));

/** 'pendiente' (0204): el automático de la factura, que el dueño todavía no confirmó haber hecho. */
export const estadoEcheqEnum = pgEnum('estado_echeq', ['pendiente', 'emitido', 'entregado', 'cobrado', 'anulado']);

/**
 * Cartera de ECHEQS propios. Nace junto al compromiso cuando el proveedor
 * cobra así —'pendiente' hasta que se confirma con sus datos reales (0204)—
 * o a mano, ya emitido, y se imputa a una o varias facturas (sus compromisos,
 * 0205). 'cobrado' no es etiqueta: ejecuta el pago real imputado a sus facturas. 'vencido' no es estado — se
 * deriva de fechaVenc (un estado tipeable de algo derivable termina mintiendo).
 */
export const proveedorEcheqs = pgTable('proveedor_echeqs', {
  id: serial('id').primaryKey(),
  numero: text('numero').notNull().default(''),
  banco: text('banco').notNull().default(''),
  importe: doublePrecision('importe').notNull().default(0),
  fechaEmision: timestamp('fecha_emision', { withTimezone: true }).notNull().defaultNow(),
  fechaVenc: timestamp('fecha_venc', { withTimezone: true }).notNull(),
  /** A un proveedor o, si es null, a quien diga `destinatario` (0201): uno de los dos, siempre. */
  proveedorId: integer('proveedor_id').references(() => proveedores.id, { onDelete: 'restrict' }),
  destinatario: text('destinatario').notNull().default(''),
  pagoId: integer('pago_id').references(() => proveedorPagos.id, { onDelete: 'set null' }),
  /** Nació de un pago con medio echeq (0268), no de «Cobrar» un echeq de la cartera: al anular el pago se anula. */
  delPago: boolean('del_pago').notNull().default(false),
  estado: estadoEcheqEnum('estado').notNull().default('emitido'),
  obs: text('obs').notNull().default(''),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixEstado: index('ix_echeqs_estado').on(t.estado, t.fechaVenc),
}));

/**
 * CAMBIOS DE MERCADERÍA CON EL PROVEEDOR (0202): lo que se le manda (vencidos,
 * fallados) y lo que repone, a costo congelado. Ver `reposiciones.module.ts`.
 */
export const proveedorReposiciones = pgTable('proveedor_reposiciones', {
  id: serial('id').primaryKey(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'restrict' }),
  /** pendiente → completo (lo repuesto alcanzó lo mandado) · anulado (cargado por error, sin nada repuesto). */
  estado: text('estado').$type<'pendiente' | 'completo' | 'anulado'>().notNull().default('pendiente'),
  nota: text('nota').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  completadoEn: timestamp('completado_en', { withTimezone: true }),
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  ixEstado: index('ix_reposiciones_estado').on(t.estado, t.proveedorId),
}));
export const proveedorReposicionItems = pgTable('proveedor_reposicion_items', {
  id: serial('id').primaryKey(),
  reposicionId: integer('reposicion_id').notNull().references(() => proveedorReposiciones.id, { onDelete: 'cascade' }),
  /** envio = lo que se le mandó; recepcion = lo que repuso (cada entrega, con su fecha). */
  sentido: text('sentido').$type<'envio' | 'recepcion'>().notNull(),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'set null' }),
  cantidad: doublePrecision('cantidad').notNull(),
  /** Costo neto de una unidad (o kg) al cargarlo: congelado, como en una venta. */
  costoUnitario: doublePrecision('costo_unitario').notNull().default(0),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  ixReposicion: index('ix_reposicion_items_reposicion').on(t.reposicionId),
}));

/**
 * DIFERENCIAS DE ENTREGA (0248): lo que llegó distinto de lo que dice el papel,
 * pendiente con el proveedor hasta que se resuelve. Ver `diferencias.module.ts`.
 */
export const entregaDiferencias = pgTable('entrega_diferencias', {
  id: serial('id').primaryKey(),
  comprobanteId: integer('comprobante_id').notNull().references(() => comprobantes.id, { onDelete: 'restrict' }),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'restrict' }),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'restrict' }),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'restrict' }),
  presentacionId: integer('presentacion_id').references(() => presentaciones.id, { onDelete: 'set null' }),
  /** `faltante`: el papel cobra algo que no llegó · `sobrante`: llegó algo que el papel no cobra. */
  tipo: text('tipo').$type<'faltante' | 'sobrante'>().notNull(),
  cantidad: doublePrecision('cantidad').notNull(),
  /** Neto por unidad, congelado: el del papel (con su bonificación) o, si no lo cobra, el costo de ese día. */
  costoUnitario: doublePrecision('costo_unitario').notNull().default(0),
  estado: text('estado').$type<'pendiente' | 'resuelta' | 'anulada'>().notNull().default('pendiente'),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixEstado: index('ix_entrega_diferencias_estado').on(t.estado, t.proveedorId),
  ixComprobante: index('ix_entrega_diferencias_comprobante').on(t.comprobanteId),
}));

/** Cómo se fue resolviendo cada diferencia (en partes, si hace falta). Una anulada deja de contar. */
export const entregaDiferenciaResoluciones = pgTable('entrega_diferencia_resoluciones', {
  id: serial('id').primaryKey(),
  diferenciaId: integer('diferencia_id').notNull().references(() => entregaDiferencias.id, { onDelete: 'cascade' }),
  como: text('como').$type<'llego' | 'nota_credito' | 'perdido' | 'facturado' | 'devuelto' | 'sin_cargo'>().notNull(),
  cantidad: doublePrecision('cantidad').notNull(),
  /** La nota de crédito o la factura que la resolvió: si se anula, la resolución se cae con ella. */
  comprobanteId: integer('comprobante_id').references(() => comprobantes.id, { onDelete: 'restrict' }),
  nota: text('nota').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
  anuladoPor: integer('anulado_por').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  ixDiferencia: index('ix_entrega_resoluciones_diferencia').on(t.diferenciaId),
}));

/** Ajustes manuales del estado de cuenta. Importe CON SIGNO (+debe / −haber)
 *  y motivo obligatorio: un ajuste sin explicación es inauditable. */
export const proveedorAjustes = pgTable('proveedor_ajustes', {
  id: serial('id').primaryKey(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'cascade' }),
  importe: doublePrecision('importe').notNull(),
  motivo: text('motivo').notNull(),
  /** El redondeo automático de una factura (0270, ver `pagos/redondeo.ts`): uno por factura. NULL = ajuste a mano. */
  comprobanteId: integer('comprobante_id').references(() => comprobantes.id, { onDelete: 'cascade' }),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixProv: index('ix_proveedor_ajustes_prov').on(t.proveedorId),
  uxRedondeo: uniqueIndex('ux_proveedor_ajustes_redondeo').on(t.comprobanteId).where(sql`${t.comprobanteId} is not null`),
}));

/* ============================================================================
 * CUENTAS DISPONIBLES (0095) — la transferencia tercerizada.
 * ============================================================================
 * Se le debe a un proveedor y, en vez de pagarle de la cuenta propia, se le da
 * a los clientes SU alias: el cliente transfiere directo al proveedor. Cada
 * transferencia es dos cosas a la vez —un cobro de la venta y un pago al
 * proveedor— y las dos nacen en la misma transacción.
 *
 * La CUENTA es el balde: "a esta cuenta bancaria de este proveedor hay que
 * hacerle llegar $X". El PAGO es cada transferencia que cae en el balde.
 *
 *   · `pagado`, `falta` y `cant` NO se guardan: son la suma de los pagos vivos.
 *     Un número que no existe como dato no puede desincronizarse.
 *   · El titular y el alias se CONGELAN al crear la cuenta: es a dónde
 *     transfirieron los clientes, y eso no cambia si el proveedor cambia de
 *     banco mañana. `cuentaId` queda como referencia (SET NULL si se borra).
 *   · Un pago no se carga a mano: nace del cobro (venta o recibo). Por eso
 *     apunta a `venta_pagos` o a `cobranza_pagos` —una y solo una— y a la fila
 *     de `proveedor_pagos` que es su espejo en la cuenta del proveedor.
 *   · Se anula SOLO con su venta/recibo; desde Proveedores está bloqueado.
 */
export const cuentasDisponibles = pgTable('cuentas_disponibles', {
  id: serial('id').primaryKey(),
  proveedorId: integer('proveedor_id').notNull().references(() => proveedores.id, { onDelete: 'restrict' }),
  cuentaId: integer('cuenta_id').references(() => proveedorCuentas.id, { onDelete: 'set null' }),
  titular: text('titular').notNull().default(''),
  cbuAlias: text('cbu_alias').notNull().default(''),
  /** Cuánto hay que hacerle llegar. Editable, nunca por debajo de lo pagado. */
  importe: doublePrecision('importe').notNull().default(0),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  /**
   * SOLO PARA VENTAS DESDE ESTE TOTAL (0168, 15/10/2026, pedido del dueño): la
   * caja no la ofrece en tickets (o recibos) más chicos. 0 = sin piso.
   */
  ventaMinima: doublePrecision('venta_minima').notNull().default(0),
  /** La estrella: se ofrece primero al cobrar. */
  prioritaria: boolean('prioritaria').notNull().default(false),
  /**
   * PUEDE PASARSE DEL MONTO (0177, 17/10/2026, pedido del dueño): acepta un
   * pago aunque supere lo que falta; ese pago la cierra y lo de más queda a
   * favor en la cuenta corriente del proveedor.
   */
  puedePasarse: boolean('puede_pasarse').notNull().default(false),
  /** Ya se le mandó el resumen de transferencias al proveedor. */
  enviado: boolean('enviado').notNull().default(false),
  /** Cerrada aunque no esté completa: deja de ofrecerse al cobrar. */
  corte: boolean('corte').notNull().default(false),
  corteEn: timestamp('corte_en', { withTimezone: true }),
  /**
   * CUÁNDO QUEDÓ CUBIERTA (0238, 20/11/2026): la pone el servidor con el pago
   * que la cierra y vuelve a NULL si se reabre. Es lo que dispara el banner de
   * «cuenta completa» para administración. Las cubiertas de antes, NULL.
   */
  completaEn: timestamp('completa_en', { withTimezone: true }),
  observaciones: text('observaciones').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixProveedor: index('ix_cuentas_disp_proveedor').on(t.proveedorId, t.corte),
  ixFecha: index('ix_cuentas_disp_fecha').on(t.fecha),
}));

/** Quién ya vio el aviso de «cuenta completa» (0238): cada admin el suyo. */
export const cuentaDisponibleAvisos = pgTable('cuenta_disponible_avisos', {
  cuentaId: integer('cuenta_id').notNull().references(() => cuentasDisponibles.id, { onDelete: 'cascade' }),
  usuarioId: integer('usuario_id').notNull().references(() => usuarios.id, { onDelete: 'cascade' }),
  vistoEn: timestamp('visto_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.cuentaId, t.usuarioId] }),
}));

export const cuentaDisponiblePagos = pgTable('cuenta_disponible_pagos', {
  id: serial('id').primaryKey(),
  cuentaId: integer('cuenta_id').notNull().references(() => cuentasDisponibles.id, { onDelete: 'restrict' }),
  importe: doublePrecision('importe').notNull().default(0),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  /* De dónde nació: el renglón de pago de una venta o de un recibo, o un pago
   * PROPIO (0151: Sabor y Aroma transfiere desde su cuenta). Uno y solo uno de
   * los tres (CHECK en la migración), como `proveedor_imputaciones`. */
  ventaPagoId: integer('venta_pago_id').references(() => ventaPagos.id, { onDelete: 'restrict' }),
  cobranzaPagoId: integer('cobranza_pago_id').references(() => cobranzaPagos.id, { onDelete: 'restrict' }),
  propio: boolean('propio').notNull().default(false),
  /** Pago no-cliente que salió de la cuenta de OTRA persona (0211): su nombre. Vacío = cuenta de Sabor y Aroma. */
  tercero: text('tercero').notNull().default(''),
  /** Su espejo en la cuenta del proveedor. */
  proveedorPagoId: integer('proveedor_pago_id').notNull().references(() => proveedorPagos.id, { onDelete: 'restrict' }),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  observaciones: text('observaciones').notNull().default(''),
  /** Muere con su venta o recibo. NULL = vivo. */
  anuladoEn: timestamp('anulado_en', { withTimezone: true }),
}, (t) => ({
  ixCuenta: index('ix_cta_disp_pagos_cuenta').on(t.cuentaId, t.anuladoEn),
  ixVentaPago: index('ix_cta_disp_pagos_venta_pago').on(t.ventaPagoId),
  ixCobranzaPago: index('ix_cta_disp_pagos_cobranza_pago').on(t.cobranzaPagoId),
  ixProvPago: uniqueIndex('uq_cta_disp_pagos_prov_pago').on(t.proveedorPagoId),
  ixFecha: index('ix_cta_disp_pagos_fecha').on(t.fecha),
}));

/**
 * PAGO MULTI-FORMA: el split de un pago a proveedor en N medios. Invariante
 * del servicio: SUM(importe) == pago.importe, dentro de la transacción del
 * pago. La parte en efectivo es la que genera el egreso de caja. `fecha`
 * propia por parte ("transferí una parte hace 10 días y el resto hoy");
 * NULL = la fecha del pago.
 */
export const pagoFormas = pgTable('pago_formas', {
  id: serial('id').primaryKey(),
  pagoId: integer('pago_id').notNull().references(() => proveedorPagos.id, { onDelete: 'cascade' }),
  medio: medioPagoEnum('medio').notNull().default('efectivo'),
  importe: doublePrecision('importe').notNull().default(0),
  fecha: timestamp('fecha', { withTimezone: true }),
  /** De qué cuenta propia salió esta parte, si es una transferencia (0207). */
  cuentaPropiaId: integer('cuenta_propia_id').references(() => cuentasPropias.id, { onDelete: 'restrict' }),
  /** 0215: otra cuenta, escrita a mano, en vez de una de Mis cuentas. */
  cuentaAMano: text('cuenta_a_mano'),
}, (t) => ({
  ixPago: index('ix_pago_formas_pago').on(t.pagoId),
}));

/**
 * AUDITORÍA DE CAMBIOS (0086): quién tocó qué y cuándo, con antes → después.
 * General a propósito (entidad + entidadId): hoy la escriben las condiciones
 * comerciales del proveedor; mañana la lee Gerencia › Auditoría completa.
 * Cada fila es UN campo que cambió — solo se graba lo que cambió de verdad.
 */
export const auditoria = pgTable('auditoria', {
  id: serial('id').primaryKey(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  // SET NULL: borrar un usuario no borra la historia de lo que hizo.
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  entidad: text('entidad').notNull(),
  entidadId: integer('entidad_id').notNull(),
  /** Dónde se cambió: 'Formato de compra', 'Percepciones', 'Ficha'… */
  ambito: text('ambito').notNull(),
  /** Contexto de la fila ("Aceite de oliva x500" para un formato de compra). */
  detalle: text('detalle').notNull().default(''),
  campo: text('campo').notNull(),
  antes: text('antes').notNull().default(''),
  despues: text('despues').notNull().default(''),
}, (t) => ({
  ixEntidad: index('ix_auditoria_entidad').on(t.entidad, t.entidadId),
  ixFecha: index('ix_auditoria_fecha').on(t.fecha.desc()),
}));

/** Todas las tablas para pasar al cliente de Drizzle. */
export const schema = {
  sucursales, proveedores, roles, usuarios, sesiones, terminales, productos, presentaciones, productoProveedores,
  marcas, categorias, subcategorias, etiquetas, productoEtiquetas,
  modalidadesVenta, listasVenta, productoListas, clienteListas, reglasMarca,
  ofertas, ofertaAlcances, ofertaComponentes, precioHistorial, descuentos,
  productoProveedorCostos, stock, movimientos, conteos, conteoItems, transferencias, transferenciaItems, transferenciaHist,
  incidencias, comprobantes, comprobanteItems, facturaLecturas, facturaArchivos,
  clientes, cajaSesiones, cajaMovimientos, cajaControles, cajaCajeros, ventas, ventaItems, ventaExtras, ventaPagos,
  cobranzas, cobranzaPagos, cobranzaImputaciones, presupuestos, presupuestoItems, configuracion,
  webImagenes, webEventos,
  gastoCategorias, gastos, gastoItems, gastosRecurrentes, gastoAdjuntos,
  proveedorPagos, proveedorImputaciones,
  proveedorCuentas, pedidosProveedor, proveedorCompromisos, proveedorEcheqs, proveedorAjustes, pagoFormas,
  auditoria,
};

/**
 * EL RESPALDO A GOOGLE DRIVE (0121): una sola fila. Ver `respaldos/drive.service.ts`.
 * El token viaja cifrado; nunca se devuelve a la pantalla.
 */
export const respaldoDrive = pgTable('respaldo_drive', {
  id: integer('id').primaryKey().default(1),
  email: text('email').notNull().default(''),
  tokenCifrado: text('token_cifrado').notNull().default(''),
  carpetaId: text('carpeta_id').notNull().default(''),
  activo: boolean('activo').notNull().default(true),
  hora: text('hora').notNull().default('03:00'),
  dias: integer('dias').notNull().default(30),
  cifrar: boolean('cifrar').notNull().default(true),
  conectadoEn: timestamp('conectado_en', { withTimezone: true }),
  ultimoIntento: timestamp('ultimo_intento', { withTimezone: true }),
  ultimoOk: timestamp('ultimo_ok', { withTimezone: true }),
  ultimoArchivo: text('ultimo_archivo').notNull().default(''),
  ultimoTamano: bigint('ultimo_tamano', { mode: 'number' }).notNull().default(0),
  ultimoError: text('ultimo_error').notNull().default(''),
  ultimoOrigen: text('ultimo_origen').notNull().default(''),
});

/**
 * COFFIT · INGREDIENTES (0140): los productos que Coffit usa como ingrediente,
 * con el contenido del envase y la unidad en que se quiere el costo. El costo
 * se calcula siempre del último comprobante con precio real (ver
 * `cafeteria/ingredientes.module.ts`): acá solo vive la configuración.
 */
export const coffitIngredientes = pgTable('coffit_ingredientes', {
  id: serial('id').primaryKey(),
  productoId: integer('producto_id').notNull().references(() => productos.id, { onDelete: 'cascade' }),
  contenido: doublePrecision('contenido'),
  contenidoUnidad: text('contenido_unidad').notNull().default('g'),
  unidadCosto: text('unidad_costo').notNull().default('kg'),
  nota: text('nota').notNull().default(''),
  /** 0141: el nombre del ingrediente EN CoffitCost (tiene que coincidir); vacío = el del producto. */
  nombreCoffit: text('nombre_coffit').notNull().default(''),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  uqProducto: uniqueIndex('uq_coffit_ingrediente_producto').on(t.productoId),
}));

/** Cada envío de costos a CoffitCost (0141): qué se mandó, cuándo y qué contestó. */
export const coffitcostEnvios = pgTable('coffitcost_envios', {
  id: serial('id').primaryKey(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  referencia: text('referencia').notNull().default(''),
  origen: text('origen').notNull().default('manual'),
  cantidad: integer('cantidad').notNull().default(0),
  ok: boolean('ok').notNull().default(false),
  estadoHttp: integer('estado_http'),
  respuesta: text('respuesta').notNull().default(''),
  firma: text('firma').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
});

/**
 * EL PERSONAL, PARA LOS ADELANTOS DE SUELDO (0221). Con `usuarioId`: un usuario
 * del ERP marcado «es empleado» (el nombre es el del usuario). Sin él: alguien
 * que no usa el sistema, solo el nombre. Se desactiva, no se borra.
 */
export const personal = pgTable('personal', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull().default(''),
  usuarioId: integer('usuario_id').unique().references(() => usuarios.id, { onDelete: 'cascade' }),
  activo: boolean('activo').notNull().default(true),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
});

/* ===================== RESULTADOS (0152, 9/10/2026) ===================== */

/** Los empleados, para el costo de sueldos del estado de resultados. Sin local = según el rubro Sueldos (repartido o Administración). */
export const empleados = pgTable('empleados', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  cuil: text('cuil').notNull().default(''),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  alta: date('alta', { mode: 'string' }).notNull(),
  baja: date('baja', { mode: 'string' }),
  observaciones: text('observaciones').notNull().default(''),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  /** 0216: el sueldo repartido entre locales por % (un empleado compartido). Con reparto no hay local. */
  reparto: jsonb('reparto').$type<RepartoLocal[] | null>(),
  /** 0217: le corresponde aguinaldo (Resultados le suma 1/12 por mes). */
  aguinaldo: boolean('aguinaldo').notNull().default(true),
});

/** El sueldo bruto y el % de cargas del empleador, vigentes desde un mes (día 1). */
export const empleadoSueldos = pgTable('empleado_sueldos', {
  id: serial('id').primaryKey(),
  empleadoId: integer('empleado_id').notNull().references(() => empleados.id, { onDelete: 'cascade' }),
  desde: date('desde', { mode: 'string' }).notNull(),
  bruto: doublePrecision('bruto').notNull(),
  cargas: doublePrecision('cargas').notNull().default(0),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  uqDesde: uniqueIndex('uq_empleado_sueldos_desde').on(t.empleadoId, t.desde),
}));

/** Bienes de uso para las amortizaciones (opcionales): valor neto, desde el mes de alta, en línea recta. */
export const bienesUso = pgTable('bienes_uso', {
  id: serial('id').primaryKey(),
  nombre: text('nombre').notNull(),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'set null' }),
  valor: doublePrecision('valor').notNull(),
  alta: date('alta', { mode: 'string' }).notNull(),
  vidaMeses: integer('vida_meses').notNull(),
  baja: date('baja', { mode: 'string' }),
  observaciones: text('observaciones').notNull().default(''),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
});

/** Las tasas con «vigente desde»: iibb, municipalidad (por local, con mínimo) y tarjeta (por medio o todas). */
export const resultadosTasas = pgTable('resultados_tasas', {
  id: serial('id').primaryKey(),
  concepto: text('concepto').notNull(),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'cascade' }),
  medio: text('medio'),
  porcentaje: doublePrecision('porcentaje').notNull(),
  minimo: doublePrecision('minimo').notNull().default(0),
  desde: date('desde', { mode: 'string' }).notNull(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
});

/** Lo que se espera vender y ganar (antes de Ganancias) cada mes; sin local = la empresa. */
export const resultadosObjetivos = pgTable('resultados_objetivos', {
  id: serial('id').primaryKey(),
  mes: date('mes', { mode: 'string' }).notNull(),
  sucursalId: integer('sucursal_id').references(() => sucursales.id, { onDelete: 'cascade' }),
  ventaNeta: doublePrecision('venta_neta'),
  resultado: doublePrecision('resultado'),
});

/** La escala del artículo 94 y las deducciones del artículo 30 de cada año (personas humanas). */
export const gananciasEscalas = pgTable('ganancias_escalas', {
  anio: integer('anio').primaryKey(),
  tramos: jsonb('tramos').$type<{ desde: number; fijo: number; pct: number }[]>().notNull(),
  deducciones: jsonb('deducciones').$type<Record<string, number>>().notNull(),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
});

/** La configuración de Resultados: una sola fila. */
export const resultadosConfig = pgTable('resultados_config', {
  id: integer('id').primaryKey().default(1),
  valor: jsonb('valor').$type<Record<string, unknown>>().notNull().default({}),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
});

/* ===================== FACTURAS CON IA (0153, 9/10/2026) ===================== */

/** Cada llamada a la IA con sus tokens y su costo (el consumo del mes sale de acá). */
export const facturasIaUsos = pgTable('facturas_ia_usos', {
  id: serial('id').primaryKey(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  lecturaId: integer('lectura_id'),
  tarea: text('tarea').notNull(),
  modelo: text('modelo').notNull(),
  tokensEntrada: integer('tokens_entrada').notNull().default(0),
  tokensSalida: integer('tokens_salida').notNull().default(0),
  tokensCacheEscritura: integer('tokens_cache_escritura').notNull().default(0),
  tokensCacheLectura: integer('tokens_cache_lectura').notNull().default(0),
  costoUsd: doublePrecision('costo_usd').notNull().default(0),
  ok: boolean('ok').notNull().default(true),
  error: text('error').notNull().default(''),
  usuarioId: integer('usuario_id'),
});

/** El tope de gasto del mes y si la factura se lee sola al subirla. Una fila. */
export const facturasIaConfig = pgTable('facturas_ia_config', {
  id: integer('id').primaryKey().default(1),
  topeMensualUsd: doublePrecision('tope_mensual_usd').notNull().default(5),
  leerAlSubir: boolean('leer_al_subir').notNull().default(true),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
});

/* ---------------- Feriados (0182) ---------------- */
/**
 * LOS FERIADOS DE FORMOSA CAPITAL (19/10/2026, pedido del dueño): Sistema ›
 * Feriados. Nacionales, provinciales y municipales; `tipo` dice si es feriado
 * o día no laborable. Único por fecha + nombre (dos pueden caer el mismo día:
 * Malvinas y Jueves Santo en 2026). Ver `feriados/feriados.module.ts`.
 */
export const feriados = pgTable('feriados', {
  id: serial('id').primaryKey(),
  fecha: date('fecha').notNull(),
  nombre: text('nombre').notNull(),
  /** 'feriado' | 'no_laborable' */
  tipo: text('tipo').notNull(),
  /** 'nacional' | 'provincial' | 'municipal' */
  alcance: text('alcance').notNull(),
  observaciones: text('observaciones').notNull().default(''),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
  actualizadoPor: integer('actualizado_por').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  uqFechaNombre: uniqueIndex('uq_feriados_fecha_nombre').on(t.fecha, t.nombre),
}));
/** Qué hace cada sucursal ese feriado: abre o no, en qué horario, y una nota. Sin fila = sin definir. */
export const feriadoSucursales = pgTable('feriado_sucursales', {
  feriadoId: integer('feriado_id').notNull().references(() => feriados.id, { onDelete: 'cascade' }),
  sucursalId: integer('sucursal_id').notNull().references(() => sucursales.id, { onDelete: 'cascade' }),
  abre: boolean('abre').notNull(),
  horario: text('horario').notNull().default(''),
  nota: text('nota').notNull().default(''),
}, (t) => ({
  pk: primaryKey({ columns: [t.feriadoId, t.sucursalId] }),
}));

/* ============================================================================
 * LOS ASESORES (0193): IAs que miran los números. Ver src/asesor.
 * `especialidad`: 'negocio' (Gerencia › Asesor) o 'comercial' (Ventas › Asesor comercial).
 * ========================================================================== */
export const asesorConfig = pgTable('asesor_config', {
  especialidad: text('especialidad').primaryKey(),
  topeMensualUsd: doublePrecision('tope_mensual_usd').notNull().default(10),
  /** Lo que el dueño escribe de su negocio para este especialista: la IA lo lee siempre. */
  ficha: text('ficha').notNull().default(''),
  actualizadoEn: timestamp('actualizado_en', { withTimezone: true }).notNull().defaultNow(),
});
/** Lo que el asesor sabe del negocio, confirmado por el dueño. */
export const asesorAprendizajes = pgTable('asesor_aprendizajes', {
  id: serial('id').primaryKey(),
  especialidad: text('especialidad').notNull(),
  texto: text('texto').notNull(),
  activo: boolean('activo').notNull().default(true),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
});
export const asesorInformes = pgTable('asesor_informes', {
  id: serial('id').primaryKey(),
  especialidad: text('especialidad').notNull(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  enfoque: text('enfoque').notNull().default(''),
  foto: jsonb('foto').notNull(),
  senales: jsonb('senales').notNull().default([]),
  /** Lo que escribió la IA. NULL = todavía no, o no se pudo (ver `error`): la foto y las señales quedan igual. */
  informe: jsonb('informe'),
  modelo: text('modelo').notNull().default(''),
  costoUsd: doublePrecision('costo_usd').notNull().default(0),
  error: text('error').notNull().default(''),
  /** En segundo plano: 'analizando' mientras la IA escribe, 'listo' al terminar (bien o con error). */
  estado: text('estado').notNull().default('listo'),
}, (t) => ({
  ixEsp: index('ix_asesor_informes_esp').on(t.especialidad, t.id),
}));
/** «Útil / No aplica / Ya lo sé» de cada alerta de un informe (una por alerta). */
export const asesorOpiniones = pgTable('asesor_opiniones', {
  id: serial('id').primaryKey(),
  informeId: integer('informe_id').notNull().references(() => asesorInformes.id, { onDelete: 'cascade' }),
  alerta: integer('alerta').notNull(),
  titulo: text('titulo').notNull(),
  area: text('area').notNull().default(''),
  valor: text('valor').notNull(),
  nota: text('nota').notNull().default(''),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  uqAlerta: uniqueIndex('uq_asesor_opinion').on(t.informeId, t.alerta),
}));
/** Lo que se hizo con una propuesta del asesor comercial: la oferta que se creó (una vez). */
export const asesorAcciones = pgTable('asesor_acciones', {
  id: serial('id').primaryKey(),
  informeId: integer('informe_id').notNull().references(() => asesorInformes.id, { onDelete: 'cascade' }),
  propuesta: integer('propuesta').notNull(),
  ofertaId: integer('oferta_id').references(() => ofertas.id, { onDelete: 'set null' }),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  uqPropuesta: uniqueIndex('uq_asesor_accion').on(t.informeId, t.propuesta),
}));
export const asesorConversaciones = pgTable('asesor_conversaciones', {
  id: serial('id').primaryKey(),
  especialidad: text('especialidad').notNull(),
  titulo: text('titulo').notNull().default(''),
  creadaEn: timestamp('creada_en', { withTimezone: true }).notNull().defaultNow(),
  actualizadaEn: timestamp('actualizada_en', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  /** El análisis desde el que nació (0198): la IA lo tiene entero en cada pregunta. */
  informeId: integer('informe_id').references(() => asesorInformes.id, { onDelete: 'set null' }),
}, (t) => ({
  ixEsp: index('ix_asesor_conv_esp').on(t.especialidad, t.actualizadaEn),
}));
/** Cada turno de la conversación con el contenido TAL CUAL de la API: se reenvía sin tocar. */
export const asesorMensajes = pgTable('asesor_mensajes', {
  id: serial('id').primaryKey(),
  conversacionId: integer('conversacion_id').notNull().references(() => asesorConversaciones.id, { onDelete: 'cascade' }),
  rol: text('rol').notNull(),
  contenido: jsonb('contenido').notNull(),
  texto: text('texto').notNull().default(''),
  herramientas: jsonb('herramientas').notNull().default([]),
  costoUsd: doublePrecision('costo_usd').notNull().default(0),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixConv: index('ix_asesor_mensajes_conv').on(t.conversacionId, t.id),
}));
export const asesorUsos = pgTable('asesor_usos', {
  id: serial('id').primaryKey(),
  especialidad: text('especialidad').notNull(),
  fecha: timestamp('fecha', { withTimezone: true }).notNull().defaultNow(),
  tarea: text('tarea').notNull(),
  modelo: text('modelo').notNull().default(''),
  tokensEntrada: integer('tokens_entrada').notNull().default(0),
  tokensSalida: integer('tokens_salida').notNull().default(0),
  tokensCacheEscritura: integer('tokens_cache_escritura').notNull().default(0),
  tokensCacheLectura: integer('tokens_cache_lectura').notNull().default(0),
  costoUsd: doublePrecision('costo_usd').notNull().default(0),
  ok: boolean('ok').notNull().default(true),
  error: text('error').notNull().default(''),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  ixEsp: index('ix_asesor_usos_esp').on(t.especialidad, t.fecha),
}));
/** Las fechas propias del asesor comercial; `anual` = se repite cada año en el mismo día y mes. */
export const asesorFechas = pgTable('asesor_fechas', {
  id: serial('id').primaryKey(),
  fecha: date('fecha').notNull(),
  nombre: text('nombre').notNull(),
  nota: text('nota').notNull().default(''),
  anual: boolean('anual').notNull().default(true),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
});

/**
 * 0218 · AJUSTES DE MARKUP (4/11/2026): cada ajuste masivo de Listas de precios
 * con el markup de antes y de después de cada fila, para poder deshacerlo.
 */
export const ajustesMarkup = pgTable('ajustes_markup', {
  id: serial('id').primaryKey(),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  descripcion: text('descripcion').notNull().default(''),
  filas: jsonb('filas').$type<{ id: number; antes: number; despues: number }[]>().notNull(),
  deshechoEn: timestamp('deshecho_en', { withTimezone: true }),
  deshechoPor: integer('deshecho_por').references(() => usuarios.id, { onDelete: 'set null' }),
}, (t) => ({
  ixCreado: index('ix_ajustes_markup_creado').on(t.creadoEn),
}));

/**
 * ANOTACIONES DEL DASHBOARD (0219, 5/11/2026). Un asiento con fecha, hora y
 * usuario que escriben el admin y el superadmin, con recordatorio optativo.
 * No se edita; borrar la marca.
 */
export const anotaciones = pgTable('anotaciones', {
  id: serial('id').primaryKey(),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
  usuarioId: integer('usuario_id').references(() => usuarios.id, { onDelete: 'set null' }),
  /** El nombre como era al escribirla: el asiento no cambia si después lo renombran. */
  usuarioNombre: text('usuario_nombre').notNull(),
  texto: text('texto').notNull(),
  /** Recordatorio (optativo): desde cuándo les sale el aviso a los de `anotacion_avisos`. */
  recordarEn: timestamp('recordar_en', { withTimezone: true }),
  /** 0227: último día (de Argentina) del aviso. Con fecha sale todos los días hasta ahí; sin fecha, hasta «Listo». */
  avisoHasta: date('aviso_hasta', { mode: 'string' }),
  /** 0227: el aviso sale en rojo y primero. */
  importante: boolean('importante').notNull().default(false),
  borradaEn: timestamp('borrada_en', { withTimezone: true }),
  borradaPor: integer('borrada_por').references(() => usuarios.id, { onDelete: 'set null' }),
});

/** A quién avisarle el recordatorio de una anotación; `vistoEn` cuando tocó «Listo». */
export const anotacionAvisos = pgTable('anotacion_avisos', {
  anotacionId: integer('anotacion_id').notNull().references(() => anotaciones.id, { onDelete: 'cascade' }),
  usuarioId: integer('usuario_id').notNull().references(() => usuarios.id, { onDelete: 'cascade' }),
  vistoEn: timestamp('visto_en', { withTimezone: true }),
}, (t) => ({
  pk: primaryKey({ columns: [t.anotacionId, t.usuarioId] }),
}));

/* ============================== EL BOT DE WHATSAPP (0237) ============================== */

/** Una charla por número de WhatsApp; `prueba`: la del chat de prueba de un usuario del ERP (wa_id «prueba-<usuarioId>»). */
export const waChats = pgTable('wa_chats', {
  id: serial('id').primaryKey(),
  /** El número como lo manda Meta (549370…), o el de la prueba. */
  waId: text('wa_id').notNull(),
  /** 10 dígitos (`telefonoArgentino`) o '' si no es argentino. */
  telefono: text('telefono').notNull().default(''),
  /** El nombre del perfil de WhatsApp. */
  nombre: text('nombre').notNull().default(''),
  prueba: boolean('prueba').notNull().default(false),
  /** Verificado como mayorista habilitado (por su número o su DNI): ve los precios mayoristas. */
  accesoId: integer('acceso_id').references(() => tiendaAccesos.id, { onDelete: 'set null' }),
  /** Una persona del local tomó la charla (o el bot la derivó): la IA no contesta hasta acá. */
  iaPausadaHasta: timestamp('ia_pausada_hasta', { withTimezone: true }),
  derivadoEn: timestamp('derivado_en', { withTimezone: true }),
  derivadoMotivo: text('derivado_motivo').notNull().default(''),
  /** El último `wa_mensajes.id` que ya leyó la IA. */
  ultimoIncluido: integer('ultimo_incluido').notNull().default(0),
  /** La conversación con la IA arranca acá (se renueva tras horas sin hablar). */
  sesionDesde: timestamp('sesion_desde', { withTimezone: true }).notNull().defaultNow(),
  ultimoMensajeEn: timestamp('ultimo_mensaje_en', { withTimezone: true }).notNull().defaultNow(),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  uxWa: uniqueIndex('ux_wa_chats_wa').on(t.waId, t.prueba),
  ixUltimo: index('ix_wa_chats_ultimo').on(t.ultimoMensajeEn),
}));

/** Lo que se ve en WhatsApp: `cliente`, `bot` o `humano` (alguien del local, desde la app). */
export const waMensajes = pgTable('wa_mensajes', {
  id: serial('id').primaryKey(),
  chatId: integer('chat_id').notNull().references(() => waChats.id, { onDelete: 'cascade' }),
  rol: text('rol').$type<'cliente' | 'bot' | 'humano'>().notNull(),
  texto: text('texto').notNull().default(''),
  /** El id del mensaje en Meta: el mismo aviso dos veces no se procesa dos veces. */
  metaId: text('meta_id'),
  /** Si no se pudo mandar, por qué. */
  error: text('error').notNull().default(''),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixChat: index('ix_wa_mensajes_chat').on(t.chatId, t.id),
}));

/** La conversación con la IA, turno por turno, TAL CUAL la devolvió la API. */
export const waTurnos = pgTable('wa_turnos', {
  id: serial('id').primaryKey(),
  chatId: integer('chat_id').notNull().references(() => waChats.id, { onDelete: 'cascade' }),
  rol: text('rol').$type<'user' | 'assistant'>().notNull(),
  contenido: jsonb('contenido').notNull(),
  modelo: text('modelo').notNull().default(''),
  costo: doublePrecision('costo').notNull().default(0),
  creadoEn: timestamp('creado_en', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  ixChat: index('ix_wa_turnos_chat').on(t.chatId, t.id),
}));
