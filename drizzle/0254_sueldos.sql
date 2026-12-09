-- SUELDOS EN EL ERP (traspaso desde la app de sueldos saboryaroma.com/sueldoscoff, pedido del dueño 9/12/2026).
--
-- Copia de las tablas de la app (install.php + ensure_schema de db.php, versión SCHEMA_V 44) con el prefijo
-- `sue_`: mismas columnas, mismas claves y mismos ids (la importación copia fila por fila). Cambios por ser Postgres:
--   · INT AUTO_INCREMENT → serial; TINYINT → smallint (siguen valiendo 0/1, como en la app); ENUM → varchar.
--   · Las fechas y horas que se muestran se guardan en hora ARGENTINA (timestamp sin zona, por defecto la hora de
--     acá): así se leen igual que en la app sin depender de la zona del servidor.
-- Lo que la app tenía y acá no: usuarios, login_bloqueos, migraciones y ajustes (el ingreso y los permisos son los
-- del ERP; los permisos de sueldos de cada usuario van en sue_usuarios).
-- Lo que agrega el ERP:
--   · sue_empleados.personal_id: el empleado del ERP (tabla personal) de esa ficha: el mismo que elige la caja al
--     darle un adelanto.
--   · sue_usuarios: qué secciones de sueldos ve cada usuario del ERP (las mismas secciones y niveles de la app).

CREATE TABLE IF NOT EXISTS sue_empleados (
  id              serial PRIMARY KEY,
  nombre          varchar(160) NOT NULL,
  cargo           varchar(160) DEFAULT '',
  ingreso         date,
  tipo            varchar(10) NOT NULL DEFAULT 'mensual',
  monto           numeric(14,2) NOT NULL DEFAULT 0,
  horas_pactadas  numeric(10,2) NOT NULL DEFAULT 0,
  valor_hora      numeric(14,2) NOT NULL DEFAULT 0,
  hora_desde      varchar(5) DEFAULT '',
  hora_hasta      varchar(5) DEFAULT '',
  hora_desde2     varchar(5) DEFAULT '',
  hora_hasta2     varchar(5) DEFAULT '',
  dias_semana     integer NOT NULL DEFAULT 0,
  activo          smallint NOT NULL DEFAULT 1,
  fecha_cierre    date,
  vig_anio        integer,
  vig_mes         integer,
  en_asistencia   smallint NOT NULL DEFAULT 0,
  asist_default   smallint NOT NULL DEFAULT 1,
  registracion    varchar(6) NOT NULL DEFAULT 'negro',
  blanco_aprox    numeric(14,2),
  francos_mes     numeric(4,1) NOT NULL DEFAULT 0,
  banco           smallint NOT NULL DEFAULT 0,
  cobra_agui      smallint NOT NULL DEFAULT 1,
  negro_pct       numeric(6,2),
  version         integer NOT NULL DEFAULT 0,
  personal_id     integer UNIQUE REFERENCES personal(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS sue_movimientos (
  id          serial PRIMARY KEY,
  emp_id      integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  anio        integer NOT NULL,
  mes         integer NOT NULL,
  extra       numeric(10,2) NOT NULL DEFAULT 0,
  adelantos   numeric(14,2) NOT NULL DEFAULT 0,
  descuentos  numeric(14,2) NOT NULL DEFAULT 0,
  valor       numeric(14,2),
  sac_off     smallint NOT NULL DEFAULT 0,
  prop_off    smallint NOT NULL DEFAULT 0,
  plus_off    smallint NOT NULL DEFAULT 0,
  rec_base    numeric(14,2),
  CONSTRAINT sue_uniq_mov UNIQUE (emp_id, anio, mes)
);

CREATE TABLE IF NOT EXISTS sue_movimientos_sem (
  id          serial PRIMARY KEY,
  emp_id      integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  lunes       date NOT NULL,
  extra       numeric(10,2) NOT NULL DEFAULT 0,
  adelantos   numeric(14,2) NOT NULL DEFAULT 0,
  descuentos  numeric(14,2) NOT NULL DEFAULT 0,
  pagado      smallint NOT NULL DEFAULT 0,
  valor       numeric(14,2),
  plus_off    smallint NOT NULL DEFAULT 0,
  CONSTRAINT sue_uniq_movsem UNIQUE (emp_id, lunes)
);

CREATE TABLE IF NOT EXISTS sue_asistencias (
  id       serial PRIMARY KEY,
  emp_id   integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  fecha    date NOT NULL,
  franja   smallint NOT NULL DEFAULT 1,
  estado   smallint NOT NULL DEFAULT 1,
  desde    varchar(5) NOT NULL DEFAULT '',
  hasta    varchar(5) NOT NULL DEFAULT '',
  ajuste   numeric(5,2) NOT NULL DEFAULT 0,
  franco   smallint NOT NULL DEFAULT 0,
  fer_id   integer,
  CONSTRAINT sue_uniq_asist UNIQUE (emp_id, fecha, franja)
);

CREATE TABLE IF NOT EXISTS sue_turnos_refuerzo (
  id      serial PRIMARY KEY,
  emp_id  integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  fecha   date NOT NULL,
  desde   varchar(5) NOT NULL,
  hasta   varchar(5) NOT NULL
);
CREATE INDEX IF NOT EXISTS sue_turnos_refuerzo_emp ON sue_turnos_refuerzo (emp_id);

CREATE TABLE IF NOT EXISTS sue_pagos_libres (
  id      serial PRIMARY KEY,
  emp_id  integer REFERENCES sue_empleados(id) ON DELETE CASCADE,
  nombre  varchar(160) NOT NULL DEFAULT '',
  fecha   date NOT NULL,
  monto   numeric(14,2) NOT NULL DEFAULT 0,
  nota    varchar(255) DEFAULT ''
);
CREATE INDEX IF NOT EXISTS sue_pagos_libres_emp ON sue_pagos_libres (emp_id);

CREATE TABLE IF NOT EXISTS sue_recibos (
  id             serial PRIMARY KEY,
  emp_id         integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  anio           integer NOT NULL,
  mes            integer NOT NULL,
  nombre_pdf     varchar(160) NOT NULL DEFAULT '',
  cuil           varchar(24) NOT NULL DEFAULT '',
  legajo         varchar(24) NOT NULL DEFAULT '',
  categoria      varchar(120) NOT NULL DEFAULT '',
  modalidad      varchar(120) NOT NULL DEFAULT '',
  obra_social    varchar(80) NOT NULL DEFAULT '',
  periodo_dev    varchar(40) NOT NULL DEFAULT '',
  bruto          numeric(14,2) NOT NULL DEFAULT 0,
  neto           numeric(14,2) NOT NULL DEFAULT 0,
  remunerativo   numeric(14,2) NOT NULL DEFAULT 0,
  no_remun       numeric(14,2) NOT NULL DEFAULT 0,
  desc_trab      numeric(14,2) NOT NULL DEFAULT 0,
  contrib        numeric(14,2) NOT NULL DEFAULT 0,
  costo_total    numeric(14,2) NOT NULL DEFAULT 0,
  c_seg_social   numeric(14,2) NOT NULL DEFAULT 0,
  c_obra_social  numeric(14,2) NOT NULL DEFAULT 0,
  c_inssjp       numeric(14,2) NOT NULL DEFAULT 0,
  c_svco         numeric(14,2) NOT NULL DEFAULT 0,
  c_sindical     numeric(14,2) NOT NULL DEFAULT 0,
  c_art          numeric(14,2) NOT NULL DEFAULT 0,
  c_camaras      numeric(14,2) NOT NULL DEFAULT 0,
  c_otros        numeric(14,2) NOT NULL DEFAULT 0,
  origen         varchar(10) NOT NULL DEFAULT 'manual',
  CONSTRAINT sue_uniq_recibo UNIQUE (emp_id, anio, mes)
);

CREATE TABLE IF NOT EXISTS sue_sugerencias (
  id          serial PRIMARY KEY,
  scope       char(1) NOT NULL,
  emp_id      integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  periodo     varchar(10) NOT NULL,
  tipo        varchar(10) NOT NULL,
  cant        numeric(10,2) NOT NULL DEFAULT 0,
  n           integer NOT NULL DEFAULT 0,
  monto       numeric(14,2) NOT NULL DEFAULT 0,
  descartado  smallint NOT NULL DEFAULT 0,
  CONSTRAINT sue_uniq_sug UNIQUE (scope, emp_id, periodo, tipo)
);
CREATE INDEX IF NOT EXISTS sue_sugerencias_emp ON sue_sugerencias (emp_id);

CREATE TABLE IF NOT EXISTS sue_sueldos (
  id      serial PRIMARY KEY,
  emp_id  integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  anio    integer NOT NULL,
  mes     integer NOT NULL,
  monto   numeric(14,2) NOT NULL DEFAULT 0,
  CONSTRAINT sue_uniq_sueldo UNIQUE (emp_id, anio, mes)
);

CREATE TABLE IF NOT EXISTS sue_aguinaldos (
  emp_id       integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  anio         integer NOT NULL,
  semestre     smallint NOT NULL,
  corresponde  smallint NOT NULL DEFAULT 1,
  monto        numeric(14,2),
  cuotas       text NOT NULL,
  PRIMARY KEY (emp_id, anio, semestre)
);

CREATE TABLE IF NOT EXISTS sue_agui_recibos (
  emp_id       integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  anio         integer NOT NULL,
  semestre     smallint NOT NULL,
  neto         numeric(14,2) NOT NULL,
  bruto        numeric(14,2) NOT NULL DEFAULT 0,
  costo_total  numeric(14,2) NOT NULL DEFAULT 0,
  nombre_pdf   varchar(160) NOT NULL DEFAULT '',
  creado       timestamp(0) DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires'),
  PRIMARY KEY (emp_id, anio, semestre)
);

CREATE TABLE IF NOT EXISTS sue_agui_pagos (
  id        serial PRIMARY KEY,
  emp_id    integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  anio      integer NOT NULL,
  semestre  smallint NOT NULL,
  medio     varchar(5) NOT NULL,
  fecha     date NOT NULL,
  monto     numeric(14,2) NOT NULL,
  quien     varchar(60) NOT NULL DEFAULT '',
  creado    timestamp(0) DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')
);
CREATE INDEX IF NOT EXISTS sue_aguipago ON sue_agui_pagos (emp_id, anio, semestre);

CREATE TABLE IF NOT EXISTS sue_cierres (
  anio    integer NOT NULL,
  mes     integer NOT NULL,
  cerrado timestamp(0) NOT NULL DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires'),
  quien   varchar(60) NOT NULL DEFAULT '',
  costo   numeric(16,2) NOT NULL DEFAULT 0,
  foto    text NOT NULL,
  PRIMARY KEY (anio, mes)
);

CREATE TABLE IF NOT EXISTS sue_registro (
  id       serial PRIMARY KEY,
  fecha    timestamp(0) NOT NULL DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires'),
  quien    varchar(60) NOT NULL DEFAULT '',
  accion   varchar(40) NOT NULL,
  emp_id   integer,
  detalle  text NOT NULL
);
CREATE INDEX IF NOT EXISTS sue_reg_fecha ON sue_registro (fecha);

CREATE TABLE IF NOT EXISTS sue_vacaciones (
  id            serial PRIMARY KEY,
  emp_id        integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  desde         date NOT NULL,
  hasta         date NOT NULL,
  dias          integer NOT NULL,
  nota          varchar(160) NOT NULL DEFAULT '',
  creado        timestamp(0) NOT NULL DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires'),
  reemplazo_id  integer,
  periodo       integer
);
CREATE INDEX IF NOT EXISTS sue_vac_emp ON sue_vacaciones (emp_id);

CREATE TABLE IF NOT EXISTS sue_ap_tildes (
  emp_id  integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  anio    integer NOT NULL,
  mes     integer NOT NULL,
  creado  timestamp(0) NOT NULL DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires'),
  PRIMARY KEY (emp_id, anio, mes)
);

CREATE TABLE IF NOT EXISTS sue_emp_registracion (
  id            serial PRIMARY KEY,
  emp_id        integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  anio          integer NOT NULL,
  mes           integer NOT NULL,
  registracion  varchar(6) NOT NULL DEFAULT 'negro',
  negro_pct     numeric(6,2),
  CONSTRAINT sue_uniq_empreg UNIQUE (emp_id, anio, mes)
);

CREATE TABLE IF NOT EXISTS sue_emp_plus (
  id      serial PRIMARY KEY,
  emp_id  integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  anio    integer NOT NULL,
  mes     integer NOT NULL,
  pct     numeric(6,2) NOT NULL DEFAULT 0,
  CONSTRAINT sue_uniq_empplus UNIQUE (emp_id, anio, mes)
);

CREATE TABLE IF NOT EXISTS sue_emp_acuerdo (
  id              serial PRIMARY KEY,
  emp_id          integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  desde           date NOT NULL,
  tipo            varchar(10) NOT NULL,
  monto           numeric(14,2) NOT NULL DEFAULT 0,
  horas_pactadas  numeric(7,2) NOT NULL DEFAULT 0,
  valor_hora      numeric(14,2) NOT NULL DEFAULT 0,
  nota            varchar(160) NOT NULL DEFAULT '',
  CONSTRAINT sue_uniq_empacuerdo UNIQUE (emp_id, desde)
);

CREATE TABLE IF NOT EXISTS sue_horas_extra (
  id      serial PRIMARY KEY,
  emp_id  integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  fecha   date NOT NULL,
  horas   numeric(6,2) NOT NULL,
  nota    varchar(160) NOT NULL DEFAULT '',
  anio    integer,
  mes     integer,
  lunes   date,
  creado  timestamp(0) NOT NULL DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')
);
CREATE INDEX IF NOT EXISTS sue_hsx_emp ON sue_horas_extra (emp_id);

CREATE TABLE IF NOT EXISTS sue_adelantos (
  id      serial PRIMARY KEY,
  emp_id  integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  fecha   date NOT NULL,
  monto   numeric(14,2) NOT NULL,
  nota    varchar(160) NOT NULL DEFAULT '',
  anio    integer,
  mes     integer,
  lunes   date,
  creado  timestamp(0) NOT NULL DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires'),
  ext_id  varchar(40) UNIQUE
);
CREATE INDEX IF NOT EXISTS sue_adel_emp ON sue_adelantos (emp_id);

CREATE TABLE IF NOT EXISTS sue_locales (
  id      serial PRIMARY KEY,
  nombre  varchar(80) NOT NULL,
  activo  smallint NOT NULL DEFAULT 1,
  orden   integer NOT NULL DEFAULT 0,
  -- solo el ERP: la sucursal de Resultados de este local (NULL = la que se llama igual; si no hay, se reparte por ventas)
  sucursal_id integer REFERENCES sucursales(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS sue_emp_local (
  id        serial PRIMARY KEY,
  emp_id    integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  desde     date NOT NULL,
  local_id  integer,
  CONSTRAINT sue_uniq_emplocal UNIQUE (emp_id, desde)
);

CREATE TABLE IF NOT EXISTS sue_reemplazos (
  id            serial PRIMARY KEY,
  fecha         date NOT NULL,
  franja        smallint NOT NULL DEFAULT 0,
  ausente_id    integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  reemplazo_id  integer,
  motivo        varchar(12) NOT NULL DEFAULT 'franco',
  vac_id        integer,
  manual        smallint NOT NULL DEFAULT 1,
  horas         numeric(5,2) NOT NULL DEFAULT 0,
  extra         smallint NOT NULL DEFAULT 1,
  local_id      integer,
  nota          varchar(160) NOT NULL DEFAULT '',
  creado        timestamp(0) NOT NULL DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires'),
  CONSTRAINT sue_uniq_reemp UNIQUE (ausente_id, fecha, franja)
);
CREATE INDEX IF NOT EXISTS sue_reemp_quien ON sue_reemplazos (reemplazo_id, fecha);
CREATE INDEX IF NOT EXISTS sue_reemp_vac ON sue_reemplazos (vac_id);

CREATE TABLE IF NOT EXISTS sue_idempotencia (
  clave   varchar(64) PRIMARY KEY,
  accion  varchar(40) NOT NULL DEFAULT '',
  creado  timestamp(0) NOT NULL DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')
);

CREATE TABLE IF NOT EXISTS sue_feriados (
  id      serial PRIMARY KEY,
  fecha   date NOT NULL,
  nombre  varchar(120) NOT NULL,
  tipo    varchar(14) NOT NULL DEFAULT 'feriado',
  CONSTRAINT sue_uniq_feriado UNIQUE (fecha)
);

CREATE TABLE IF NOT EXISTS sue_feriado_emp (
  feriado_id  integer NOT NULL REFERENCES sue_feriados(id) ON DELETE CASCADE,
  emp_id      integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  modo        varchar(8) NOT NULL DEFAULT 'pago',
  horas       numeric(5,2) NOT NULL DEFAULT 0,
  francos     numeric(3,1) NOT NULL DEFAULT 0,
  horas_pago  numeric(5,2) NOT NULL DEFAULT 0,
  PRIMARY KEY (feriado_id, emp_id)
);
CREATE INDEX IF NOT EXISTS sue_fer_emp ON sue_feriado_emp (emp_id);

CREATE TABLE IF NOT EXISTS sue_vac_corresponden (
  emp_id   integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  periodo  integer NOT NULL,
  dias     integer NOT NULL,
  PRIMARY KEY (emp_id, periodo)
);

CREATE TABLE IF NOT EXISTS sue_vac_manual (
  id       serial PRIMARY KEY,
  emp_id   integer NOT NULL REFERENCES sue_empleados(id) ON DELETE CASCADE,
  periodo  integer NOT NULL,
  dias     integer NOT NULL,
  nota     varchar(160) NOT NULL DEFAULT '',
  creado   timestamp(0) NOT NULL DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')
);
CREATE INDEX IF NOT EXISTS sue_vacman_emp ON sue_vac_manual (emp_id, periodo);

-- Permisos de sueldos de cada usuario del ERP: las secciones y niveles de la app ({"liquidacion": 2, ...}) y si ve
-- sueldos y montos. Los edita el dueño (superadmin) en Sueldos → Usuarios. Sin fila (o desactivado) = no entra.
CREATE TABLE IF NOT EXISTS sue_usuarios (
  usuario_id  integer PRIMARY KEY REFERENCES usuarios(id) ON DELETE CASCADE,
  montos      smallint NOT NULL DEFAULT 0,
  permisos    text NOT NULL DEFAULT '{}',
  activo      smallint NOT NULL DEFAULT 1,
  creado      timestamp(0) NOT NULL DEFAULT (now() AT TIME ZONE 'America/Argentina/Buenos_Aires')
);

-- El pago de sueldo desde la caja (egreso con el concepto de sueldo): el mes que se paga, 'AAAA-MM'.
-- Sueldos › A pagar lo cuenta como pagado (src/sueldos/servidor/acciones_erp.ts → pagosCaja).
ALTER TABLE caja_movimientos ADD COLUMN IF NOT EXISTS sueldo_mes text;
ALTER TABLE cashflow_movimientos ADD COLUMN IF NOT EXISTS sueldo_mes text;
