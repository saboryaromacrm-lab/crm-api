// Recibos: importar del PDF (errores y uno inventado que se lee bien), guardar (validaciones, alta y cambio) y borrar.
// Los PDFs se arman acá, en la carpeta temporal, con datos ficticios.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Paso } from '../correr';
import { permisosLimpios, type Usuario } from '../../../src/sueldos/servidor/base';

const DIR = path.join(os.tmpdir(), 'sueldos-dif-recibos-pasos');
fs.mkdirSync(DIR, { recursive: true });

/** PDF mínimo armado a mano: objetos con streams comprimidos (el lector solo lee streams con zlib). */
function pdf(objetos: (string | { dic: string; stream: string; ventana8k?: boolean })[]): Buffer {
  const partes: Buffer[] = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  objetos.forEach((o, i) => {
    if (typeof o === 'string') partes.push(Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1'));
    else {
      const z = zlib.deflateSync(Buffer.from(o.stream, 'latin1'));
      // Como algunos generadores reales: la cabecera dice ventana de 8 KB pero hay distancias de hasta 32 KB
      if (o.ventana8k) { z[0] = 0x58; z[1] = 31 - ((0x58 << 8) % 31); }
      partes.push(Buffer.from(`${i + 1} 0 obj\n<< ${o.dic} /Length ${z.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'), z, Buffer.from('\nendstream\nendobj\n', 'latin1'));
    }
  });
  partes.push(Buffer.from(`trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R >>\n%%EOF\n`, 'latin1'));
  return Buffer.concat(partes);
}

const tm = (x: number, y: number, t: string) => `1 0 0 1 ${x} ${y} Tm (${t}) Tj\n`;
// Página 1: recibo completo (etiquetas arriba, valores abajo; importes a la derecha; desglose del empleador).
const pagina1 = 'BT /F1 8 Tf\n'
  + tm(50, 750, 'APELLIDO Y NOMBRE') + tm(250, 750, 'C.U.I.L.') + tm(400, 750, 'N\\260 LEGAJO')
  + tm(52, 738, 'PERSONA  5') + tm(250, 738, '20-12345675-1') + tm(401, 738, '0042')
  + tm(50, 700, 'PERIODO DE PAGO') + tm(250, 700, 'FECHA INGRESO') + tm(400, 700, 'CATEGOR\\315A LABORAL')
  + tm(50, 688, 'NOVIEMBRE 2026') + tm(250, 688, '01/04/2026') + tm(400, 688, 'Mozo \\(1\\252\\)')
  + tm(50, 650, 'MODALIDAD DE CONTRATACI\\323N') + tm(250, 650, 'OBRA SOCIAL') + tm(400, 650, 'PERIODO')
  + tm(50, 638, 'Tiempo indeterminado. .') + tm(250, 638, 'OSUTHGRA') + tm(400, 638, '11/2026')
  + '1 0 0 1 50 600 Tm [(SUELDO) -250 ( BRUTO)] TJ 250 0 Td ($ 500.000,00) Tj\n'
  + tm(50, 580, 'SUELDO NETO') + tm(300, 580.8, '$ 410.500,00')
  + tm(50, 560, 'SUB TOTAL CONTRIBUCIONES EMPLEADOR') + tm(300, 560, '$ 130.000,00')
  + tm(50, 540, 'COSTO TOTAL EMPLEADOR') + tm(300, 540, '$ 630.000,00')
  + '12 TL 1 0 0 1 50 520 Tm (Remunerativo:  $ 500.000,00) Tj T* (No Remunerativo: $ 0,00) Tj (Descuentos: $ 89.500,00) \'\n'
  + tm(50, 450, 'Total costo Seg. Social') + tm(250, 450, 'Total costo ART')
  + tm(50, 435, 'Empleador') + tm(120, 435, '$ 100.000,00') + tm(250, 435, 'Empleador') + tm(320, 435, '30.000,00')
  + 'ET\n';
// Página 2: otro empleado, nombre en hexadecimal con CMap /ToUnicode, período por MES / AÑO y sin costo (avisos).
const hexCid = (s: string) => '<' + [...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '>';
const pagina2 = 'BT /F1 8 Tf 50 750 Td (APELLIDO Y NOMBRE) Tj 200 0 Td (MES) Tj 100 0 Td (A\\321O) Tj ET\n'
  + `BT /F2 8 Tf 50 738 Td ${hexCid('GÓMEZ ANA')} Tj ET\n`
  + 'BT /F1 8 Tf 250 738 Td <3131> Tj 100 0 Td (2026) Tj ET\n'
  + 'BT /F1 8 Tf 50 600 Td (SUELDO BRUTO) Tj 250 0 Td (300.000,5) Tj 0 -20 Td (999,99) Tj -250 0 Td (SUELDO NETO) Tj ET\n';
const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n2 beginbfchar\n<00D3> <00D3>\n<0020> <0020>\nendbfchar\n`
  + `1 beginbfrange\n<0041> <005A> <0041>\nendbfrange\nendcmap CMapName currentdict /CMap defineresource pop end end\n`;
const recursos = '/Resources << /Font << /F1 5 0 R /F2 6 0 R >> >>';

const archivo = (nombre: string, datos: Buffer | string) => { const f = path.join(DIR, nombre); fs.writeFileSync(f, datos); return f; };
const RECIBO = archivo('recibo.pdf', pdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
  `<< /Type /Page /Parent 2 0 R ${recursos} /Contents 7 0 R >>`,
  `<< /Type /Page /Parent 2 0 R ${recursos} /Contents [8 0 R] >>`,
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  '<< /Type /Font /Subtype /Type0 /BaseFont /Inventada /ToUnicode 9 0 R >>',
  { dic: '', stream: pagina1 },
  { dic: '', stream: pagina2 },
  { dic: '', stream: cmap },
]));
// Página 1 con dos comentarios iguales de 10 KB delante: el segundo se comprime contra el primero (a más de 8 KB)
let semilla = 7;
const relleno = Array.from({ length: 10000 }, () => { semilla = (Math.imul(semilla, 1103515245) + 12345) >>> 0; return String.fromCharCode(97 + (semilla % 26)); }).join('');
const RECIBO_VENTANA = archivo('recibo-ventana.pdf', pdf([
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  { dic: '', stream: `%${relleno}\n%${relleno}\n${pagina1}`, ventana8k: true },
]));
const SIN_RECIBOS = archivo('sin-recibos.pdf', pdf([
  '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  { dic: '', stream: 'BT /F1 12 Tf 72 700 Td (Hola, esto no es un recibo) Tj ET' },
]));
const VACIO = archivo('vacio.pdf', '');
const NO_PDF = archivo('texto.pdf', 'esto no es un PDF');
const SIN_TEXTO = archivo('roto.pdf', '%PDF-1.4\n1 0 obj\n<< /Length 5 >>\nstream\nbasura\nendstream\nendobj\n');
const PROTEGIDO = archivo('protegido.pdf', '%PDF-1.4\ntrailer << /Encrypt 3 0 R >>\n');
const GRANDE = archivo('grande.pdf', Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(20971520)]));

// Usuarios de _seed.php sin permiso de recibos: el Contador solo ve (blanco 1, liquidación 1, aguinaldo 1), la Encargada no los ve
const usuario = (id: number, nombre: string, montos: boolean, permisos: Record<string, number>): Usuario =>
  ({ id, nombre, dueno: false, montos, permisos: permisosLimpios(permisos, montos) });
const ENCARGADA = usuario(1, 'Encargada', false, { planilla: 2, registros: 2, feriados: 2, refuerzos: 2, empleados: 1 });
const CONTADOR = usuario(2, 'Contador', true, { empleados: 1, liquidacion: 1, semanal: 1, adelantos: 1, pagoslibres: 1, blanco: 1, recibos: 1, resumen: 1, feriados: 1, aguinaldo: 1, registro: 1 });

const recibo = { empId: 2, anio: 2026, mes: 11, origen: 'pdf', nombre_pdf: 'PERSONA 2', cuil: '20-1234567-2', bruto: 500000, neto: 410000, costo_total: 630000 };

export const pasos: Paso[] = [
  // importar: errores
  { nombre: 'importar sin archivo', accion: 'import_recibo' },
  { nombre: 'importar vacío', accion: 'import_recibo', pdf: VACIO },
  { nombre: 'importar no PDF', accion: 'import_recibo', pdf: NO_PDF },
  { nombre: 'importar sin texto', accion: 'import_recibo', pdf: SIN_TEXTO },
  { nombre: 'importar protegido', accion: 'import_recibo', pdf: PROTEGIDO },
  { nombre: 'importar sin recibos', accion: 'import_recibo', pdf: SIN_RECIBOS },
  { nombre: 'importar muy grande', accion: 'import_recibo', pdf: GRANDE },
  // importar: un PDF que se lee bien (dos recibos)
  { nombre: 'importar recibo', accion: 'import_recibo', pdf: RECIBO },
  { nombre: 'importar recibo (zlib con ventana chica en la cabecera)', accion: 'import_recibo', pdf: RECIBO_VENTANA },
  { nombre: 'importar encargada', accion: 'import_recibo', pdf: RECIBO, yo: ENCARGADA },
  { nombre: 'importar contador (solo ve)', accion: 'import_recibo', pdf: RECIBO, yo: CONTADOR },

  // guardar: validaciones
  { nombre: 'sin empleado', accion: 'save_recibo', body: { ...recibo, empId: 0 } },
  { nombre: 'empleado no numérico', accion: 'save_recibo', body: { ...recibo, empId: 'x' } },
  { nombre: 'año inválido', accion: 'save_recibo', body: { ...recibo, anio: 1999 } },
  { nombre: 'mes inválido', accion: 'save_recibo', body: { ...recibo, mes: 12 } },
  { nombre: 'sin mes', accion: 'save_recibo', body: { ...recibo, mes: undefined } },
  { nombre: 'mes cerrado', accion: 'save_recibo', body: { ...recibo, mes: 9 } },
  { nombre: 'empleado inexistente', accion: 'save_recibo', body: { ...recibo, empId: 999 } },
  { nombre: 'negativo', accion: 'save_recibo', body: { ...recibo, contrib: -1 } },
  { nombre: 'no se entiende', accion: 'save_recibo', body: { ...recibo, c_art: '12,5' } },
  { nombre: 'booleano', accion: 'save_recibo', body: { ...recibo, c_otros: true } },
  { nombre: 'sin neto', accion: 'save_recibo', body: { ...recibo, neto: 0 } },
  { nombre: 'neto vacío', accion: 'save_recibo', body: { ...recibo, neto: '' } },
  { nombre: 'neto mayor que bruto', accion: 'save_recibo', body: { ...recibo, neto: 500001 } },
  { nombre: 'costo menor que bruto', accion: 'save_recibo', body: { ...recibo, costo_total: 499000 } },
  { nombre: 'neto lista', accion: 'save_recibo', body: { ...recibo, neto: [1] } },
  // no entra en DECIMAL(14,2): los dos fallan (500); el texto del error es del motor de cada base
  { nombre: 'importe enorme', accion: 'save_recibo', body: { ...recibo, costo_total: 1e13 }, ignorar: ['detalle'] },
  { nombre: 'guardar contador (solo ve)', accion: 'save_recibo', body: recibo, yo: CONTADOR },
  // guardar: alta y cambio
  { nombre: 'guardar (ya había: cambia)', accion: 'save_recibo', body: recibo },
  { nombre: 'guardar nuevo', accion: 'save_recibo', body: { empId: 1, anio: '2026', mes: '11', nombre_pdf: '  Pérez, José  ' + 'ñ'.repeat(200), modalidad: 'Tiempo completo',
    legajo: 12345, bruto: '1234.565', neto: ' 1000.004', remunerativo: '1e3', costo_total: 2000, c_seg_social: 0.125, c_art: null, c_otros: '' } },
  { nombre: 'guardar el mismo (cambia, a manual)', accion: 'save_recibo', body: { empId: 1, anio: 2026, mes: 11, origen: 'manual', neto: 900, bruto: 1000.5, costo_total: 1000 } },
  { nombre: 'guardar otro mes', accion: 'save_recibo', body: { empId: 3, anio: 2026, mes: 10, neto: 1, origen: 'otro' } },
  { nombre: 'importar después de guardar', accion: 'import_recibo', pdf: RECIBO },

  // borrar
  { nombre: 'borrar contador (solo ve)', accion: 'delete_recibo', body: { id: 1 }, yo: CONTADOR },
  { nombre: 'borrar 1', accion: 'delete_recibo', body: { id: 1 } },
  { nombre: 'borrar 2', accion: 'delete_recibo', body: { id: '2' } },
  { nombre: 'borrar 3', accion: 'delete_recibo', body: { id: 3 } },
  { nombre: 'borrar 4', accion: 'delete_recibo', body: { id: 4 } },
  { nombre: 'borrar el recién guardado', accion: 'delete_recibo', body: { id: 15 } },   // con el seed de hoy es el de 'guardar nuevo'
  { nombre: 'borrar uno que no existe', accion: 'delete_recibo', body: { id: 999999 } },
  { nombre: 'borrar id 0', accion: 'delete_recibo', body: { id: 0 } },
  { nombre: 'borrar sin id', accion: 'delete_recibo', body: {} },
  { nombre: 'list al final', accion: 'list' },
];
