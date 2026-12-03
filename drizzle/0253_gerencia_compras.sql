-- ===========================================================================
-- 0253 · GERENCIA › COMPRAS (3/12/2026, pedido del dueño)
-- ===========================================================================
-- Sección nueva con todas las estadísticas de compras de mercadería, con su
-- llave. Quien veía Métricas (donde estaban las compras por proveedor) la ve
-- también: nadie pierde acceso. El superadmin pasa con el comodín.
-- ===========================================================================
UPDATE "roles" SET "permisos" = "permisos" || '["gerencia.compras"]'::jsonb
 WHERE "permisos" ? 'gerencia.metricas' AND NOT ("permisos" ? 'gerencia.compras');
