<?php
// Todas las tablas de la app en JSON, para compararlas con las del ERP (SOLO pruebas locales). Uso: php _volcar.php
// Y los próximos AUTO_INCREMENT, para que el ERP arranque con los mismos ids.
require __DIR__ . '/db.php';
$pdo = db();
$out = ['tablas' => [], 'contadores' => []];
foreach ($pdo->query("SHOW TABLES")->fetchAll(PDO::FETCH_COLUMN) as $t) $out['tablas'][$t] = $pdo->query("SELECT * FROM `$t`")->fetchAll();
foreach ($pdo->query("SELECT TABLE_NAME, AUTO_INCREMENT FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND AUTO_INCREMENT IS NOT NULL")->fetchAll() as $r)
    $out['contadores'][$r['TABLE_NAME']] = (int)$r['AUTO_INCREMENT'];
echo json_encode($out);
