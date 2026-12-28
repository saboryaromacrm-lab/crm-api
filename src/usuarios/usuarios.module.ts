/**
 * USUARIOS Y ROLES
 * ============================================================================
 * El rol es una FILA con su lista de permisos (no un enum): el superadmin los
 * crea y ajusta desde Gerencia sin tocar código. Reglas:
 *
 *   - superadmin: maneja todo (`['*']`). No se edita, no se borra, y siempre
 *     tiene que quedar al menos un usuario superadmin activo.
 *   - roles de sistema (admin, fraccionador, cajero): editables, no borrables.
 *   - usuarios: no se borran (están en historiales) — se desactivan.
 *
 * Contraseñas con scrypt de Node (`s2:<salt>:<hash>`): sin dependencias
 * nuevas, y `verificarPassword` queda listo para el login real.
 */
import {
  BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Headers, Inject,
  Injectable, Module, NotFoundException, Param, ParseIntPipe, Patch, Post, Req,
  UnauthorizedException,
} from '@nestjs/common';
import { randomBytes, scryptSync, timingSafeEqual } from 'crypto';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { DRIZZLE, Database } from '../db/drizzle';
import { MODOS_SUCURSAL, personal, roles, sucursales, usuarios } from '../db/schema';
import { marcarEmpleado } from '../personal/personal';
import { HORAS_VIDA_RECORDADA, SesionesService } from '../auth/sesiones.service';
import { FrenoLogin } from '../auth/freno-login';
import { AuditoriaModule, AuditoriaService } from '../auditoria/auditoria.module';
import { PERMISOS_BASE, conPermisosBase } from '../auth/permisos-base';
import { conSueldos, tieneSueldos } from '../sueldos/acceso';
import { conDepositos } from '../depositos/reglas';
import { PERMISO_CASHFLOW } from '../cashflow/a-controlar';
import { Auth, Permiso, Publico, type Sesion } from '../auth/auth.decoradores';
import { rolCruzaSucursales } from '../auth/modo-sucursal';
/* Dos funciones sueltas, no un servicio: el login las necesita antes de que
 * exista sesión y así Usuarios no tiene que importar el módulo Sucursales
 * entero por una consulta. */
import { marcarUsoTerminal, terminalPorToken } from '../sucursales/sucursales.module';
import { cambioDeCajeroAlEntrar, registrarCajero } from '../caja/cajeros';

/* ---------------- Catálogo de permisos (fuente de verdad) ---------------- */
/**
 * DOS NIVELES, un solo modelo:
 *
 *   - SECCIONES (`modulo.seccion`): qué PANTALLAS ve el rol. Un módulo sin
 *     ninguna sección asignada desaparece entero del menú — no muestra nada
 *     de nada. Las claves espejan el sub-menú real de cada módulo.
 *   - ACCIONES (claves simples históricas): qué OPERACIONES puede hacer dentro
 *     de lo que ve (registrar merma, preparar envíos, cobrar, etc.). Gatean
 *     botones, no pantallas.
 *
 * El frontend arma el editor de roles con ESTE catálogo: agregar una sección
 * o acción acá la hace aparecer sola en Gerencia.
 */
export const CATALOGO_PERMISOS = [
  {
    grupo: 'General',
    modulo: null,
    secciones: [
      { clave: 'dashboard', nombre: 'Dashboard' },
      { clave: 'manual', nombre: 'Info de sistema' },
    ],
    acciones: [],
  },
  {
    grupo: 'Compras',
    modulo: 'compras',
    secciones: [
      /* Sin 'compras.dashboard' (0070, 18/8/2026): el resumen del inventario se
       * mudó al Dashboard del menú principal y esa pestaña ya no existe. Lo que
       * lo habilita ahora es tener alguna sección de Compras o Almacén. */
      { clave: 'compras.productos', nombre: 'Productos' },
      { clave: 'compras.catalogos', nombre: 'Catálogos' },
      { clave: 'compras.proveedores', nombre: 'Costos y percepciones (lo operativo del proveedor; la ficha vive en Proveedores)' },
      { clave: 'compras.lecturas', nombre: 'Facturas por procesar (bandeja de papeles subidos)' },
      { clave: 'compras.facturacion', nombre: 'Facturación' },
      { clave: 'compras.pagos', nombre: 'Pagos realizados (en Gerencia) y Pagos en sucursal (plata pagada a proveedores)' },
      { clave: 'compras.historial', nombre: 'Historial' },
    ],
    acciones: [
      { clave: 'facturas', nombre: 'Cargar comprobantes de compra' },
      /*
       * Permiso APARTE del de facturas, y a propósito. La liquidación es la
       * mitad que el proveedor entrega sin factura: es un documento no fiscal y
       * quién lo ve es decisión del dueño, no una consecuencia de poder cargar
       * compras. Arranca solo para admin y superadmin — aflojarlo después es
       * fácil, apretarlo una vez que todos lo vieron no.
       */
      { clave: 'liquidaciones', nombre: 'Cargar y ver liquidaciones (la mitad sin factura)' },
      { clave: 'precios', nombre: 'Precios, márgenes y actualizaciones' },
      { clave: 'etiquetas', nombre: 'Imprimir etiquetas' },
    ],
  },
  {
    grupo: 'Ventas',
    modulo: 'ventas',
    secciones: [
      { clave: 'ventas.pos', nombre: 'Punto de venta' },
      { clave: 'ventas.listado', nombre: 'Ventas (listado de tickets del POS)' },
      { clave: 'ventas.variaciones', nombre: 'Variaciones (cuánto subió o bajó lo vendido)' },
      { clave: 'ventas.ordenes', nombre: 'Pedidos online (bandeja de pedidos de la tienda)' },
      { clave: 'ventas.presupuestos', nombre: 'Presupuestos' },
      { clave: 'ventas.clientes', nombre: 'Clientes' },
      { clave: 'ventas.cobranzas', nombre: 'Cobranzas' },
      /* 0232: cobros del ERP contra lo que entró a la cuenta de Mercado Pago (comisión y neto, solo jefes). */
      { clave: 'ventas.conciliacion_mp', nombre: 'Conciliación MP (qué cobros electrónicos entraron a Mercado Pago)' },
      { clave: 'ventas.caja', nombre: 'Caja' },
      { clave: 'ventas.listas', nombre: 'Formato de venta' },
      { clave: 'ventas.ofertas', nombre: 'Ofertas' },
      /* 0193: la IA de ofertas, combos, fechas comerciales, tienda online y vencimientos. */
      { clave: 'ventas.asesor', nombre: 'Asesor comercial (IA)' },
      { clave: 'ventas.cambios', nombre: 'Cambios de precio' },
      /* 28/12/2026: la sección sola, sin la llave de Compras › Productos (que edita fichas y costos). */
      { clave: 'ventas.especial_x3', nombre: 'ESPECIAL X3 (productos de la lista, carteles y lo vendido, con la ganancia)' },
      { clave: 'ventas.configuracion', nombre: 'Configuración de ventas' },
    ],
    acciones: [
      { clave: 'ventas', nombre: 'Cobrar en caja' },
      { clave: 'presupuestos', nombre: 'Cotizar presupuestos' },
      /*
       * Anular una venta emitida. Es una acción aparte de la pantalla porque le
       * saca el efectivo al arqueo del turno: la venta desaparece del esperado y
       * el cierre cuadra en cero. Quien la tenga aparece en `anuladoPor` (0059).
       */
      { clave: 'devoluciones', nombre: 'Anular ventas y devoluciones' },
      /*
       * LA NOTA DE CRÉDITO ES OTRA COSA QUE ANULAR, y por eso tiene su llave
       * (0080). Anular deshace un comprobante NUESTRO, que nunca salió a ARCA.
       * La nota de crédito EMITE un comprobante fiscal contra el CUIT de la
       * casa, saca plata del cajón si lleva devolución, borra la deuda del
       * cliente y da vuelta el débito fiscal. Un cajero puede necesitar lo
       * primero todos los días y no lo segundo nunca.
       */
      { clave: 'nota_credito', nombre: 'Emitir notas de crédito (comprobante fiscal)' },
      /*
       * LA LLAVE DEL CRÉDITO (26/8/2026, decisión del dueño). Cargar la ficha
       * del cliente es del admin; habilitarle cuenta corriente y ponerle el
       * límite es OTORGAR CRÉDITO del negocio, y eso lo decide el superadmin.
       * Sin migración a propósito: ningún rol la trae, así que solo pasa el
       * `*` del superadmin — el día que quiera delegarla, se tilda en
       * Sistema › Usuarios y roles y listo, sin tocar código.
       */
      { clave: 'cta_cte', nombre: 'Clientes: habilitar cuenta corriente y fijar límite' },
      { clave: 'diferencias', nombre: 'Diferencias de caja (mover plata del cajón)' },
      { clave: 'ofertas', nombre: 'Crear y editar ofertas' },
      /*
       * EL PERMISO DE PISAR EL PRECIO. Sin esto, el precio del renglón sale de la
       * lista y nada más; con esto, se puede escribir un precio a mano, elegir
       * una lista que el volumen no habilitó y pasar el tope de descuento a
       * mano de cada usuario (0147, `usuarios.descuentoManualMax`).
       */
      { clave: 'precio_manual', nombre: 'Pisar el precio y pasar el tope de descuento' },
      /*
       * EL CARGO A MANO (6/11/2026, decisión del dueño). «Cargo extra» en la caja
       * con concepto, precio e IVA libres. Sin migración a propósito: ningún rol
       * la trae, solo el `*` del superadmin. Sin ella, la caja carga Envío y
       * Bolsa al 21 % y nada más (ver `ventas/cargo-extra.ts`).
       */
      { clave: 'cargo_extra', nombre: 'Cargo extra a mano en la caja (concepto, precio e IVA libres)' },
    ],
  },
  {
    grupo: 'Almacén',
    modulo: 'almacen',
    secciones: [
      { clave: 'almacen.existencias', nombre: 'Existencias' },
      /* El físico contra el virtual (0066): abrir sesiones, contar y cerrar. */
      { clave: 'almacen.conteos', nombre: 'Control de stock (contar)' },
      { clave: 'almacen.fraccionamiento', nombre: 'Fraccionamiento' },
      { clave: 'almacen.transferencias', nombre: 'Transferencias' },
      { clave: 'almacen.operaciones', nombre: 'Operaciones' },
      { clave: 'almacen.incidencias', nombre: 'Incidencias' },
      /*
       * El vigía de fechas: control por sucursal, alertas 7/15/30, procesar
       * vencidos (pérdida real + baja de stock), ofertas por vencer y mermas.
       */
      { clave: 'almacen.vencimientos', nombre: 'Vencimientos (control de fechas)' },
      /* Qué mercadería está quieta hace 7/14/21/30 días, por local (7/10/2026). */
      { clave: 'almacen.sin-movimiento', nombre: 'Productos sin movimiento' },
      { clave: 'almacen.bajos', nombre: 'Bajos en stock (por proveedor)' },
      /* Cuántas veces y cuántos días sin stock en un período, y lo que se dejó de vender (4/11/2026). */
      { clave: 'almacen.quiebres', nombre: 'Quiebres de stock (con la venta perdida)' },
      /* Los pedidos a proveedores ya recibidos: cuándo se pidió, cuándo llegó, cuánto tardó (24/11/2026, venía de Proveedores › Pedidos). */
      { clave: 'almacen.ingresos', nombre: 'Ingresos (pedidos recibidos)' },
      { clave: 'almacen.cafeteria', nombre: 'Coffit (envíos)' },
      /*
       * La pantalla DE la cafetería: armar el pedido a la distribuidora. Es la
       * única sección del rol Cafetería — sin ninguna otra clave, ese usuario
       * no ve nada más del ERP (sin sección = módulo invisible).
       *
       * NO va para administración (la 0049 se la quitó a admin y superadmin):
       * es el café pidiendo, no la distribuidora mandando. Para mandar sin
       * pedido detrás está "+ Nuevo envío" en `almacen.cafeteria`.
       */
      { clave: 'almacen.cafeteria-pedidos', nombre: 'Pedido a la distribuidora (SOLO para el rol Coffit)' },
      { clave: 'almacen.cafeteria-entradas', nombre: 'Envíos DE Coffit a las sucursales (rol Coffit)' },
      /*
       * Las llaves de STOCK (3/10/2026, pedido del dueño: se mudaron de Ventas
       * a Almacén): controlar el stock a granel y de los enteros, y permitir
       * vender sin stock. Quien tiene «Configuración de ventas» las sigue
       * pudiendo cambiar; esta clave sirve para dárselas a alguien de depósito
       * sin abrirle toda la configuración de ventas.
       */
      { clave: 'almacen.configuracion', nombre: 'Configuración de almacén (control de stock y vender sin stock)' },
    ],
    acciones: [
      { clave: 'pedidos', nombre: 'Pedir y recibir mercadería' },
      { clave: 'preparar', nombre: 'Preparar envíos (lista Enteros)' },
      { clave: 'fraccionar', nombre: 'Fraccionar granel (y su lista en envíos)' },
      /* Los operadores fraccionan sin usuario propio (0102). Darlos de alta es
       * del encargado: la cuenta compartida del puesto no se inventa nombres. */
      { clave: 'fraccion_operadores', nombre: 'Fraccionamiento: alta y baja de operadores' },
      { clave: 'inventario', nombre: 'Ajustes de inventario' },
      /* La llave del que revisa: ver diferencias, marcar recontar y APLICAR.
       * Es la del encargado — contar puede cualquiera con la sección. */
      { clave: 'conteos_aplicar', nombre: 'Control de stock: revisar y aplicar ajustes' },
      { clave: 'merma', nombre: 'Registrar mermas' },
      { clave: 'defectuoso', nombre: 'Marcar defectuosos' },
      { clave: 'incidencia_crear', nombre: 'Crear incidencias' },
    ],
  },
  {
    grupo: 'Web',
    modulo: 'web',
    secciones: [
      /* «Productos del sitio» ya no existe (19/10/2026): la foto, el destacado y el mínimo web son de Compras › Productos. */
      { clave: 'web.ofertas', nombre: 'Ofertas del sitio' },
      { clave: 'web.contenido', nombre: 'Contenido (banners e imágenes)' },
      { clave: 'web.estadisticas', nombre: 'Métricas de la tienda online (mayorista y minorista)' },
      { clave: 'web.configuracion', nombre: 'Configuración de la tienda online (mayorista, minorista, logo, contacto, redes)' },
      /* El bot de ventas por WhatsApp (0237): sus instrucciones, los números sin IA, las charlas y el chat de prueba. */
      { clave: 'web.whatsapp', nombre: 'Bot de WhatsApp (instrucciones, números sin IA, charlas y chat de prueba)' },
      /* La llave conserva el nombre con que nació en 0155 (ya grabada en los roles). */
      { clave: 'ventas.accesos_tienda', nombre: 'Accesos a la tienda (habilitar o bloquear a quien pide comprar mayorista)' },
    ],
    acciones: [],
  },
  {
    grupo: 'Gastos',
    modulo: 'gastos',
    secciones: [
      { clave: 'gastos.gastos', nombre: 'Gastos (carga de comprobantes)' },
      { clave: 'gastos.pagos', nombre: 'Cuentas a pagar' },
      { clave: 'gastos.pagos_proveedor', nombre: 'Pagos a proveedores (bandeja y aplicación)' },
      // «Gastos fijos» salió el 9/10/2026 (0152): con los sueldos adentro, va
      // con la llave de Resultados (Gerencia, `gerencia.resultados`).
      { clave: 'gastos.categorias', nombre: 'Rubros de gasto' },
      { clave: 'gastos.proveedores', nombre: 'Proveedores de gastos' },
      { clave: 'gastos.resumen', nombre: 'Resumen de gastos' },
    ],
    acciones: [
      { clave: 'gastos_pagar', nombre: 'Registrar y revertir pagos de gastos' },
      { clave: 'gastos_anular', nombre: 'Anular gastos' },
      // Pagar es del cajero (le da la plata al proveedor); imputar es del
      // administrador (decide contra qué factura se descuenta). Van separadas
      // a propósito: son dos responsabilidades distintas.
      { clave: 'gastos_pagar_proveedor', nombre: 'Pagar a un proveedor desde la caja' },
      { clave: 'gastos_imputar', nombre: 'Aplicar pagos a facturas y gastos' },
    ],
  },
  {
    grupo: 'Proveedores',
    modulo: 'proveedores',
    secciones: [
      { clave: 'proveedores.pedidos', nombre: 'Pedidos (kanban)' },
      { clave: 'proveedores.ctasctes', nombre: 'Cuentas corrientes' },
      { clave: 'proveedores.echeqs', nombre: 'Echeqs' },
      { clave: 'proveedores.edoc', nombre: 'Estados de cuenta' },
      { clave: 'proveedores.cuentas', nombre: 'Cuentas disponibles (transferencias de clientes a proveedores)' },
      { clave: 'proveedores.padron', nombre: 'Ficha de proveedores' },
      { clave: 'proveedores.montos', nombre: 'Montos (mercadería a costo por proveedor)' },
    ],
    acciones: [],
  },
  {
    grupo: 'Gerencia',
    modulo: 'gerencia',
    /*
     * 9/11/2026 (pedido del dueño: «habilitame más secciones para poder o no
     * mostrar»): entran todas las de Gerencia. Hasta acá Vista profesional,
     * Métricas, Resultados, Cash Flow, Asesor y Auditoría eran solo del
     * superadmin porque su llave no estaba en esta lista. Sin migración: ningún
     * rol las trae, se tildan en el rol. Quien edita roles igual no puede dar
     * lo que no tiene (`validarPermisos`).
     */
    secciones: [
      { clave: 'gerencia.vista', nombre: 'Vista profesional (cómo le va al negocio, con montos)' },
      { clave: 'gerencia.rentabilidad', nombre: 'Rentabilidad' },
      { clave: 'gerencia.metricas', nombre: 'Métricas' },
      /* 17/11/2026 (0230): la plata en mercadería a costo, antes una pestaña de Métricas. */
      { clave: 'gerencia.stock', nombre: 'Stock valorizado (la plata en mercadería, a costo)' },
      /* 3/12/2026 (0253): todas las estadísticas de compras de mercadería. */
      { clave: 'gerencia.compras', nombre: 'Compras (estadísticas de compras de mercadería)' },
      /* 0209: los números del negocio SOLO en % (sin montos), para la encargada. Cambiar los objetivos es solo del superadmin. */
      { clave: 'gerencia.indicadores', nombre: 'Indicadores (solo porcentajes)' },
      /* Una sola llave para las dos: Gastos fijos y sueldos carga lo que Resultados muestra. */
      { clave: 'gerencia.resultados', nombre: 'Resultados y Gastos fijos y sueldos (ve y carga los sueldos)' },
      { clave: 'gerencia.cashflow', nombre: 'Cash Flow (la caja central de efectivo: controlar sobres y mover plata)' },
      /* 13/11/2026: la plata que entra por Mercado Pago (cobros, comisiones, lo que falta liberar). */
      { clave: 'gerencia.pagos_electronicos', nombre: 'Pagos electrónicos (Mercado Pago: cobros, comisiones y lo que falta liberar)' },
      { clave: 'gerencia.asesor', nombre: 'Asesor (IA que lee todos los números del negocio)' },
      { clave: 'gerencia.auditoria', nombre: 'Auditoría (quién hizo qué)' },
    ],
    acciones: [],
  },
  {
    grupo: 'Sistema',
    modulo: 'sistema',
    secciones: [
      /* 9/11/2026 (0225): mudadas de Gerencia. Repartir permisos es la llave de todas las demás. */
      { clave: 'sistema.usuarios', nombre: 'Usuarios y roles (y Empleados)' },
      { clave: 'sistema.sucursales', nombre: 'Sucursales (punto de venta, factura electrónica, fondo y cierre de caja)' },
      { clave: 'sistema.empresa', nombre: 'Empresa' },
      { clave: 'sistema.impresion', nombre: 'Impresión' },
      /* Registrar un equipo decide en qué sucursal opera TODO el que se siente
       * ahí: es administración, no una preferencia de la máquina. */
      { clave: 'sistema.terminales', nombre: 'Equipos (terminales)' },
      { clave: 'sistema.respaldos', nombre: 'Respaldos' },
      /* Los feriados de Formosa y qué hace cada sucursal (0182): administración; también les llega el aviso. */
      { clave: 'sistema.feriados', nombre: 'Feriados' },
    ],
    acciones: [
      /*
       * ENTRA DIRECTO, SIN ELEGIR SUCURSAL (11/12/2026, pedido del dueño para él
       * y para Ori). El login no le muestra el cuadro: queda parado en la central
       * (o en la del equipo registrado) y la cambia desde el encabezado. Solo
       * rige con «Sucursal: libre» — quien está atado a sus sucursales no puede
       * caer en una que no eligió. El superadmin lo tiene por el comodín.
       */
      { clave: 'login_directo', nombre: 'Entra directo, sin elegir sucursal (solo con «Sucursal: libre»: queda en la central y la cambia arriba)' },
    ],
  },
];

const CLAVES_VALIDAS = new Set(
  CATALOGO_PERMISOS.flatMap((g) => [...g.secciones, ...g.acciones].map((p) => p.clave)),
);

/** «Ventas › Caja», para que la auditoría de un rol se lea sin conocer las claves. */
const NOMBRE_PERMISO = new Map<string, string>(
  CATALOGO_PERMISOS.flatMap((g) => [...g.secciones, ...g.acciones].map((p) => [p.clave, `${g.grupo} › ${p.nombre}`] as [string, string])),
);
const nombrePermiso = (clave: string) => NOMBRE_PERMISO.get(clave) ?? clave;

/**
 * Claves del catálogo viejo que ya no se muestran pero se siguen aceptando:
 * un rol guardado con ellas no puede volverse ineditable por una clave que
 * dejó de existir. No dan acceso a nada nuevo — solo pasan la validación.
 */
const CLAVES_LEGADAS = new Set(['ver', 'config', 'usuarios']);

/* ---------------- La raíz de confianza ---------------- */

/**
 * EL COMODÍN NO ES UN PERMISO MÁS: ES LA AUSENCIA DE LÍMITES.
 *
 * `tienePermiso` y `esJefe` (auth.guard.ts) lo aceptan ANTES de mirar nada, así
 * que además de todas las claves del catálogo da el cruce de sucursales. Por eso
 * no se puede pedir por API ni siquiera teniendo `sistema.usuarios`: existe
 * solo en el rol que planta la semilla.
 */
const COMODIN = '*';

/** Fijar el descuento a mano de un usuario (0147): llave fuera del catálogo, solo el superadmin. */
const PERMISO_DESCUENTO_MANUAL = 'usuarios.descuento_manual';
const textoDescuento = (n: number) => (n > 0 ? `Hasta ${n.toLocaleString('es-AR')} %` : 'No puede');
/** 0..100 con medio punto; ausente = no se toca. */
/**
 * «HACE LOS DEPÓSITOS» (0263): la da quien maneja el Cash Flow, porque lo que
 * deposita esa persona sale de la caja central. Por usuario y no por rol: dada
 * por rol entraban todos los de ese puesto (17/12/2026, pedido de Lucas).
 */
function exigirDaDepositos(sesion?: Sesion) {
  if (!(sesion?.permisos ?? []).some((p) => p === COMODIN || p === PERMISO_CASHFLOW)) {
    throw new ForbiddenException('Quién hace los depósitos lo marca quien maneja el Cash Flow.');
  }
}

function topeDescuento(v: unknown, sesion?: Sesion): number | undefined {
  if (v == null || v === '') return undefined;
  const n = Math.round(Number(v) * 2) / 2;
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new BadRequestException('El tope de descuento a mano va de 0 a 100 %.');
  if (!(sesion?.permisos ?? []).some((p) => p === COMODIN || p === PERMISO_DESCUENTO_MANUAL)) {
    throw new ForbiddenException('El descuento a mano de un usuario lo fija el dueño.');
  }
  return n;
}

/**
 * Largo mínimo de contraseña: CUATRO, o sea que puede ser un PIN.
 *
 * Estuvo en 8 entre el 14/8 y el 16/9. Vuelve a 4 por decisión del dueño y por
 * el uso real: la contraseña se tipea de parado, en el mostrador, con un
 * cliente esperando y varias veces por turno — el mismo motivo por el que el
 * PIN del relevo de caja (0088) nació corto.
 *
 * LO QUE ESO CUESTA, dicho sin vueltas: cuatro dígitos son 10.000
 * combinaciones. La defensa deja de estar en el largo y pasa a estar ENTERA en
 * el freno de intentos (`freno-login.ts`), que por eso se endureció en el mismo
 * cambio: la espera crece en cada tanda de fallos. Las dos piezas van juntas —
 * bajar esto sin aquello deja el login abierto a fuerza bruta.
 *
 * Lo que el freno NO cubre, y queda dicho acá: si alguna vez se filtrara la
 * base, un PIN de 4 dígitos contra scrypt cae en minutos. Para una cuenta que
 * puede TODO conviene igual una contraseña larga — el sistema ya no la exige.
 *
 * Rige solo para contraseñas NUEVAS: las guardadas de antes siguen entrando,
 * así que bajarlo no deja a nadie afuera ni obliga a nadie a cambiar la suya.
 */
const MIN_PASSWORD = 4;

/** ¿Esta sesión ES el dueño del sistema? (el único que puede repartir mando) */
const esSuperadmin = (sesion?: Sesion) => (sesion?.permisos ?? []).includes(COMODIN);

/**
 * ¿Este ROL es de mando? Se mira por sus PERMISOS y no solo por la clave
 * 'superadmin': el poder está en el comodín, y preguntar por el nombre dejaría
 * pasar cualquier rol que lo tuviera guardado de antes.
 */
const rolDeMando = (rol?: { clave?: string; permisos?: any }) =>
  rol?.clave === 'superadmin' || (Array.isArray(rol?.permisos) && rol.permisos.includes(COMODIN));

/* ---------------- Contraseñas (scrypt, sin dependencias) ---------------- */

export function hashPassword(pw: string): string {
  const salt = randomBytes(16).toString('hex');
  return `s2:${salt}:${scryptSync(pw, salt, 64).toString('hex')}`;
}

export function verificarPassword(pw: string, hash: string): boolean {
  const [v, salt, h] = (hash || '').split(':');
  if (v !== 's2' || !salt || !h) return false;
  const calc = scryptSync(pw, salt, 64);
  const guardado = Buffer.from(h, 'hex');
  return calc.length === guardado.length && timingSafeEqual(calc, guardado);
}

/**
 * LA FIRMA EN LA CAJA: el relevo con su PIN (0088) y el cierre con la
 * contraseña con la que entra al sistema (0229, decisión del dueño). Freno en
 * memoria y POR USUARIO, compartido por las dos: 5 fallos seguidos la bloquean
 * 5 minutos. Una clave corta sin freno se adivina probando, y el que prueba ya
 * tiene una sesión abierta adelante. 403 y NO 401: para el ERP un 401 es «la
 * sesión venció» y echaría al login a quien está trabajando bien.
 */
const fallosFirma = new Map<number, { n: number; hasta: number }>();
export function exigirFirma(u: { id: number; pinHash: string; passwordHash: string }, clave: unknown, con: 'pin' | 'contraseña') {
  const que = con === 'pin' ? 'el PIN' : 'la contraseña';
  const f = fallosFirma.get(u.id);
  if (f && f.hasta > Date.now()) {
    throw new ForbiddenException(`Demasiados intentos fallidos: ${que} queda bloqueado unos minutos.`);
  }
  if (!verificarPassword(String(clave ?? ''), con === 'pin' ? u.pinHash : u.passwordHash)) {
    const n = (f && f.hasta === 0 ? f.n : 0) + 1;
    fallosFirma.set(u.id, { n, hasta: n >= 5 ? Date.now() + 5 * 60_000 : 0 });
    throw new ForbiddenException(con === 'pin' ? 'PIN incorrecto.' : 'Contraseña incorrecta.');
  }
  fallosFirma.delete(u.id);
}

/** Usuario sin secretos, con su rol resuelto: lo que viaja al frontend. */
function publico(u: any, r: any) {
  return {
    id: u.id, nombre: u.nombre, activo: u.activo, rolId: u.rolId,
    rolClave: r?.clave ?? '', rolNombre: r?.nombre ?? '',
    permisos: r?.permisos ?? [],
    tienePassword: !!u.passwordHash,
    /* El relevo de caja (0088): la marca y si YA tiene PIN — el PIN mismo
     * jamás viaja, ni siquiera hasheado. */
    relevoCaja: !!u.relevoCaja,
    tienePin: !!u.pinHash,
    /** Sucursales en las que puede entrar (0105). Vacía = todas. */
    sucursales: Array.isArray(u.sucursales) ? u.sucursales : [],
    /** Descuento a mano (0147): hasta cuánto %. 0 = no puede. */
    descuentoManualMax: Number(u.descuentoManualMax) || 0,
    /** Hace los depósitos a proveedores (0263): de la persona, no del rol. */
    haceDepositos: !!u.haceDepositos,
    /** Entra en cualquier sucursal y cambia desde el encabezado (0224). */
    cruzaSucursales: rolCruzaSucursales(r),
  };
}

const NOMBRE_MODO_SUCURSAL: Record<string, string> = {
  usuario: 'Las de cada usuario', libre: 'Libre (cualquiera, cambia desde el encabezado)', ninguna: 'No trabaja en una sucursal',
};

/** El PIN del relevo: corto a propósito (se tipea con un cliente esperando),
 *  y por eso con freno de intentos en `verificarRelevo`. */
const PIN_VALIDO = /^\d{4,6}$/;

/**
 * RESUELVE QUIÉN FIRMA UNA OPERACIÓN DE CAJA (0088) — compartido por ventas,
 * caja y cobranzas. `operadorId` es el relevo elegido en el POS; si no viene o
 * es el mismo de la sesión, firma la sesión. Si viene, tiene que ser un
 * usuario ACTIVO y HABILITADO como relevo — sin eso, el campo sería una forma
 * de firmar con el nombre de cualquiera, que es exactamente lo que el
 * AutorInterceptor vino a cerrar.
 */
export async function resolverOperador(
  db: Database,
  operadorId: unknown,
  sesionUsuarioId: number | null | undefined,
): Promise<number | null> {
  const id = Number(operadorId) || 0;
  const propio = Number(sesionUsuarioId) || null;
  if (!id || id === propio) return propio;
  const [u] = await db.select().from(usuarios).where(eq(usuarios.id, id)).limit(1);
  if (!u || !u.activo || !u.relevoCaja) {
    throw new BadRequestException('El operador del relevo no está habilitado para relevar en caja.');
  }
  return id;
}

@Injectable()
export class UsuariosService {
  constructor(
    @Inject(DRIZZLE) private readonly db: Database,
    private readonly sesiones: SesionesService,
    private readonly freno: FrenoLogin,
    /** El rastro de los relevos de caja (0088) va a la auditoría general. */
    private readonly audit: AuditoriaService,
  ) {}

  /* ---------------- Roles ---------------- */

  async listRoles() {
    const [rs, us] = await Promise.all([
      this.db.select().from(roles).orderBy(roles.id),
      this.db.select().from(usuarios),
    ]);
    return rs.map((r) => ({ ...r, usuarios: us.filter((u) => u.rolId === r.id).length }));
  }

  /**
   * El catálogo para la pantalla de roles, con los de fábrica MARCADOS.
   *
   * La marca existe para que la pantalla no mienta: esas claves las tiene todo
   * el mundo (ver `permisos-base.ts`), así que mostrarlas destildadas haría
   * pensar que están apagadas — y a quien las tildara "para arreglarlo" le
   * guardaría en la base algo que ya rige solo.
   */
  catalogoPermisos() {
    const deFabrica = (p: { clave: string }) =>
      (PERMISOS_BASE.includes(p.clave) ? { ...p, base: true } : p);
    return CATALOGO_PERMISOS.map((g) => ({
      ...g,
      secciones: g.secciones.map(deFabrica),
      acciones: g.acciones.map(deFabrica),
    }));
  }

  /**
   * Las DOS reglas de repartir permisos, en un solo lugar.
   *
   * 1. EL COMODÍN NO SE PIDE. Antes la lista de "claves raras" empezaba con
   *    `p !== '*'` para que el rol superadmin sobreviviera a un guardado — pero
   *    como es la misma función para crear que para editar, eso alcanzaba para
   *    pedir `'*'` en un rol nuevo y después asignárselo: superadmin en dos
   *    llamadas. El rol superadmin no necesita la excepción, porque editarlo ya
   *    está prohibido por su clave.
   *
   * 2. NO SE OTORGA LO QUE NO SE TIENE. Sin esto, cerrar el comodín se esquiva
   *    armando el rol permiso por permiso: quien administra usuarios se queda
   *    igual con `precio_manual`, `diferencias` y `gastos_pagar_proveedor` —
   *    todo lo que mueve plata, sin ser superadmin. El superadmin queda exento
   *    porque los tiene todos por definición.
   *
   * Las CLAVES_LEGADAS quedan fuera de la regla 2 a propósito: no dan acceso a
   * nada, y exigirlas rompería la edición de un rol viejo que las tenga
   * guardadas si quien edita no las tiene.
   */
  private validarPermisos(permisos: any, sesion?: Sesion): string[] {
    if (!Array.isArray(permisos)) throw new BadRequestException('Permisos inválidos.');
    const limpios = [...new Set(permisos.map((p) => String(p)))];

    if (limpios.includes(COMODIN)) {
      throw new BadRequestException('El comodín de superadmin no se asigna desde acá.');
    }
    const raros = limpios.filter((p) => !CLAVES_VALIDAS.has(p) && !CLAVES_LEGADAS.has(p));
    if (raros.length) throw new BadRequestException(`Permisos desconocidos: ${raros.join(', ')}.`);

    if (!esSuperadmin(sesion)) {
      const propios = new Set(sesion?.permisos ?? []);
      const deMas = limpios.filter((p) => !CLAVES_LEGADAS.has(p) && !propios.has(p));
      if (deMas.length) {
        throw new BadRequestException(
          `No podés otorgar permisos que vos no tenés: ${deMas.join(', ')}.`,
        );
      }
    }
    return limpios;
  }

  /**
   * LA MISMA REGLA, POR LA PUERTA DE AL LADO.
   *
   * Cerrar el comodín y proteger al superadmin no alcanza si asignar un rol que
   * YA EXISTE no pasa por ningún control: quien administra usuarios se creaba
   * uno con el rol Administrador —o se cambiaba el suyo— y entraba con
   * `precio_manual`, `diferencias` y `gastos_pagar_proveedor` puestos. El rol es
   * un paquete de permisos, así que asignarlo ES otorgarlos, y le corresponde
   * exactamente el mismo límite: no se da lo que no se tiene.
   *
   * El superadmin queda exento, como en `validarPermisos`.
   */
  /**
   * CÓMO ENTRA A LAS SUCURSALES (0224), validado. «Libre» es poder pararse en
   * cualquier sucursal: como un permiso, no lo da quien no lo tiene.
   */
  private validarModoSucursal(modo: unknown, sesion?: Sesion): (typeof MODOS_SUCURSAL)[number] {
    if (!(MODOS_SUCURSAL as readonly unknown[]).includes(modo)) throw new BadRequestException('Elegí cómo entra a las sucursales.');
    if (modo === 'libre' && !sesion?.cruzaSucursales) {
      throw new ForbiddenException('No podés dar «Libre»: tu usuario no entra en cualquier sucursal.');
    }
    return modo as (typeof MODOS_SUCURSAL)[number];
  }

  private exigirPuedeAsignarRol(rol: any, sesion?: Sesion) {
    if (rolDeMando(rol) && !esSuperadmin(sesion)) {
      throw new ForbiddenException('Solo el superadmin puede nombrar a otro superadmin.');
    }
    if (esSuperadmin(sesion)) return;
    if (rol?.modoSucursal === 'libre' && !sesion?.cruzaSucursales) {
      throw new ForbiddenException(`No podés asignar el rol "${rol.nombre}": entra en cualquier sucursal y tu usuario no.`);
    }
    const propios = new Set(sesion?.permisos ?? []);
    const deMas = (rol?.permisos ?? []).filter((p: string) => !CLAVES_LEGADAS.has(p) && !propios.has(p));
    if (deMas.length) {
      throw new ForbiddenException(
        `No podés asignar el rol "${rol.nombre}": incluye permisos que vos no tenés (${deMas.join(', ')}).`,
      );
    }
  }

  async crearRol(o: any, sesion?: Sesion) {
    const nombre = (o?.nombre ?? '').trim();
    if (!nombre) throw new BadRequestException('Poné el nombre del rol.');
    const clave = nombre.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '')
      .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (!clave) throw new BadRequestException('El nombre no genera una clave válida.');
    const [ya] = await this.db.select().from(roles).where(eq(roles.clave, clave)).limit(1);
    if (ya) throw new BadRequestException(`Ya existe un rol con la clave "${clave}".`);
    const permisos = this.validarPermisos(o?.permisos ?? ['ver'], sesion);
    const modoSucursal = this.validarModoSucursal(o?.modoSucursal ?? 'usuario', sesion);
    const r = await this.db.transaction(async (tx) => {
      const [nuevo] = await tx.insert(roles).values({
        clave, nombre, descripcion: (o?.descripcion ?? '').trim(), permisos, esSistema: false, modoSucursal,
      }).returning();
      const base = { entidad: 'rol', entidadId: nuevo.id, ambito: 'Roles y permisos', detalle: nombre, usuarioId: sesion?.usuarioId ?? null };
      await this.audit.registrar([
        { ...base, campo: 'Rol creado', despues: nombre },
        { ...base, campo: 'Sucursales', despues: NOMBRE_MODO_SUCURSAL[modoSucursal] },
        ...permisos.map((p) => ({ ...base, campo: 'Permiso dado', despues: nombrePermiso(p) })),
      ], tx);
      return nuevo;
    });
    return { ok: true, id: r.id };
  }

  async editarRol(id: number, o: any, sesion?: Sesion) {
    const [r] = await this.db.select().from(roles).where(eq(roles.id, id)).limit(1);
    if (!r) throw new NotFoundException('Rol inexistente.');
    // Por PERMISOS y no solo por la clave: el mando está en el comodín.
    if (rolDeMando(r)) throw new BadRequestException('El superadmin maneja todo: no se edita.');
    const patch: any = {};
    if (o?.nombre != null) {
      const n = String(o.nombre).trim();
      if (!n) throw new BadRequestException('El nombre no puede quedar vacío.');
      patch.nombre = n;
    }
    if (o?.descripcion != null) patch.descripcion = String(o.descripcion).trim();
    if (o?.permisos != null) patch.permisos = this.validarPermisos(o.permisos, sesion);
    if (o?.modoSucursal != null && o.modoSucursal !== r.modoSucursal) patch.modoSucursal = this.validarModoSucursal(o.modoSucursal, sesion);
    if (!Object.keys(patch).length) return { ok: true };
    /* Repartir permisos es la llave de todas las demás: cada uno que entra o sale queda firmado. */
    const base = { entidad: 'rol', entidadId: id, ambito: 'Roles y permisos', detalle: patch.nombre ?? r.nombre, usuarioId: sesion?.usuarioId ?? null };
    const cambios = this.audit.diferencias(base,
      { nombre: r.nombre, descripcion: r.descripcion ?? '', sucursales: NOMBRE_MODO_SUCURSAL[r.modoSucursal] },
      { nombre: patch.nombre ?? r.nombre, descripcion: patch.descripcion ?? r.descripcion ?? '', sucursales: NOMBRE_MODO_SUCURSAL[patch.modoSucursal ?? r.modoSucursal] },
      { nombre: 'Nombre', descripcion: 'Descripción', sucursales: 'Sucursales' });
    if (patch.permisos) {
      const antes = new Set<string>(r.permisos ?? []);
      const despues = new Set<string>(patch.permisos);
      for (const p of despues) if (!antes.has(p)) cambios.push({ ...base, campo: 'Permiso dado', despues: nombrePermiso(p) });
      for (const p of antes) if (!despues.has(p)) cambios.push({ ...base, campo: 'Permiso quitado', antes: nombrePermiso(p) });
    }
    await this.db.transaction(async (tx) => {
      await tx.update(roles).set(patch).where(eq(roles.id, id));
      await this.audit.registrar(cambios, tx);
    });
    return { ok: true };
  }

  async borrarRol(id: number, sesion?: Sesion) {
    const [r] = await this.db.select().from(roles).where(eq(roles.id, id)).limit(1);
    if (!r) throw new NotFoundException('Rol inexistente.');
    if (r.esSistema) throw new BadRequestException('Los roles del sistema no se borran.');
    const usados = await this.db.select().from(usuarios).where(eq(usuarios.rolId, id)).limit(1);
    if (usados.length) throw new BadRequestException('Hay usuarios con ese rol: reasignalos primero.');
    await this.db.transaction(async (tx) => {
      await tx.delete(roles).where(eq(roles.id, id));
      await this.audit.registrar([{
        entidad: 'rol', entidadId: id, ambito: 'Roles y permisos', detalle: r.nombre, campo: 'Rol borrado', antes: r.nombre, usuarioId: sesion?.usuarioId ?? null,
      }], tx);
    });
    return { ok: true };
  }

  /* ---------------- Usuarios ---------------- */

  async listUsuarios() {
    const [us, rs, emp] = await Promise.all([
      this.db.select().from(usuarios).orderBy(usuarios.id),
      this.db.select().from(roles),
      this.db.select({ usuarioId: personal.usuarioId }).from(personal).where(eq(personal.activo, true)),
    ]);
    const rolDe = new Map(rs.map((r) => [r.id, r]));
    /* Es empleado (0221): aparece para elegir en los adelantos de sueldo. */
    const empleados = new Set(emp.map((e) => e.usuarioId));
    return us.map((u) => ({ ...publico(u, rolDe.get(u.rolId)), esEmpleado: empleados.has(u.id) }));
  }

  async crearUsuario(o: any, sesion?: Sesion) {
    const nombre = (o?.nombre ?? '').trim();
    if (!nombre) throw new BadRequestException('Poné el nombre del usuario.');
    const [r] = await this.db.select().from(roles).where(eq(roles.id, Number(o?.rolId))).limit(1);
    if (!r) throw new BadRequestException('Elegí un rol válido.');
    /*
     * La tercera puerta al mismo lugar: cerrar el comodín y la edición del
     * superadmin no sirve de nada si se puede dar de alta un usuario NUEVO con
     * un rol más fuerte y entrar con él. Además, con dos superadmins activos
     * `esUltimoSuperadmin` deja de proteger al original.
     */
    this.exigirPuedeAsignarRol(r, sesion);
    const password = String(o?.password ?? '');
    if (password.length < MIN_PASSWORD) {
      throw new BadRequestException(`La contraseña necesita al menos ${MIN_PASSWORD} caracteres.`);
    }
    // El relevo de caja también puede nacer con el alta (0088): mismas reglas
    // que la edición — la marca no existe sin PIN.
    const pin = String(o?.pin ?? '');
    if (pin && !PIN_VALIDO.test(pin)) {
      throw new BadRequestException('El PIN del relevo son 4 a 6 dígitos.');
    }
    const relevoCaja = !!o?.relevoCaja;
    if (relevoCaja && !pin) {
      throw new BadRequestException('Para habilitarlo como relevo de caja definile un PIN.');
    }
    const suc = o?.sucursales != null ? await this.sucursalesValidas(o.sucursales) : [];
    const locales = await this.nombresDeSucursales(suc);
    /* Por defecto 0: sin descuento a mano (0147). Darle uno es del dueño. */
    const descuentoManualMax = Number(o?.descuentoManualMax) > 0 ? topeDescuento(o.descuentoManualMax, sesion)! : 0;
    const haceDepositos = !!o?.haceDepositos;
    if (haceDepositos) exigirDaDepositos(sesion);
    const u = await this.db.transaction(async (tx) => {
      const [nuevo] = await tx.insert(usuarios).values({
        nombre, rolId: r.id, passwordHash: hashPassword(password), activo: o?.activo !== false,
        relevoCaja, pinHash: pin ? hashPassword(pin) : '', sucursales: suc, descuentoManualMax, haceDepositos,
      }).returning();
      if (o?.esEmpleado) await marcarEmpleado(tx, nuevo.id, true);
      await this.audit.registrar([{
        entidad: 'usuario', entidadId: nuevo.id, ambito: 'Usuarios', detalle: nombre, campo: 'Usuario creado',
        despues: `Rol ${r.nombre} · ${locales}${relevoCaja ? ' · relevo de caja' : ''}${descuentoManualMax ? ` · descuento a mano ${textoDescuento(descuentoManualMax).toLowerCase()}` : ''}${haceDepositos ? ' · hace los depósitos' : ''}${o?.esEmpleado ? ' · empleado' : ''}${nuevo.activo ? '' : ' · inactivo'}`,
        usuarioId: sesion?.usuarioId ?? null,
      }], tx);
      return nuevo;
    });
    return { ok: true, id: u.id };
  }

  /* ---------------- Login ---------------- */

  /**
   * Entrada al sistema: usuario + contraseña + LA SUCURSAL con la que se va a
   * operar (la elección del login es el contexto de trabajo de toda la sesión).
   * Los mensajes distinguen el caso "sin contraseña definida" del "contraseña
   * incorrecta": el primero se arregla pidiéndosela al superadmin, no reintentando.
   */
  async login(o: any, userAgent = '', ip = '') {
    /*
     * Los ids se validan ANTES de consultar. `Number(undefined)` da NaN, y una
     * consulta con NaN no devuelve "no encontrado": explota en Postgres y sale
     * un 500. Entrar sin elegir la sucursal es un error del que entra, no una
     * falla del servidor — y el 500 encima no le dice qué le falta.
     */
    const usuarioId = Number(o?.usuarioId);
    if (!Number.isInteger(usuarioId) || usuarioId <= 0) {
      throw new UnauthorizedException('Elegí un usuario válido.');
    }

    /*
     * LA SUCURSAL LA PONE EL EQUIPO, NO LA PERSONA (0081).
     *
     * Si este navegador está registrado como una terminal, la sucursal sale de
     * ahí y **lo que venga en el body se ignora**. Ese es todo el punto: la
     * cajera dejaba de elegir mal porque deja de elegir. El desplegable venía
     * precargado con la primera sucursal de la lista, así que la que no lo
     * tocaba entraba en la Distribuidora sin haber decidido nada — y eso no lo
     * detecta ni el cierre de caja (ver el comentario de `terminales` en el
     * schema).
     *
     * Se ignora también para el jefe, a propósito: él cruza sucursales con el
     * selector del encabezado (`POST /auth/sucursal`), que ya existe y deja
     * rastro en la sesión. Tener dos caminos para lo mismo sería tener uno que
     * nadie mira.
     *
     * Sin terminal registrada, todo sigue como antes: la sucursal viene del
     * body y es obligatoria.
     */
    const terminal = await terminalPorToken(this.db, o?.terminalToken);
    /* La validación dura de la sucursal se corrió DESPUÉS de verificar la
     * contraseña (26/8): el superadmin puede omitirla, y saber si este usuario
     * lo es recién se puede —sin regalarle el dato a cualquiera— con el login
     * ya aceptado. Acá solo se parsea; con NaN no se consulta nada. */
    let sucursalId = terminal ? terminal.sucursalId : Number(o?.sucursalId);
    // El freno va ANTES de mirar la contraseña: es lo que evita que se puedan
    // probar las 10.000 claves de 4 dígitos.
    this.freno.revisar(usuarioId, ip);

    const [u] = await this.db.select().from(usuarios).where(eq(usuarios.id, usuarioId)).limit(1);
    if (!u) {
      // Cuenta como fallo: si no, probar ids inexistentes sería gratis y serviría
      // para averiguar qué ids existen.
      this.freno.fallo(usuarioId, ip);
      throw new UnauthorizedException('Elegí un usuario válido.');
    }
    /*
     * Estas dos ramas también GASTAN INTENTO. Antes salían sin llamar a
     * `fallo()`, así que se podían consultar infinitas veces sin costo: era un
     * canal gratis para sondear el estado de cada cuenta. Los mensajes siguen
     * siendo claros a propósito —el desplegable del login ya muestra quién es
     * quién, así que el nombre no es el secreto— pero preguntar cuesta lo mismo
     * que cualquier otro intento.
     */
    if (!u.activo) {
      this.freno.fallo(usuarioId, ip);
      throw new UnauthorizedException('Ese usuario está desactivado — hablá con el superadmin.');
    }
    if (!u.passwordHash) {
      this.freno.fallo(usuarioId, ip);
      throw new UnauthorizedException(`${u.nombre} no tiene contraseña definida — el superadmin se la asigna desde Gerencia.`);
    }
    if (!verificarPassword(String(o?.password ?? ''), u.passwordHash)) {
      this.freno.fallo(usuarioId, ip);
      throw new UnauthorizedException('Contraseña incorrecta.');
    }
    this.freno.exito(usuarioId, ip);
    const [r] = await this.db.select().from(roles).where(eq(roles.id, u.rolId)).limit(1);

    /*
     * EL SUPERADMIN ENTRA SIN ELEGIR SUCURSAL (26/8, pedido del dueño): opera
     * sobre todo el negocio desde cualquier máquina, así que obligarlo a
     * declarar un local era una pregunta sin respuesta correcta. Si la omite,
     * queda parado en LA CENTRAL (la primera sucursal) y la cambia cuando
     * quiera con el selector del encabezado, que deja rastro en la sesión.
     *
     * Para cualquier otro rol la sucursal sigue siendo obligatoria — es su
     * contexto de trabajo y de arqueo. Y en un equipo registrado la terminal
     * manda para todos, superadmin incluido (0081): ahí tampoco hay pregunta.
     */
    /*
     * EL PUESTO QUE TRABAJA FUERA DE LAS SUCURSALES (0098) NO ELIGE NINGUNA.
     *
     * La cafetería no está adentro de un local: habla CON los locales. Pedirle
     * que declare uno al entrar era pedirle que invente un dato, y ese dato
     * después se colaba en lo que graba y en lo que ve.
     *
     * LO DECIDE EL ROL, NO LA PANTALLA: lo que venga en el body se descarta,
     * incluso lo que ponga una terminal registrada. Un candado que se abre
     * mandando un número distinto desde afuera no es un candado.
     *
     * La fila de la sesión necesita igual una clave foránea y se para en la
     * primera sucursal, pero ese número queda marcado como lo que es: el
     * `sinSucursal` de la sesión hace que `sucursalDeOperacion` y
     * `soloSuSucursal` corten antes de mirarlo, y abajo se devuelve
     * `sucursal: null` para que el encabezado tampoco lo muestre.
     */
    const sinSucursal = r?.modoSucursal === 'ninguna';
    if (sinSucursal) {
      const [primera] = await this.db.select().from(sucursales).where(eq(sucursales.activa, true)).orderBy(sucursales.id).limit(1);
      if (!primera) throw new UnauthorizedException('No hay sucursales cargadas.');
      sucursalId = primera.id;
    } else if (!Number.isInteger(sucursalId) || sucursalId <= 0) {
      const esSuper = r?.clave === 'superadmin' || (Array.isArray(r?.permisos) && (r.permisos as string[]).includes('*'));
      /* «Entra directo» (11/12/2026): un rol libre con esa acción entra como el superadmin, parado en la central. */
      const directo = rolCruzaSucursales(r) && Array.isArray(r?.permisos) && (r.permisos as string[]).includes('login_directo');
      if (!esSuper && !directo) throw new UnauthorizedException('Elegí la sucursal con la que vas a operar.');
      const [central] = await this.db.select().from(sucursales).where(eq(sucursales.activa, true)).orderBy(sucursales.id).limit(1);
      if (!central) throw new UnauthorizedException('No hay sucursales cargadas.');
      sucursalId = central.id;
    }

    const [suc] = await this.db.select().from(sucursales).where(eq(sucursales.id, sucursalId)).limit(1);
    if (!suc) throw new UnauthorizedException('Elegí la sucursal con la que vas a operar.');
    /* Un local que cerró (0143) no abre: ni elegido ni por un equipo registrado. */
    if (!suc.activa) throw new UnauthorizedException(`${suc.nombre} está desactivada (el local cerró): entrá en otra sucursal.`);

    /*
     * CADA UNO ENTRA EN LAS SUYAS (0105). La sucursal se elegía libre: el
     * fraccionador entraba como el Depósito para despachar y como la sucursal
     * que pedía para recibir, y todos los candados "solo tu sucursal" quedaban
     * en lo que eligiera. Vale también con terminal registrada: un equipo de
     * una sucursal ajena no le abre la puerta. Lista vacía = todas; la
     * administración cruza igual. El puesto sin sucursal no elige ninguna.
     */
    const permitidas: number[] = Array.isArray(u.sucursales) ? u.sucursales : [];
    if (!sinSucursal && permitidas.length && !rolCruzaSucursales(r) && !permitidas.includes(suc.id)) {
      const nombres = await this.db.select({ nombre: sucursales.nombre }).from(sucursales)
        .where(and(inArray(sucursales.id, permitidas), eq(sucursales.activa, true))).orderBy(sucursales.id);
      if (!nombres.length) {
        throw new UnauthorizedException(`${u.nombre} trabajaba solo en sucursales que ya están desactivadas: pedile a gerencia que le asigne otra.`);
      }
      throw new UnauthorizedException(
        `${u.nombre} no trabaja en ${suc.nombre}: entrá en ${nombres.map((x) => x.nombre).join(' o ')}.`,
      );
    }

    /*
     * ACÁ NACE LA CREDENCIAL. Antes esto devolvía el usuario y terminaba: el
     * frontend lo guardaba y la API no volvía a preguntar nada nunca más. El
     * token es lo que hace que el resto de las 224 llamadas puedan verificarse.
     *
     * La SUCURSAL se guarda con la sesión, no viaja en cada request: es el
     * contexto de trabajo de todo el turno, y del lado del servidor deja de
     * poder cambiarse editando un número.
     */
    /*
     * SESIÓN RECORDADA (0210; 10/11/2026 para todos los roles, pedido del
     * dueño): quien entra desde la app instalada (el ERP lo avisa con
     * `recordar`) no vuelve a poner la contraseña por 15 días fijos, en vez de
     * 12 h de inactividad. Nunca en una terminal registrada: esa es la PC del
     * mostrador, y ahí el que abre a la mañana entraría como el último que la usó.
     */
    const recordada = o?.recordar === true && !terminal;
    const { token, expiraEn } = await this.sesiones.crear(u.id, suc.id, userAgent, recordada ? HORAS_VIDA_RECORDADA : undefined);
    // Barrido oportunista de las vencidas: pasa una vez por login, que es
    // exactamente la frecuencia que este sistema necesita. Un cron para esto
    // sería una pieza más que mantener.
    await this.sesiones.limpiarVencidas();
    /* Recién acá, con el login YA aceptado: si se marcara antes, el `ultimoUso`
     * de la terminal contaría también los intentos fallidos y dejaría de servir
     * para lo que sirve — reconocer qué equipos están realmente en uso. */
    if (terminal) {
      await marcarUsoTerminal(this.db, terminal.id, userAgent);
      /* En la PC de la caja con otro usuario y el turno abierto: cambio de cajero (0229). */
      if (!sinSucursal) await cambioDeCajeroAlEntrar(this.db, { usuarioId: u.id, rol: r, sucursalId: suc.id, terminalId: terminal.id });
    }

    return {
      ok: true,
      token,
      /* Los MISMOS permisos que va a devolver `/auth/yo` en la próxima carga:
       * los del rol más los de fábrica (`permisos-base.ts`). Sin esto el
       * login devolvía menos claves que el refresco siguiente, y la sesión
       * recién abierta se comportaba distinto que al minuto. */
      usuario: { ...publico(u, r), permisos: conDepositos(conSueldos(conPermisosBase(r?.permisos, r?.clave ?? ''), await tieneSueldos(this.db, u.id)), !!u.haceDepositos) },
      /* `null` para el puesto sin sucursal: el encabezado no muestra ninguna y
       * el contexto del frontend nace vacío, que es la verdad. */
      sucursal: sinSucursal ? null : { id: suc.id, nombre: suc.nombre },
      /* Para que el POS pueda mostrar "Caja 2" en el encabezado sin volver a
       * preguntar quién es este equipo. */
      terminal: terminal ? { id: terminal.id, nombre: terminal.nombre } : null,
      /* Para que el ERP guarde la copia del navegador por el mismo plazo. */
      recordadaHasta: recordada ? expiraEn.toISOString() : null,
    };
  }

  /**
   * Lo mínimo para poder ELEGIR en la pantalla de login, y nada más.
   *
   * Es público por necesidad —todavía no hay sesión— así que devuelve lo justo:
   * `GET /usuarios` completo expondría los permisos de cada rol y quién es
   * superadmin a cualquiera que abra la URL.
   */
  /** Una sucursal por id, para validar el cambio de sucursal de la sesión. */
  async sucursalPorId(id: number) {
    const [s] = await this.db.select({ id: sucursales.id, nombre: sucursales.nombre })
      .from(sucursales).where(and(eq(sucursales.id, id), eq(sucursales.activa, true))).limit(1);
    return s ?? null;
  }

  async opcionesLogin() {
    const [us, ss] = await Promise.all([
      // Ni el hash ni si LO TIENE: `tienePassword` viajaba en este endpoint
      // público y la pantalla de login no lo usa (el único que lo muestra es
      // Gerencia, que va con permiso). Decirle a cualquiera desde internet qué
      // cuentas están sin contraseña es regalar la lista de por dónde empezar.
      /* `pideSucursal` es lo único que se suma (0098): la pantalla tiene que
       * saber si al elegir esta persona corresponde mostrar el desplegable de
       * sucursal o no. No dice qué rol es ni qué puede hacer, y el desplegable
       * de usuarios ya muestra los nombres — el servidor valida igual. */
      this.db.select({
        id: usuarios.id,
        nombre: usuarios.nombre,
        pideSucursal: sql<boolean>`${roles.modoSucursal} <> 'ninguna'`,
        /* «Entra directo» (11/12/2026, pedido del dueño): el login no le muestra
         * el cuadro de sucursal. Es lo mismo que el servidor acepta abajo: rol
         * libre con la acción, o el comodín. */
        eligeSucursal: sql<boolean>`not ((${roles.modoSucursal} = 'libre' and ${roles.permisos} ? 'login_directo') or ${roles.permisos} ? '*')`,
        /* Las sucursales en las que puede entrar (0105), para que el
         * desplegable no ofrezca las ajenas. Vacía = todas. Es la misma
         * información que el desplegable ya muestra, filtrada: no dice rol. */
        sucursales: sql<number[]>`case when ${roles.modoSucursal} = 'libre' or ${roles.permisos} ? '*' then '[]'::jsonb else ${usuarios.sucursales} end`,
      })
        .from(usuarios)
        .innerJoin(roles, eq(roles.id, usuarios.rolId))
        .where(eq(usuarios.activo, true)).orderBy(usuarios.nombre),
      // Solo las activas (0143): un local cerrado no se ofrece para entrar.
      this.db.select({ id: sucursales.id, nombre: sucursales.nombre }).from(sucursales).where(eq(sucursales.activa, true)).orderBy(sucursales.id),
    ]);
    return { usuarios: us, sucursales: ss };
  }

  /** Nunca puede quedar el sistema sin UN superadmin activo: sería quedarse afuera. */
  private async esUltimoSuperadmin(u: any, r: any) {
    if (r?.clave !== 'superadmin') return false;
    const otros = await this.db.select({ id: usuarios.id }).from(usuarios)
      .innerJoin(roles, eq(roles.id, usuarios.rolId))
      .where(and(eq(roles.clave, 'superadmin'), eq(usuarios.activo, true), ne(usuarios.id, u.id)));
    return otros.length === 0;
  }

  /* ---------------- Relevo de caja (0088) ---------------- */

  /** Los usuarios que pueden tomar la caja: activos, con la marca y con PIN. */
  async listRelevos() {
    const us = await this.db.select().from(usuarios)
      .where(and(eq(usuarios.activo, true), eq(usuarios.relevoCaja, true)))
      .orderBy(usuarios.nombre);
    return us.filter((u) => !!u.pinHash).map((u) => ({ id: u.id, nombre: u.nombre }));
  }

  /**
   * EL RELEVO ENTRA: verifica el PIN y deja el rastro en la auditoría. La
   * sesión no cambia — de acá en más el POS firma las operaciones con el
   * `operadorId` que cada endpoint valida con `resolverOperador`.
   */
  async verificarRelevo(o: any, sesion?: Sesion) {
    /* `relevoId` y NO `usuarioId`: el AutorInterceptor pisa `body.usuarioId`
     * con el de la sesión en toda escritura — con ese nombre, el PIN se
     * verificaba siempre contra la cajera titular. Mismo motivo por el que
     * delegar usa `paraUsuarioId`. */
    const id = Number(o?.relevoId) || 0;
    const [u] = await this.db.select().from(usuarios).where(eq(usuarios.id, id)).limit(1);
    if (!u || !u.activo || !u.relevoCaja || !u.pinHash) {
      throw new BadRequestException('Ese usuario no está habilitado para relevar en caja.');
    }
    exigirFirma(u, o?.pin, 'pin');

    /* El relevo MISMO queda auditado: quién tomó la caja, en la sesión de
     * quién y en qué turno. El día que Gerencia › Auditoría exista, esto ya
     * está escrito. */
    const turno = Number(o?.cajaSesionId) || 0;
    await this.audit.registrar([{
      entidad: 'caja',
      entidadId: turno,
      ambito: 'Relevo de caja',
      detalle: turno ? `Turno #${turno}` : 'Sin turno abierto',
      campo: 'Quién está en la caja',
      antes: sesion?.nombre ?? '',
      despues: u.nombre,
      usuarioId: sesion?.usuarioId ?? null,
    }]);
    /* Y es un cambio de cajero del turno (0229): queda en la lista de quién estuvo en la caja. */
    if (turno) await registrarCajero(this.db, { cajaSesionId: turno, usuarioId: u.id, origen: 'relevo', sucursalId: sesion?.sucursalId ?? null });
    return { ok: true, usuario: { id: u.id, nombre: u.nombre } };
  }

  /** El titular vuelve: sin PIN (la sesión ES suya), pero con rastro igual. */
  async volverDeRelevo(o: any, sesion?: Sesion) {
    const turno = Number(o?.cajaSesionId) || 0;
    await this.audit.registrar([{
      entidad: 'caja',
      entidadId: turno,
      ambito: 'Relevo de caja',
      detalle: turno ? `Turno #${turno}` : 'Sin turno abierto',
      campo: 'Quién está en la caja',
      antes: String(o?.operadorNombre ?? '').slice(0, 120),
      despues: sesion?.nombre ?? '',
      usuarioId: sesion?.usuarioId ?? null,
    }]);
    if (turno && sesion) await registrarCajero(this.db, { cajaSesionId: turno, usuarioId: sesion.usuarioId, origen: 'relevo', sucursalId: sesion.sucursalId });
    return { ok: true };
  }

  async editarUsuario(id: number, o: any, sesion?: Sesion) {
    const [u] = await this.db.select().from(usuarios).where(eq(usuarios.id, id)).limit(1);
    if (!u) throw new NotFoundException('Usuario inexistente.');
    const [rolActual] = await this.db.select().from(roles).where(eq(roles.id, u.rolId)).limit(1);

    /*
     * AL DUEÑO NO SE LO TOCA DESDE AFUERA.
     *
     * Esta función miraba si el usuario existía y si era el último superadmin,
     * pero nunca QUIÉN estaba editando ni A QUIÉN. El bloque de contraseña no
     * tenía ninguna condición, así que con la llave de usuarios alcanzaba un
     * `PATCH /usuarios/<el dueño> {"password":"..."}` para entrar como él — y
     * el cierre de sesiones de más abajo, que está bien puesto, encima lo echaba
     * de las suyas. El comentario del encabezado decía "superadmin: no se edita,
     * no se borra": eso valía para el ROL, no para el USUARIO.
     */
    if (rolDeMando(rolActual) && !esSuperadmin(sesion)) {
      throw new ForbiddenException('Ese usuario es superadmin: solo él puede editarse.');
    }

    const patch: any = {};
    if (o?.nombre != null) {
      const n = String(o.nombre).trim();
      if (!n) throw new BadRequestException('El nombre no puede quedar vacío.');
      patch.nombre = n;
    }
    if (o?.rolId != null && Number(o.rolId) !== u.rolId) {
      const [r] = await this.db.select().from(roles).where(eq(roles.id, Number(o.rolId))).limit(1);
      if (!r) throw new BadRequestException('Elegí un rol válido.');
      // Promover a alguien es la misma llave que crearlo de cero con ese rol.
      this.exigirPuedeAsignarRol(r, sesion);
      if (await this.esUltimoSuperadmin(u, rolActual)) {
        throw new BadRequestException('Es el último superadmin activo: primero nombrá otro.');
      }
      patch.rolId = r.id;
    }
    if (o?.activo != null && !!o.activo !== u.activo) {
      if (!o.activo && await this.esUltimoSuperadmin(u, rolActual)) {
        throw new BadRequestException('Es el último superadmin activo: primero nombrá otro.');
      }
      patch.activo = !!o.activo;
    }
    if (o?.password != null && o.password !== '') {
      const pw = String(o.password);
      if (pw.length < MIN_PASSWORD) {
        throw new BadRequestException(`La contraseña necesita al menos ${MIN_PASSWORD} caracteres.`);
      }
      patch.passwordHash = hashPassword(pw);
    }
    /*
     * EL RELEVO DE CAJA (0088). El PIN es corto a propósito (4-6 dígitos: se
     * tipea con un cliente esperando) — la defensa está en el freno de
     * intentos del verificador, no en el largo. Vacío = no cambiar; la marca
     * no se puede prender sin un PIN existente o nuevo, porque un relevo sin
     * PIN sería un selector decorativo: cualquiera firma como cualquiera.
     */
    if (o?.pin != null && o.pin !== '') {
      const pin = String(o.pin);
      if (!PIN_VALIDO.test(pin)) {
        throw new BadRequestException('El PIN del relevo son 4 a 6 dígitos.');
      }
      patch.pinHash = hashPassword(pin);
    }
    if (o?.relevoCaja != null && !!o.relevoCaja !== u.relevoCaja) {
      if (o.relevoCaja && !u.pinHash && !patch.pinHash) {
        throw new BadRequestException('Para habilitarlo como relevo de caja definile un PIN.');
      }
      patch.relevoCaja = !!o.relevoCaja;
    }
    const tope = topeDescuento(o?.descuentoManualMax, sesion);
    if (tope !== undefined && tope !== (Number(u.descuentoManualMax) || 0)) patch.descuentoManualMax = tope;
    if (o?.haceDepositos != null && !!o.haceDepositos !== u.haceDepositos) {
      exigirDaDepositos(sesion);
      patch.haceDepositos = !!o.haceDepositos;
    }
    let sucursalesCambiaron = false;
    if (o?.sucursales != null) {
      const nuevas = await this.sucursalesValidas(o.sucursales);
      const antes = (Array.isArray(u.sucursales) ? u.sucursales : []).slice().sort((a: number, b: number) => a - b);
      if (JSON.stringify(nuevas) !== JSON.stringify(antes)) { patch.sucursales = nuevas; sucursalesCambiaron = true; }
    }
    /* Es empleado (0221): su fila del personal, para los adelantos de sueldo. */
    const [emp] = await this.db.select({ activo: personal.activo }).from(personal).where(eq(personal.usuarioId, id)).limit(1);
    const eraEmpleado = !!emp?.activo;
    const esEmpleado = o?.esEmpleado != null && !!o.esEmpleado !== eraEmpleado ? !!o.esEmpleado : null;
    if (Object.keys(patch).length || esEmpleado != null) {
      /* Lo que cambió, firmado. Las claves y el PIN nunca: solo que se cambiaron. */
      const base = { entidad: 'usuario', entidadId: id, ambito: 'Usuarios', detalle: patch.nombre ?? u.nombre, usuarioId: sesion?.usuarioId ?? null };
      const siNo = (v: boolean) => (v ? 'Sí' : 'No');
      const cambios = [
        ...(patch.nombre && patch.nombre !== u.nombre ? [{ ...base, campo: 'Nombre', antes: u.nombre, despues: patch.nombre }] : []),
        ...(patch.rolId ? [{ ...base, campo: 'Rol', antes: rolActual?.nombre ?? '', despues: (await this.db.select({ n: roles.nombre }).from(roles).where(eq(roles.id, patch.rolId)))[0]?.n ?? '' }] : []),
        ...(patch.activo != null ? [{ ...base, campo: 'Activo', antes: siNo(u.activo), despues: siNo(patch.activo) }] : []),
        ...(patch.passwordHash ? [{ ...base, campo: 'Contraseña', despues: 'Cambiada' }] : []),
        ...(patch.pinHash ? [{ ...base, campo: 'PIN de relevo', despues: u.pinHash ? 'Cambiado' : 'Definido' }] : []),
        ...(patch.relevoCaja != null ? [{ ...base, campo: 'Relevo de caja', antes: siNo(u.relevoCaja), despues: siNo(patch.relevoCaja) }] : []),
        ...(patch.haceDepositos != null ? [{ ...base, campo: 'Hace los depósitos', antes: siNo(u.haceDepositos), despues: siNo(patch.haceDepositos) }] : []),
        ...(patch.descuentoManualMax != null ? [{ ...base, campo: 'Descuento a mano', antes: textoDescuento(Number(u.descuentoManualMax) || 0), despues: textoDescuento(patch.descuentoManualMax) }] : []),
        ...(esEmpleado != null ? [{ ...base, campo: 'Es empleado', antes: siNo(eraEmpleado), despues: siNo(esEmpleado) }] : []),
        ...(sucursalesCambiaron ? [{
          ...base, campo: 'Sucursales',
          antes: await this.nombresDeSucursales(Array.isArray(u.sucursales) ? u.sucursales : []), despues: await this.nombresDeSucursales(patch.sucursales),
        }] : []),
      ];
      await this.db.transaction(async (tx) => {
        if (Object.keys(patch).length) await tx.update(usuarios).set(patch).where(eq(usuarios.id, id));
        if (esEmpleado != null) await marcarEmpleado(tx, id, esEmpleado);
        await this.audit.registrar(cambios, tx);
      });
    }

    /*
     * Cambiar la contraseña o desactivar a alguien tiene que ECHARLO de donde
     * ya está. Si no, la contraseña nueva no sirve para nada en el único caso
     * en que se cambia con urgencia: la sesión abierta en la sucursal seguiría
     * andando con la vieja.
     */
    /* Lo mismo al cambiarle las sucursales: su sesión abierta puede estar en
     * una que ya no le corresponde. Vuelve a entrar y elige entre las suyas. */
    if (patch.passwordHash || patch.activo === false || sucursalesCambiaron) {
      await this.sesiones.cerrarTodasDe(id);
    }
    return { ok: true };
  }

  /** «Fontana, Centro» para la auditoría; la lista vacía es «todas». */
  private async nombresDeSucursales(ids: number[]) {
    if (!ids.length) return 'Todas las sucursales';
    const filas = await this.db.select({ nombre: sucursales.nombre }).from(sucursales).where(inArray(sucursales.id, ids)).orderBy(sucursales.id);
    return filas.map((x) => x.nombre).join(', ');
  }

  /** Ids de sucursales existentes, sin repetir y en orden. Vacío = todas. */
  private async sucursalesValidas(v: any): Promise<number[]> {
    if (!Array.isArray(v)) throw new BadRequestException('Las sucursales del usuario van en una lista.');
    const ids = [...new Set(v.map((x: any) => Number(x)))].sort((a, b) => a - b);
    if (ids.some((x) => !Number.isInteger(x) || x <= 0)) throw new BadRequestException('Hay una sucursal inválida en la lista.');
    if (!ids.length) return [];
    const hay = await this.db.select({ id: sucursales.id }).from(sucursales).where(inArray(sucursales.id, ids));
    if (hay.length !== ids.length) throw new BadRequestException('Alguna de esas sucursales no existe.');
    return ids;
  }
}

/*
 * Quién puede tocar usuarios y roles: `sistema.usuarios` (0225; antes
 * `gerencia.usuarios`), la misma clave que gatea la pantalla. Repartir permisos es la operación que permite darse a uno
 * mismo cualquier otro permiso, así que es la que más tiene que estar cerrada:
 * sin esto, un cajero podía hacerse superadmin con una sola llamada.
 */
@Controller('roles')
@Permiso('sistema.usuarios')
export class RolesController {
  constructor(private readonly svc: UsuariosService) {}
  @Get() list() { return this.svc.listRoles(); }
  @Get('permisos') permisos() { return this.svc.catalogoPermisos(); }
  @Post() crear(@Body() body: any, @Auth() sesion: Sesion) { return this.svc.crearRol(body ?? {}, sesion); }
  @Patch(':id') editar(@Param('id', ParseIntPipe) id: number, @Body() body: any, @Auth() sesion: Sesion) {
    return this.svc.editarRol(id, body ?? {}, sesion);
  }
  @Delete(':id') borrar(@Param('id', ParseIntPipe) id: number, @Auth() sesion: Sesion) { return this.svc.borrarRol(id, sesion); }
}

@Controller('usuarios')
@Permiso('sistema.usuarios')
export class UsuariosController {
  constructor(private readonly svc: UsuariosService) {}
  @Get() list() { return this.svc.listUsuarios(); }
  @Post() crear(@Body() body: any, @Auth() sesion: Sesion) { return this.svc.crearUsuario(body ?? {}, sesion); }
  @Patch(':id') editar(@Param('id', ParseIntPipe) id: number, @Body() body: any, @Auth() sesion: Sesion) {
    return this.svc.editarUsuario(id, body ?? {}, sesion);
  }
}

/**
 * EL RELEVO DE CAJA, del lado del POS (0088). Llaves de quien opera la
 * registradora (OR): el que puede vender, mover caja o cobrar puede pedir la
 * lista de relevos y verificar un PIN — administrar QUIÉNES son relevo sigue
 * siendo de `sistema.usuarios`, por el ABM de arriba.
 */
@Controller('relevos')
@Permiso('ventas.pos', 'ventas.caja', 'ventas.cobranzas')
export class RelevosController {
  constructor(private readonly svc: UsuariosService) {}
  @Get() list() { return this.svc.listRelevos(); }
  @Post('verificar') verificar(@Body() body: any, @Auth() sesion: Sesion) {
    return this.svc.verificarRelevo(body ?? {}, sesion);
  }
  @Post('volver') volver(@Body() body: any, @Auth() sesion: Sesion) {
    return this.svc.volverDeRelevo(body ?? {}, sesion);
  }
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly svc: UsuariosService,
    private readonly sesiones: SesionesService,
  ) {}

  /** Lo justo para poder elegir usuario y sucursal en el login. */
  @Publico()
  @Get('opciones') opciones() { return this.svc.opcionesLogin(); }

  @Publico()
  @Post('login') login(@Body() body: any, @Req() req: any, @Headers('user-agent') ua?: string) {
    // `req.ip` es la IP real gracias al `trust proxy` de main.ts. Vale mientras
    // Node escuche SOLO en localhost detrás de nginx (HOST=127.0.0.1): si se
    // puede llegar a Node directo, ese encabezado se puede falsificar y el
    // freno por IP se esquiva. Está en el checklist de deploy/DEPLOY.md.
    return this.svc.login(body ?? {}, ua ?? '', req?.ip ?? '');
  }

  /**
   * QUIÉN SOY, según el servidor.
   *
   * El frontend lo llama al arrancar: es lo que le dice si el token que tiene
   * guardado todavía vale, y de paso le trae los permisos y la sucursal
   * FRESCOS. Antes de esto, la sesión del localStorage podía tener permisos de
   * hace una semana y el sistema le creía.
   */
  @Get('yo') yo(@Auth() sesion: Sesion) {
    return {
      /*
       * TIENE QUE DEVOLVER LOS MISMOS CAMPOS QUE EL LOGIN (`publico()`): el
       * frontend REEMPLAZA el usuario con esta respuesta en cada arranque, así
       * que un campo que falte acá desaparece en el primer F5. Faltaba
       * `rolNombre`, y el encabezado quedaba mostrando " · Express 2" con el
       * separador colgando.
       */
      usuario: {
        id: sesion.usuarioId, nombre: sesion.nombre, rolId: sesion.rolId,
        rolClave: sesion.rolClave, rolNombre: sesion.rolNombre,
        permisos: sesion.permisos, activo: true, cruzaSucursales: sesion.cruzaSucursales,
      },
      /* Igual que el login: `null` para el puesto que trabaja fuera de las
       * sucursales. Si acá viajara la sucursal de relleno, el primer F5 se la
       * devolvería al encabezado y el login habría servido de poco. */
      sucursal: sesion.sinSucursal ? null : { id: sesion.sucursalId, nombre: sesion.sucursalNombre },
      /* Hasta cuándo no pide contraseña (sesión recordada), igual que el login. */
      recordadaHasta: sesion.recordadaHasta,
    };
  }

  /**
   * CAMBIAR LA SUCURSAL DEL TURNO, del lado del servidor.
   *
   * El encabezado ya ofrecía cambiarla, pero lo hacía SOLO en el navegador: la
   * sucursal de la sesión se fijaba en el login y no se movía nunca, así que
   * `/auth/yo` devolvía la vieja en la recarga siguiente y pisaba la elegida —
   * mientras el contexto de los módulos, que no se pisa, seguía en la nueva. El
   * encabezado quedaba en una sucursal y Compras/Almacén/Ventas en otra.
   *
   * Solo los roles que entran en cualquier sucursal (0224: «Libre» en el rol;
   * el superadmin siempre): el mismo criterio con el que el encabezado decide
   * mostrar el selector. A los demás la sucursal se la da el login.
   */
  @Post('sucursal')
  async cambiarSucursal(@Body() body: any, @Auth() sesion: Sesion) {
    if (!sesion.cruzaSucursales) {
      throw new ForbiddenException('Tu usuario opera en la sucursal con la que entró.');
    }
    const id = Number(body?.sucursalId);
    if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('Elegí una sucursal válida.');
    const suc = await this.svc.sucursalPorId(id);
    if (!suc) throw new NotFoundException('Sucursal inexistente.');
    await this.sesiones.moverSucursal(sesion.sesionId, suc.id);
    return { ok: true, sucursal: { id: suc.id, nombre: suc.nombre } };
  }

  /** Cierra SOLO esta sesión: la tablet del local sigue trabajando. */
  @Post('salir') salir(@Auth() sesion: Sesion) {
    return this.sesiones.cerrar(sesion.sesionId);
  }
}

@Module({
  imports: [AuditoriaModule],
  controllers: [RolesController, UsuariosController, RelevosController, AuthController],
  providers: [UsuariosService],
  exports: [UsuariosService],
})
export class UsuariosModule {}
