// Lo que lee la pantalla al abrir: todo el estado (con el aguinaldo: aguinaldos, aguiPagos y aguiRecibos).
import type { Paso } from '../correr';

export const pasos: Paso[] = [
  { nombre: 'list del dueño', accion: 'list' },
  { nombre: 'acción desconocida', accion: 'no_existe' },
  { nombre: 'acción con nombre de propiedad de JS', accion: 'toString' },
];
