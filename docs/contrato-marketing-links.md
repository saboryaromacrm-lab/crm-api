# Links medibles para la plataforma de marketing

La plataforma de marketing (`marketing.saboryaroma.com`) pone en cada pieza con ofertas del ERP un link
directo a la tienda minorista. Para que se pueda medir (Web › Links medibles: visitas, carritos y pedidos),
lo pide acá.

```
POST /api/catalogo-externo/links
X-Clave-Servicio: <valor de MARKETING_CLAVE_LINKS>
Content-Type: application/json

{ "nombre": "Marketing · Carrusel 129 · NutriOfertas", "destino": "/tienda?ofertas=25,31", "canal": "" }
```

Responde `{ "codigo": "ab3k9x", "destino": "/tienda?ofertas=25%2C31", "nuevo": true }`. El link que se
comparte es `https://tiendaonline.saboryaroma.com/l/ab3k9x`.

- **Clave:** variable `MARKETING_CLAVE_LINKS` en el servicio del ERP (Dokploy). La misma va en la plataforma
  de marketing como `ERP_CLAVE_LINKS`. Sin la variable, la ruta contesta siempre 401.
- Solo tienda **minorista** y solo páginas de la tienda (el mismo filtro que el panel).
- Si ya existe uno activo con el mismo nombre y destino, devuelve ese (`nuevo: false`).
- Para generar la clave: `openssl rand -hex 24`. Nunca por chat.
