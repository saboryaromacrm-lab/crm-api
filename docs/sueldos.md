# Sueldos dentro del ERP (traslado desde la app de sueldos)

Pedido del dueño, 9/12/2026: pasar la app de sueldos (saboryaroma.com/sueldoscoff, PHP + MySQL) entera al ERP, como
se hizo con COFFIT. La app queda como estaba hasta el traspaso de los datos; después se retira.

## Regla de oro

Las pantallas y las cuentas son LAS MISMAS de la app: se copian, no se reescriben. Lo que cambia por estar en el ERP es
poco, está declarado y probado aparte.

## Cómo está armado

- **Tablas** (`drizzle/0254_sueldos.sql`): las 28 de la app con prefijo `sue_`, mismas columnas, claves e índices.
  Además `sue_empleados.personal_id` (el empleado del ERP de cada ficha) y `sue_usuarios` (el acceso a Sueldos de cada
  usuario del ERP).
- **Servidor** (`src/sueldos/servidor`): api.php, api_registros.php, api_asistencia.php, registros_lib.php y
  recibo_pdf.php traducidos función por función. Atiende las MISMAS direcciones y responde lo MISMO:
  `/api/sueldos/api.php?accion=…` y compañía (`src/sueldos/sueldos.module.ts`).
- **Prueba diferencial** (`scripts/sueldos-diferencial/correr.ts`, necesita php y el MySQL de Docker): los mismos
  pasos contra el PHP real y contra el ERP, comparando cada respuesta y cada tabla. `recibos-pdf.ts`: el lector de
  recibos da lo mismo que el PHP en todos los PDFs de Descargas.
  `SUELDOS_PG=crm_sueldos_x SUELDOS_DIF_ID=x npx ts-node -T scripts/sueldos-diferencial/correr.ts [filtro]`
  (solo corre contra una base `crm_sueldos…` de prueba: reemplaza las tablas sue_*).
- **Pantallas** (`crm-dashboard/public/sueldos-pantallas`): app.js, registros.js, estilos, index y la planilla,
  copiados por `crm-dashboard/scripts/sincronizar-sueldos.mjs` (un cambio de pantalla en la app llega volviendo a
  correrlo). Viven en un marco del panel (`src/modules/sueldos`). `puente.js` manda sus pedidos a la API con la sesión
  del panel; `erp.css` es la piel (solo aspecto). Los pocos PARCHES sobre lo copiado están declarados en el script.

## Lo que cambia por estar en el ERP (`src/sueldos/servidor/acciones_erp.ts`)

- **Usuarios**: entran los del ERP, con su clave de siempre. El superadmin es el dueño de Sueldos. A los demás el dueño
  les da secciones y niveles en Sueldos → Usuarios y permisos (la misma pantalla de la app, sin PIN, crear ni borrar).
  Se lee de la base en cada pedido. Quien tiene acceso recibe la clave `sueldos` en la sesión y ve el módulo en el menú;
  quien solo tiene la planilla entra directo a ella.
- **Adelantos de la caja** (`src/sueldos/adelantos_caja.ts`, 10/12/2026): los que tienen el empleado elegido en la
  caja de un local o en el Cash Flow entran SOLOS a su ficha cada vez que se abre Sueldos o se calcula la deuda, al mes
  o semana de su día (`destinoAdelantoCaja` de la pantalla, en el motor). Si se anulan en la caja, se borran solos;
  si su mes ya está cerrado, no se tocan y quedan en un aviso (Adelantos, A pagar y «¿Dónde está mi plata?»). Los que
  se borran a mano en Sueldos se anotan en `sue_adelantos_descartados` (0255) y no vuelven a entrar. «Adelantos de la
  caja» sigue para los viejos sin empleado elegido (van a la ficha de su mismo nombre al tocar Importar).
- **Fichas ↔ personal**: cada ficha guardada se enlaza al empleado del personal con su nombre que no tenga ficha, o se
  crea, y sigue su nombre y su baja; borrada, se lo desactiva. Al personal que es un usuario del ERP no se le toca nada.
- **Importar** (Sueldos → Importar desde la app, solo el superadmin): el archivo de «📦 Exportar todo para el ERP» de
  la app. Se elige a qué empleado del ERP va cada ficha (el del mismo nombre, si no uno nuevo). Reemplaza todo lo de
  Sueldos y controla adentro de la misma transacción que el ERP muestre exactamente lo mismo que la app: si no, no
  queda nada hecho. Se puede repetir: la sucursal elegida para cada local (Sueldos › Locales) se conserva.

## Sueldos en el resto del ERP (`src/sueldos/costo.ts`, criterio del dueño 9/12/2026: «como en COFFIT»)

- **Motor**: `src/sueldos/motor.ts` es un recorte GENERADO de la pantalla (`crm-dashboard/public/sueldos-pantallas/assets/js/app.js`)
  con `node scripts/generar-motor-sueldos.mjs`: las funciones del Resumen, A pagar y el aguinaldo, con todo lo que usan,
  y la carga de datos de la pantalla. No se edita a mano; si cambia una cuenta en la pantalla, se vuelve a generar.
  Probado: da igual que Sueldos › Resumen (vista anual) en los 12 meses de 2026.
- **Resultados** (desde octubre 2026, `COSTO_DESDE`: el primer mes que vendió el ERP): los sueldos salen del Resumen de Sueldos, persona por persona: lo que
  cobra, las cargas del recibo y la parte del aguinaldo del mes (los meses cerrados, por la foto del cierre). Cada persona
  va a la sucursal de su local (Sueldos › Locales y sucursales; sin elegir, la que se llama igual; sin ninguna, se reparte
  por ventas). Manda sobre la planilla de empleados y sobre lo cargado en el rubro «Sueldos y cargas sociales» (que son
  los pagos). El mes en curso cuenta los días que pasaron, como la planilla. Antes de octubre, todo sigue igual
  (septiembre lo liquidó Sueldos, pero sus ventas no están en el ERP: solo con sus sueldos daba −$16 M).
  A un mixto o en blanco sin el recibo de un mes sin cerrar se lo estima con su último recibo (con aviso); cuando se
  carga el recibo, cuenta el real. Sin ningún recibo anterior, cuenta $0 (con aviso).
  Van las cargas (a diferencia de COFFIT) porque en Sabor y Aroma el rubro que se deja de sumar es «Sueldos y cargas».
- **Dónde está mi plata → Lo que debés**: «Les debés a los empleados» = de cada mes terminado desde diciembre (`INICIO`), lo de
  A pagar (efectivo) menos lo pagado desde la caja (salvo el sobre tildado en la app), más lo que falta pagar de aguinaldo (el cuadro «Aguinaldo del
  año» del Resumen), persona por persona. Lo pagado de más un mes se descuenta de lo que se le debe a esa persona de
  otro mes (nunca de otra). Quien no tiene el recibo o el sueldo cargado de un mes terminado va aparte («Sueldos sin
  liquidar»): no se sabe cuánto se le debe. Solo en la foto de hoy.
- **Gastos fijos y sueldos › Sueldos** (la planilla de antes): avisa que desde octubre manda Sueldos; queda para
  los meses anteriores.
- **Pago de sueldo desde la caja** (dueño, 9/12/2026): el egreso «Sueldos» (todo egreso que diga «sueldo» y no sea
  adelanto) pide el empleado y el mes, en la caja de un local y en el Cash Flow (columna `sueldo_mes`). El empleado
  sale de los que tienen ficha en Sueldos, también los de baja (cobran su último mes después de irse). Sueldos ›
  A pagar muestra lo pagado de cada uno y tilda solo el sobre pagado completo (en el ERP no se tilda a mano; los
  tildados a mano en la app antes del traspaso siguen tildados, y no cuentan como deuda).
  Ya no se saca la plata de todos juntos con «Sueldos»: un egreso por persona.
  «Qué se paga» (10/12/2026) ofrece primero el mes anterior (el en curso, con aviso) y los aguinaldos: `AAAA-A1` desde
  junio y `AAAA-A2` desde diciembre. Esos van a 🎁 Aguinaldo como pagos en mano «de la caja» (se anulan en la caja, no
  en Sueldos) y no a A pagar.

## Etapas

1. Tablas — hecho.
2. Servidor traducido y prueba diferencial — hecho.
3. Pantallas dentro del ERP con sus usuarios — hecho en local.
4. Traspaso de los datos reales (exportar de la app → importar con control).
5. Integración: Resultados, Deudas y pagos desde la caja — hecho en local.
6. Prueba completa y subida (solo con el OK del dueño).

Después del traspaso se puede retirar `/api/externo/adelantos` (lo usaba la app para traer los adelantos).
