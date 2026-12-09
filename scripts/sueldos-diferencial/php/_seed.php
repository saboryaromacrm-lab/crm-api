<?php
// Datos FICTICIOS para la prueba diferencial (SOLO pruebas locales): un negocio, todas las tablas. Cada archivo de
// pasos arranca con esto y los mismos ids (empleados 1..20).
require __DIR__ . '/db.php';
$pdo = db();
mt_srand(42);
$r = fn($a, $b) => mt_rand($a, $b);
$pick = fn(array $x) => $x[mt_rand(0, count($x) - 1)];
$fecha = fn($y, $m, $d) => sprintf('%04d-%02d-%02d', $y, $m, $d);

foreach (['agui_pagos', 'agui_recibos', 'aguinaldos', 'feriado_emp', 'feriados', 'reemplazos', 'emp_local', 'locales', 'vac_manual', 'vac_corresponden',
          'adelantos', 'horas_extra', 'emp_acuerdo', 'emp_plus', 'emp_registracion', 'ap_tildes', 'vacaciones', 'registro', 'cierres', 'sueldos',
          'sugerencias', 'recibos', 'pagos_libres', 'turnos_refuerzo', 'asistencias', 'movimientos_sem', 'movimientos', 'empleados', 'idempotencia'] as $t) {
    $pdo->exec("DELETE FROM `$t`");
    if ($t !== 'agui_recibos' && $t !== 'aguinaldos' && $t !== 'ap_tildes' && $t !== 'cierres' && $t !== 'vac_corresponden' && $t !== 'feriado_emp' && $t !== 'idempotencia')
        $pdo->exec("ALTER TABLE `$t` AUTO_INCREMENT = 1");
}

$pdo->exec("INSERT INTO locales (nombre, orden) VALUES ('Centro',1),('Shopping',2),('Fontana',3)");
$locs = array_map('intval', $pdo->query("SELECT id FROM locales")->fetchAll(PDO::FETCH_COLUMN));
foreach ([['2026-05-25', 'Revolución de Mayo'], ['2026-07-09', 'Independencia'], ['2026-10-12', 'Diversidad'], ['2026-11-23', 'Soberanía'], ['2026-12-08', 'Inmaculada'], ['2026-12-25', 'Navidad']] as [$f, $n])
    $pdo->prepare("INSERT INTO feriados (fecha, nombre, tipo) VALUES (?,?,'feriado')")->execute([$f, $n]);
$pdo->exec("INSERT INTO feriados (fecha, nombre, tipo) VALUES ('2026-04-02','Malvinas (no laborable de prueba)','no_laborable')");
$ferIds = $pdo->query("SELECT id, fecha FROM feriados WHERE tipo='feriado'")->fetchAll();

$tipos = ['mensual', 'mensual', 'mensual', 'semanal', 'porhora', 'refuerzo', 'libre', 'servicio'];
$regs = ['negro', 'negro', 'mixto', 'blanco'];
$emps = [];
for ($i = 1; $i <= 20; $i++) {
    $tipo = $tipos[$i % count($tipos)];
    $reg = $tipo === 'mensual' ? $regs[$i % 4] : 'negro';
    $ingM = $r(1, 11);
    $pdo->prepare("INSERT INTO empleados (nombre, cargo, ingreso, tipo, monto, horas_pactadas, valor_hora, hora_desde, hora_hasta, hora_desde2, hora_hasta2,
        dias_semana, activo, fecha_cierre, vig_anio, vig_mes, en_asistencia, asist_default, registracion, blanco_aprox, francos_mes, banco, cobra_agui, negro_pct, version)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")->execute([
        "Persona $i", $pick(['Cocina', 'Salón', 'Caja', 'Depósito']), $fecha(2026, $ingM, $r(1, 28)), $tipo,
        $tipo === 'mensual' ? $r(600, 1400) * 1000 : ($tipo === 'semanal' ? $r(150, 300) * 1000 : ($tipo === 'servicio' ? 250000 : 0)),
        $tipo === 'mensual' ? $pick([180, 200, 160]) : ($tipo === 'semanal' ? 45 : 0),
        in_array($tipo, ['porhora', 'refuerzo']) ? $r(4, 9) * 1000 : 0,
        '09:00', $i % 3 ? '17:00' : '13:00', $i % 3 ? '' : '17:00', $i % 3 ? '' : '21:00',
        $pick([5, 6]), $i === 7 ? 0 : 1, $i === 7 ? '2026-10-15' : null, 2026, $ingM - 1, $i % 2, 1, $reg,
        $reg !== 'negro' ? 400000 : null, $pick([0, 8, 8, 4]), $i % 5 === 0 ? 1 : 0,
        in_array($tipo, ['mensual', 'semanal', 'porhora']) && $i !== 9 ? 1 : 0, $reg === 'mixto' && $i % 8 === 2 ? 50 : null, $r(0, 3)]);
    $id = (int)$pdo->lastInsertId();
    $emps[$id] = ['tipo' => $tipo, 'reg' => $reg, 'ingM' => $ingM];
}
foreach ($emps as $id => $e) {
    $pdo->prepare("INSERT INTO emp_local (emp_id, desde, local_id) VALUES (?,?,?)")->execute([$id, $fecha(2026, $e['ingM'], 1), $pick($locs)]);
    if (in_array($e['tipo'], ['mensual', 'porhora', 'refuerzo'])) {
        $pdo->prepare("INSERT INTO sueldos (emp_id, anio, mes, monto) VALUES (?,2026,?,?)")->execute([$id, $e['ingM'] - 1, $r(500, 900) * 1000]);
        if ($e['ingM'] < 9) $pdo->prepare("INSERT INTO sueldos (emp_id, anio, mes, monto) VALUES (?,2026,9,?)")->execute([$id, $r(900, 1200) * 1000]);
    }
    $pdo->prepare("INSERT INTO emp_acuerdo (emp_id, desde, tipo, monto, horas_pactadas, valor_hora, nota) VALUES (?,?,?,?,?,?,'')")
        ->execute([$id, $fecha(2026, $e['ingM'], 1), $e['tipo'] === 'libre' || $e['tipo'] === 'servicio' ? 'mensual' : $e['tipo'], $r(500, 900) * 1000, 180, $r(4, 9) * 1000]);
    if ($e['reg'] !== 'negro') {
        $pdo->prepare("INSERT INTO emp_registracion (emp_id, anio, mes, registracion, negro_pct) VALUES (?,2026,?,?,?)")->execute([$id, max(0, $e['ingM'] - 1), 'negro', null]);
        $pdo->prepare("INSERT INTO emp_registracion (emp_id, anio, mes, registracion, negro_pct) VALUES (?,2026,?,?,?)")->execute([$id, min(11, $e['ingM'] + 1), $e['reg'], $e['reg'] === 'mixto' && $id % 2 ? 40 : null]);
    }
    if ($id % 3 === 0) $pdo->prepare("INSERT INTO emp_plus (emp_id, anio, mes, pct) VALUES (?,2026,?,10)")->execute([$id, $e['ingM'] - 1]);
    for ($m = $e['ingM']; $m <= 12; $m++) {
        if ($e['tipo'] !== 'semanal')
            $pdo->prepare("INSERT INTO movimientos (emp_id, anio, mes, extra, adelantos, descuentos, valor, sac_off, prop_off, plus_off, rec_base) VALUES (?,2026,?,?,?,?,?,?,?,?,?)")
                ->execute([$id, $m - 1, $r(0, 12), 0, $pick([0, 0, 5000]), $e['tipo'] === 'porhora' ? $r(80, 160) : null, $m === 12 && $id % 4 === 0 ? 1 : 0, 0, $m === 10 && $id % 3 === 0 ? 1 : 0, $e['reg'] === 'mixto' && $m === 12 ? 380000 : null]);
        if ($e['reg'] !== 'negro' && $m > $e['ingM'] + 1)
            $pdo->prepare("INSERT INTO recibos (emp_id, anio, mes, nombre_pdf, cuil, bruto, neto, remunerativo, desc_trab, contrib, costo_total, c_seg_social, c_art, origen) VALUES (?,2026,?,?,?,?,?,?,?,?,?,?,?,'pdf')")
                ->execute([$id, $m - 1, "PERSONA $id", '20-1234567' . ($id % 10) . '-1', 500000, 410000 + $id * 100, 500000, 90000, 130000, 630000, 100000, 12000]);
        $mid = $fecha(2026, $m, 10);
        if ($m % 2 === $id % 2) $pdo->prepare("INSERT INTO adelantos (emp_id, fecha, monto, nota, anio, mes, lunes, ext_id) VALUES (?,?,?,?,?,?,?,?)")
            ->execute([$id, $mid, $r(10, 80) * 1000, 'adelanto', $e['tipo'] === 'semanal' ? null : 2026, $e['tipo'] === 'semanal' ? null : $m - 1,
                       $e['tipo'] === 'semanal' ? date('Y-m-d', strtotime('monday this week', strtotime($mid))) : null, $id % 4 === 0 ? "caja-$id$m" : null]);
        if ($m % 3 === 0) $pdo->prepare("INSERT INTO horas_extra (emp_id, fecha, horas, nota, anio, mes, lunes) VALUES (?,?,?,?,?,?,?)")
            ->execute([$id, $fecha(2026, $m, 14), $r(1, 6), 'cierre tarde', $e['tipo'] === 'semanal' ? null : 2026, $e['tipo'] === 'semanal' ? null : $m - 1,
                       $e['tipo'] === 'semanal' ? date('Y-m-d', strtotime('monday this week', strtotime($fecha(2026, $m, 14)))) : null]);
        $pdo->prepare("INSERT IGNORE INTO sugerencias (scope, emp_id, periodo, tipo, cant, n, monto, descartado) VALUES ('m',?,?,'faltas',?,?,?,?)")
            ->execute([$id, '2026-' . ($m - 1), $r(0, 9), $r(0, 2), $r(0, 30) * 1000, $r(0, 1)]);
    }
    if ($e['tipo'] === 'semanal') {
        for ($l = strtotime('monday this week', strtotime($fecha(2026, $e['ingM'], 1))); $l < strtotime('2026-12-31'); $l += 7 * 86400)
            $pdo->prepare("INSERT INTO movimientos_sem (emp_id, lunes, extra, adelantos, descuentos, pagado, valor, plus_off) VALUES (?,?,?,0,?,?,?,?)")
                ->execute([$id, date('Y-m-d', $l), $r(0, 5), $pick([0, 0, 2000]), $l < strtotime('2026-11-30') ? 1 : 0, $r(0, 3) ? null : $r(160, 260) * 1000, $r(0, 9) ? 0 : 1]);
    }
    // asistencia de noviembre y diciembre, con francos, horarios propios, ajustes y un franco por feriado
    for ($t = strtotime('2026-11-01'); $t <= strtotime('2026-12-03'); $t += 86400) {
        $d = date('Y-m-d', $t);
        $x = $r(0, 20);
        $pdo->prepare("INSERT INTO asistencias (emp_id, fecha, franja, estado, desde, hasta, ajuste, franco, fer_id) VALUES (?,?,1,?,?,?,?,?,?)")
            ->execute([$id, $d, $x === 0 ? 0 : 1, $x === 1 ? '10:00' : '', $x === 1 ? '16:30' : '', $x === 2 ? 1.5 : ($x === 3 ? -2 : 0), $x === 4 ? 1 : 0, null]);
    }
    if ($e['tipo'] === 'mensual' && $id % 2) {
        $f = $ferIds[$id % count($ferIds)];
        $modo = $id % 4 === 1 ? 'franco' : 'pago';
        $pdo->prepare("INSERT INTO feriado_emp (feriado_id, emp_id, modo, horas, francos) VALUES (?,?,?,?,?)")->execute([$f['id'], $id, $modo, 8, $modo === 'franco' ? 2 : 0]);
        if ($modo === 'franco') $pdo->prepare("INSERT INTO asistencias (emp_id, fecha, franja, estado, franco, fer_id) VALUES (?,'2026-12-04',1,0,1,?)")->execute([$id, $f['id']]);
    }
    $pdo->prepare("INSERT INTO vac_corresponden (emp_id, periodo, dias) VALUES (?,2026,14)")->execute([$id]);
    if ($id % 5 === 1) $pdo->prepare("INSERT INTO vac_manual (emp_id, periodo, dias, nota) VALUES (?,2025,7,'antes del sistema')")->execute([$id]);
    if ($id % 4 === 2) {
        $pdo->prepare("INSERT INTO vacaciones (emp_id, desde, hasta, dias, nota, periodo) VALUES (?,'2026-10-05','2026-10-11',7,'',2026)")->execute([$id]);
        $vac = (int)$pdo->lastInsertId();
        $otro = $id === 1 ? 2 : 1;
        for ($k = 5; $k <= 11; $k++)
            $pdo->prepare("INSERT INTO reemplazos (fecha, franja, ausente_id, reemplazo_id, motivo, vac_id, manual, horas, extra, local_id) VALUES (?,0,?,?,'vacaciones',?,0,8,1,?)")
                ->execute([$fecha(2026, 10, $k), $id, $otro, $vac, $pick($locs)]);
    }
    if ($id % 6 === 3) $pdo->prepare("INSERT INTO vacaciones (emp_id, desde, hasta, dias, nota, periodo) VALUES (?,'2026-03-02','2026-03-08',7,'vieja sin período',NULL)")->execute([$id]);
    if ($e['tipo'] === 'refuerzo') foreach ([5, 12, 19] as $dd) $pdo->prepare("INSERT INTO turnos_refuerzo (emp_id, fecha, desde, hasta) VALUES (?,?,'19:00','23:30')")->execute([$id, $fecha(2026, 11, $dd)]);
    if ($e['tipo'] === 'libre') $pdo->prepare("INSERT INTO pagos_libres (emp_id, nombre, fecha, monto, nota) VALUES (?,'',?,?,'')")->execute([$id, '2026-11-20', 45000]);
    $pdo->prepare("INSERT INTO ap_tildes (emp_id, anio, mes) VALUES (?,2026,10)")->execute([$id]);
    $pdo->prepare("INSERT INTO registro (quien, accion, emp_id, detalle) VALUES ('Dueño','save_empleado',?,?)")->execute([$id, json_encode(['id' => $id])]);
    // Aguinaldo del 2º semestre 2026: a los que lo cobran, monto en mano con cuotas, algún pago y algún recibo
    if (in_array($e['tipo'], ['mensual', 'semanal', 'porhora']) && $id !== 9) {
        $monto = $id % 3 ? $r(100, 400) * 1000 : null;
        $cuotas = $monto === null ? [] : ($id % 2 ? [['fecha' => '2026-12-18', 'monto' => $monto]] : [['fecha' => '2026-12-18', 'monto' => $monto / 2], ['fecha' => '2027-01-10', 'monto' => $monto / 2]]);
        $pdo->prepare("INSERT INTO aguinaldos (emp_id, anio, semestre, corresponde, monto, cuotas) VALUES (?,2026,2,?,?,?)")->execute([$id, $id === 12 ? 0 : 1, $id === 12 ? null : $monto, json_encode($id === 12 ? [] : $cuotas)]);
        if ($monto !== null && $id % 4 === 1) $pdo->prepare("INSERT INTO agui_pagos (emp_id, anio, semestre, medio, fecha, monto, quien) VALUES (?,2026,2,'mano','2026-12-05',?,'Dueño')")->execute([$id, round($monto / 2, 2)]);
        if ($e['reg'] !== 'negro') {
            $pdo->prepare("INSERT INTO agui_recibos (emp_id, anio, semestre, neto, bruto, costo_total, nombre_pdf) VALUES (?,2026,2,?,?,?,?)")->execute([$id, 205000, 250000, 315000, "PERSONA $id"]);
            if ($id % 2) $pdo->prepare("INSERT INTO agui_pagos (emp_id, anio, semestre, medio, fecha, monto, quien) VALUES (?,2026,2,'banco','2026-12-06',100000,'Dueño')")->execute([$id]);
        }
    }
}
$pdo->exec("INSERT INTO pagos_libres (emp_id, nombre, fecha, monto, nota) VALUES (NULL,'Plomero','2026-11-03',30000,'arreglo'),(NULL,'Delivery x','2026-11-04',12000,'')");
// Cierre de octubre con su foto
$filas = [];
foreach ($emps as $id => $e) $filas[] = ['empId' => $id, 'negro' => 100000 + $id, 'adel' => 1000, 'blanco' => 0, 'cobra' => 101000 + $id, 'costo' => 120000 + $id];
$foto = ['filas' => $filas, 'sueltos' => [['nombre' => 'Plomero', 'monto' => 30000]], 'totales' => ['costo' => 999]];
$pdo->prepare("INSERT INTO cierres (anio, mes, quien, costo, foto) VALUES (2026, 9, 'Dueño', 999, ?)")->execute([json_encode($foto)]);
// Usuarios de prueba (pasos/40-usuarios.ts tiene los mismos)
$pdo->exec("DELETE FROM usuarios"); $pdo->exec("ALTER TABLE usuarios AUTO_INCREMENT = 1");
foreach ([['Encargada', 0, ['planilla' => 2, 'registros' => 2, 'feriados' => 2, 'refuerzos' => 2, 'empleados' => 1]],
          ['Contador', 1, ['empleados' => 1, 'liquidacion' => 1, 'semanal' => 1, 'adelantos' => 1, 'pagoslibres' => 1, 'blanco' => 1, 'recibos' => 1, 'resumen' => 1, 'feriados' => 1, 'aguinaldo' => 1, 'registro' => 1]],
          ['Pagos', 0, ['planilla' => 1, 'pagoslibres' => 2]],
          ['Mirada', 0, ['planilla' => 1, 'registros' => 1]]] as [$n, $m, $p])   // 4: solo mira (pasos/20 y 22)
    $pdo->prepare("INSERT INTO usuarios (nombre, pin_hash, montos, permisos, activo) VALUES (?,?,?,?,1)")->execute([$n, password_hash('0000', PASSWORD_DEFAULT), $m, json_encode($p)]);
echo "seed ok: " . count($emps) . " empleados\n";
