<?php
// Llama una API de la app como un usuario, por consola (SOLO pruebas locales).
// Entrada: variable de entorno PRUEBA = archivo JSON {archivo, metodo, get:{}, cuerpo:"", appV, uid, archivoSubido:{nombre,tipo,ruta}}
$p = json_decode(file_get_contents(getenv('PRUEBA')), true);
$_SERVER['REQUEST_METHOD'] = $p['metodo'] ?? 'GET';
$_SERVER['HTTP_X_APP_V'] = (string)($p['appV'] ?? 200);
$_GET = $p['get'] ?? [];
$GLOBALS['__BODY'] = $p['cuerpo'] ?? '';
if (!empty($p['archivoSubido'])) $_FILES['archivo'] = ['name' => $p['archivoSubido']['nombre'], 'type' => $p['archivoSubido']['tipo'],
    'tmp_name' => $p['archivoSubido']['ruta'], 'error' => 0, 'size' => filesize($p['archivoSubido']['ruta'])];
session_save_path(__DIR__ . '/_out'); session_id('prueba' . preg_replace('/\D/', '', (string)($p['uid'] ?? 0))); session_start();
$_SESSION['uid'] = (int)($p['uid'] ?? 0);
$_SESSION['schema_ok'] = 44; $_SESSION['schema_ok_reg'] = 34; $_SESSION['schema_ok_asist'] = 34;   // el esquema ya lo dejó install.php
require __DIR__ . '/_' . basename($p['archivo'] ?? 'api') . '.php';
