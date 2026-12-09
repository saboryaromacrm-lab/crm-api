<?php
// Corre el lector de recibos de la app (SOLO pruebas locales, lo usa recibos-pdf.ts). Uso:
//   php _recibo_pdf.php <carpeta con recibo_pdf.php y _recibo_funciones.php> pdf <archivo>      → recibo_pdf_parse en JSON
//   php _recibo_pdf.php <carpeta> emparejar <json [[nombrePdf, [{id, nombre}…]]…]>           → emparejar_empleado de cada caso
//   php _recibo_pdf.php <carpeta> round <json [números]>                                      → round(x, 2) de cada uno
require $argv[1] . '/recibo_pdf.php';
require $argv[1] . '/_recibo_funciones.php';
switch ($argv[2]) {
    case 'pdf':
        $b = @file_get_contents($argv[3]);
        echo json_encode(recibo_pdf_parse($b === false ? '' : $b));   // como out(): si json_encode falla, no sale nada
        break;
    case 'emparejar':
        echo json_encode(array_map(fn($c) => emparejar_empleado($c[0], $c[1]), json_decode(file_get_contents($argv[3]), true)));
        break;
    case 'round':
        echo json_encode(array_map(fn($x) => round($x, 2), json_decode(file_get_contents($argv[3]), true)));
        break;
}
