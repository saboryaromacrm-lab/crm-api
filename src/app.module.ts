import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DbModule } from './db/db.module';
import { AuthModule } from './auth/auth.module';
import { HealthController } from './health.controller';
import { InventarioModule } from './inventario/inventario.module';
import { ComprobantesModule } from './comprobantes/comprobantes.module';
import { FacturasModule } from './facturas/facturas.module';
import { ProductosModule } from './productos/productos.module';
import { CatalogosModule } from './catalogos/catalogos.module';
import { ProveedoresModule } from './proveedores/proveedores.module';
import { CuentasDisponiblesModule } from './proveedores/cuentas-disponibles.module';
import { FacturasMesModule } from './proveedores/facturas-mes.module';
import { CatalogoExternoModule } from './catalogo-externo/catalogo-externo.module';
import { AdelantosExternoModule } from './adelantos-externo/adelantos.module';
import { PersonalModule } from './personal/personal.module';
import { PedidosProveedorModule } from './proveedores/pedidos.module';
import { FinanzasProveedorModule } from './proveedores/finanzas.module';
import { ReposicionesModule } from './proveedores/reposiciones.module';
import { PreciosModule } from './precios/precios.module';
import { ListasModule } from './listas/listas.module';
import { SucursalesModule } from './sucursales/sucursales.module';
import { UsuariosModule } from './usuarios/usuarios.module';
import { CajaModule } from './caja/caja.module';
import { ClientesModule } from './clientes/clientes.module';
import { CobranzasModule } from './cobranzas/cobranzas.module';
import { ConfiguracionModule } from './configuracion/configuracion.module';
import { VentasModule } from './ventas/ventas.module';
import { OfertasModule } from './ofertas/ofertas.module';
import { PresupuestosModule } from './presupuestos/presupuestos.module';
import { TiendaModule } from './tienda/tienda.module';
import { WebModule } from './web/web.module';
import { GastosModule } from './gastos/gastos.module';
import { PagosModule } from './pagos/pagos.module';
import { CafeteriaModule } from './cafeteria/cafeteria.module';
import { VencimientosModule } from './vencimientos/vencimientos.module';
import { GerenciaModule } from './gerencia/gerencia.module';
import { AuditoriaModule } from './auditoria/auditoria.module';
import { RespaldosModule } from './respaldos/respaldos.module';
import { RespaldoDriveModule } from './respaldos/drive.service';
import { MetricasModule } from './metricas/metricas.module';
import { RetirosModule } from './retiros/retiros.module';
import { FeriadosModule } from './feriados/feriados.module';
import { AnotacionesModule } from './anotaciones/anotaciones.module';
import { AManoModule } from './ventas/a-mano.module';
import { VistaProfesionalModule } from './gerencia/vista-profesional.module';
import { PlataModule } from './gerencia/plata.module';
import { ComprasGerenciaModule } from './gerencia/compras.module';
import { SueldosModule } from './sueldos/sueldos.module';
import { CashflowModule } from './cashflow/cashflow.module';
import { DepositosModule } from './depositos/depositos.module';
import { ResultadosModule } from './resultados/resultados.module';
import { IndicadoresModule } from './indicadores/indicadores.module';
import { AsesorModule } from './asesor/asesor.module';
import { WhatsappModule } from './whatsapp/whatsapp.module';
import { IngredientesModule } from './cafeteria/ingredientes.module';
// TEMPORAL (0138): se borra junto con su panel cuando el stock real esté bien.
import { MercadoPagoModule } from './mercadopago/mercadopago.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DbModule,
    // Antes que todo lo demás: registra el guard global, que es la puerta de
    // los 224 endpoints. Cerrado por defecto; lo público se marca a mano.
    AuthModule,
    AuditoriaModule,
    RespaldosModule,
    RespaldoDriveModule,
    MetricasModule,
    CashflowModule,
    DepositosModule,
    ResultadosModule,
    IndicadoresModule,
    AsesorModule,
    RetirosModule,
    FeriadosModule,
    AnotacionesModule,
    AManoModule,
    VistaProfesionalModule,
    PlataModule,
    ComprasGerenciaModule,
    IngredientesModule,
    InventarioModule,
    ComprobantesModule,
    FacturasModule,
    ProductosModule,
    CatalogosModule,
    ProveedoresModule,
    PedidosProveedorModule,
    FinanzasProveedorModule,
    ReposicionesModule,
    CuentasDisponiblesModule,
    FacturasMesModule,
    CatalogoExternoModule,
    AdelantosExternoModule,
    PersonalModule,
    PreciosModule,
    ListasModule,
    SucursalesModule,
    UsuariosModule,
    // Ventas
    ConfiguracionModule,
    ClientesModule,
    CajaModule,
    OfertasModule,
    VentasModule,
    // Cobro con QR de Mercado Pago (0126).
    MercadoPagoModule,
    CobranzasModule,
    PresupuestosModule,
    TiendaModule,
    WhatsappModule,
    WebModule,
    // Administración
    PagosModule,
    GastosModule,
    CafeteriaModule,
    VencimientosModule,
    // El tablero de gestión: Rentabilidad (0072).
    GerenciaModule,
    // Sueldos, traído de la app de sueldos (0254).
    SueldosModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
