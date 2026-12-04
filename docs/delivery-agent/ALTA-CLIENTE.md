# Alta de un restaurante — instalación y configuración por cliente

> Se repite **por cada restaurante**. Requiere que la plataforma ya esté en producción ([`PRODUCCION.md`](./PRODUCCION.md)), con `FEATURES_MODE=full` y `DELIVERY_ENABLED=true`.
> Los ejemplos usan `https://api.<dominio>`. Donde un paso depende de una limitación pendiente del código (cookie de sesión del comercio, API key leída de la BD), se indica el bloqueante de `PRODUCCION.md` §2 que la resolvería.

## Resumen

| # | Paso | Quién | Tiempo aprox. |
|---|---|---|---|
| 1 | Recopilar datos del restaurante | Operador + restaurante | 30–60 min |
| 2 | Cuenta en el dashboard e industria `restaurante` | Restaurante + operador | 10 min |
| 3 | Número del encargado | Operador | 2 min |
| 4 | Conectar WhatsApp (Embedded Signup v5) | Restaurante (con el operador) | 15–30 min |
| 5 | Plantillas (las crea el alta; revisar aprobación) | Operador | 5 min + espera de aprobación de Meta **(verificar tiempos)** |
| 6 | Cargar el catálogo | Operador | 30–60 min |
| 7 | Configuración comercial (zonas, horario, pagos, FAQ) | Operador | 30 min |
| 8 | Pruebas de aceptación | Operador | 45 min |
| 9 | Capacitar al encargado | Operador | 20 min |
| 10 | Activar y salir en vivo | Operador | 5 min + seguimiento 1 semana |

Total típico: **1 a 2 días hábiles**, dominado por la aprobación de plantillas y la disponibilidad del restaurante.

> **Seguridad:** tokens, API keys y cookies de sesión se manejan solo en una terminal del operador o en el gestor de contraseñas. Nunca se pegan en chats (incluido Claude), tickets ni documentos.

---

## Paso 1 — Datos a recopilar

Formulario mínimo. Sin los marcados con ★ el bot **no cotiza ni confirma** (pasa todo a una persona: RN-00).

**Negocio y Meta**
- [ ] Razón social y NIT (para la verificación del negocio en Meta)
- [ ] Cuenta de Facebook del dueño con rol de administrador de su Business Portfolio (o crearlo en el paso 4)
- [ ] Número de WhatsApp para el bot: **no** puede estar activo en la app de WhatsApp o WhatsApp Business del celular (si lo está, hay que eliminar esa cuenta o migrarla antes) **(verificar el proceso de migración en Meta)**
- [ ] Nombre visible del negocio (display name), consistente con la marca
- [ ] Medio de pago para Meta (lo cobra Meta al restaurante por las conversaciones)

**Operación**
- [ ] ★ **Número del encargado** (el celular que recibe comandas y escribe comandos). Debe ser distinto al del bot
- [ ] ★ **Horario** por día (incluye franjas que cruzan medianoche, p. ej. 17:00–02:00)
- [ ] ★ **Tiempo de preparación** promedio (minutos)
- [ ] ★ **Zonas**: barrio (y alias/variantes como "cabecera del llano"), tarifa, pedido mínimo, minutos de entrega
- [ ] ¿Recogen en el local? ¿Domicilio gratis desde cierto monto?
- [ ] ★ **Medios de pago**: efectivo contra entrega y/o transferencia (texto **literal** de la cuenta: "Nequi 300 000 0001 a nombre de …")
- [ ] Monto máximo de pedido sin revisión humana (por defecto $300.000)
- [ ] URL de la política de privacidad del restaurante (se muestra en el primer mensaje)
- [ ] Política de devoluciones (opcional) y preguntas frecuentes (opcional)
- [ ] Nombre del asistente y tono (opcional, p. ej. "cercano, rápido, colombiano")

**Catálogo**
- [ ] Menú completo con precios (cada tamaño o presentación es un ítem: "Coca-Cola 400 ml", "Coca-Cola 1.5 L")
- [ ] Adiciones con costo como productos de la categoría "Adiciones" (no hay modificadores: RN-06)
- [ ] Fotos de productos (opcional, requiere R2)

---

## Paso 2 — Cuenta en el dashboard e industria

1. El restaurante entra a `https://dashboard.<dominio>` con **su** cuenta de Google o Microsoft. Eso crea el comercio (`merchants`).
   - Usar siempre la misma cuenta: si luego entra con otra cuenta por primera vez, se crea otro comercio.
2. Obtener el `merchant_id` (operador, en la BD):
   ```sql
   SELECT m.id, m.name, m.status, m.industry
   FROM merchants m JOIN merchant_identities i ON i.merchant_id = m.id
   WHERE i.email = '<email-del-dueño>';
   ```
3. Cambiar la industria a `restaurante`. Las llamadas al API usan la cookie de sesión del restaurante (`session_id`), que se copia del navegador durante la sesión de alta (herramientas de desarrollador → Application → Cookies). No hay endpoint de administración para actuar en nombre del comercio (mejora pendiente).
   ```bash
   export API=https://api.<dominio>
   export SID='<session_id del restaurante>'

   curl -X PATCH "$API/merchants/me" \
     -H "Cookie: session_id=$SID" -H "Content-Type: application/json" \
     -d '{ "industry": "restaurante" }'
   ```
   Respuesta esperada: `"industry": "restaurante"`. Con eso, el preset de configuración comercial queda **vacío a propósito** (D-024): nada de medios de pago ni tarifas por defecto.

> El email del dueño también queda en `merchants.email`.

---

## Paso 3 — Número del encargado

Es el celular que recibe las comandas y las alertas, y desde el que el encargado escribe comandos. Debe ser distinto al número del bot. Se acepta con o sin "+", espacios o guiones; se guarda solo con dígitos.

```bash
curl -X PATCH "$API/merchants/me" \
  -H "Cookie: session_id=$SID" -H "Content-Type: application/json" \
  -d '{ "whatsappNumber": "+57 300 123 4567" }'
```

Respuesta esperada: `"whatsappNumber": "573001234567"`. Un valor que no es teléfono, o con menos de 8 o más de 15 dígitos, responde `400`.

- Mientras esté vacío, la comanda y las alertas no se envían (queda un aviso en los logs) y nadie es reconocido como encargado.
- El reconocimiento compara solo los dígitos, así que funciona aunque Meta envíe el número sin "+".
- Verificación en el paso 8: el encargado escribe `ayuda` al número del bot y recibe la lista de comandos.

## Paso 4 — Conectar WhatsApp (Embedded Signup v5)

Requisitos del lado de Closy (una sola vez, los hace el owner en Meta, ver [`docs/setup/meta-embedded-signup.md`](../setup/meta-embedded-signup.md) §3): configuración de Facebook Login for Business tipo **Embedded Signup** con **Cloud API** (su ID en `META_CONFIG_ID`) y el dominio del dashboard en **Allowed Domains for the JavaScript SDK**.

Con el restaurante presente (necesita su Facebook y recibir un código en el número del bot):

1. En el dashboard, paso **Canal** del onboarding o **Canales** → **Conectar WhatsApp**. Se abre la ventana de Meta con el SDK de JS (Embedded Signup **v5**, con el onboarding de la WhatsApp Business app **desactivado**).
2. En la ventana de Meta, el restaurante:
   1. Entra con su Facebook.
   2. Elige o crea su **Business Portfolio**.
   3. Elige o crea su **cuenta de WhatsApp Business (WABA)**.
   4. Registra el **número** y el **nombre visible**, y verifica con el código SMS/llamada. **El número no puede estar en la app WhatsApp Business** (coexistencia no soportada): si lo está, hay que borrar la cuenta de la app en ese número antes o usar otro número.
   5. Acepta los permisos para Closy y pulsa **Finalizar** (cerrar con la X en la última pantalla no entrega el código y el alta no se completa).
3. El dashboard envía el código y los IDs del session info a `POST /onboarding/whatsapp/complete`. El backend (`meta-oauth.service.ts`), en orden:
   1. canjea el código por el token del negocio;
   2. crea o actualiza el canal en `channels` con el token (**cifrado** con `CHANNEL_CREDENTIALS_KEY`, B5), `phoneNumberId`, `wabaId` y `businessId`;
   3. suscribe la WABA al webhook (`subscribed_apps`);
   4. **registra el número** en Cloud API (`POST /{phone_number_id}/register`) con un PIN de 6 dígitos aleatorio, que queda en `channels.credentials.registrationPin` (es el PIN de verificación en dos pasos del número: no se comparte ni se imprime);
   5. crea las 10 plantillas utility (Paso 5).

   No hay nada que configurar por cliente para el cifrado ni para la versión de Graph API (B4).
4. Verificar:
   ```bash
   curl "$API/channels" -H "Cookie: session_id=$SID"
   ```
   Esperado: un canal `WHATSAPP` con `status: connected` y `webhookSubscribed: true`.
   - Si `webhookSubscribed` es `false`: `POST $API/onboarding/whatsapp/<channelId>/subscribe-webhook` (o `POST $API/channels/<id>/retry-webhook`).
   - Si `status` es `error` con `statusReason` "Phone registration failed: …": el número no quedó registrado y **no envía ni recibe mensajes**. Reintentar con el botón **Reintentar registro del número** del dashboard o `POST $API/onboarding/whatsapp/<channelId>/register-phone`. Si Meta responde que el PIN no coincide, el número ya tenía verificación en dos pasos: el restaurante la desactiva en WhatsApp Manager y se reintenta.
5. Pendientes del lado del restaurante en su Business Manager: medio de pago para Meta y, si Meta lo pide, verificación del negocio.

Errores comunes: ver `docs/setup/meta-embedded-signup.md` §8 (state 403, código vencido `invalid_code`, coexistencia `coexistence_not_supported`, número ya conectado 409, suscripción o registro fallidos).

---

## Paso 5 — Plantillas utility en su WABA (automático)

Las notificaciones iniciadas por el negocio (confirmación, estados, pago, comanda, alertas) **solo** salen como plantillas aprobadas (RN-15, RN-31). Se registran por WABA.

1. El alta del Paso 4 crea las 10 plantillas del catálogo (`messaging/whatsapp-templates.catalog.ts`) en la WABA del restaurante, si la vertical está activa (`FEATURES_MODE` ≠ `mvp`, `DELIVERY_ENABLED=true`) y el comercio tiene industria `restaurante` (Paso 2). Es idempotente: las que ya existen en ese idioma no se vuelven a crear. La respuesta de `POST /onboarding/whatsapp/complete` trae `templates: { created, existing, failed }`.
2. Si alguna quedó en `failed`, o la WABA se conectó antes de S6.1, el operador repite con el script, que usa el mismo catálogo y la misma lógica idempotente. Se corre en la terminal del operador, con acceso de solo lectura a la BD y la clave de cifrado (B5): el script lee el WABA y el token del canal activo del comercio y los **descifra en memoria**, así que el token nunca pasa por la terminal (en la BD está cifrado, `enc:v1:…`, y un `SELECT` ya no sirve).
   ```bash
   export DATABASE_URL="$DIRECT_DB_URL"
   export CHANNEL_CREDENTIALS_KEY=<desde el gestor de contraseñas>   # la misma de Fly
   export MERCHANT_ID=<merchant_id>
   # WHATSAPP_API_VERSION es opcional: el default del código es v27.0 (B4)
   pnpm tsx scripts/register-whatsapp-templates.ts            # dry-run: imprime las 10 y el WABA
   pnpm tsx scripts/register-whatsapp-templates.ts --apply    # crea las que falten (OK / EXISTS / FAIL)
   unset CHANNEL_CREDENTIALS_KEY
   ```
3. Esperar la aprobación (WhatsApp Manager → Plantillas). Los webhooks `message_template_status_update` actualizan `whatsapp_template_states`:
   ```sql
   SELECT name, status, category FROM whatsapp_template_states s
   JOIN channels c ON c.id = s.channel_id WHERE c.merchant_id = '<merchant_id>';
   ```
   Las 10 deben quedar `APPROVED` + `UTILITY`: `pedido_confirmado`, `pago_pendiente`, `pago_confirmado`, `pedido_en_preparacion`, `pedido_en_camino`, `pedido_entregado`, `pedido_cancelado`, `seguimiento_atencion`, `comanda_nuevo_pedido`, `alerta_operacion`.
4. Si alguna queda rechazada o en MARKETING: no se usa (el sistema cae a texto libre si la ventana de 24 h está abierta, si no la omite y avisa al encargado). Ajustar el texto en `messaging/whatsapp-templates.catalog.ts` (el lint de tests bloquea palabras promocionales) y volver a correr el script.

### 5.1 Revisar la Template Library de Meta con la WABA del cliente (pendiente hasta la primera alta)

Closy no tiene una WABA propia para consultar la Template Library (decisión del owner, 2026-12-04), así que el mapeo de [`TEMPLATES-LIBRARY.md`](./TEMPLATES-LIBRARY.md) se completa **en el alta del primer restaurante**, con su WABA ya conectada (Paso 4). Mientras tanto, el alta crea las 10 plantillas propias del catálogo (punto 1) y no se usa ninguna de la librería.

En la **primera** alta (en las siguientes, solo si Meta cambió la librería):

1. Listar la librería en español, solo UTILITY, sin copiar el token del cliente a la terminal. Cualquiera de estas opciones:
   - El restaurante (o el operador con acceso a su Business Manager): WhatsApp Manager → *Plantillas* → *Crear plantilla* → *Explorar la biblioteca de plantillas de WhatsApp*, filtrando idioma español y los temas *Gestión de pedidos* y *Pagos*.
   - Si el restaurante dio acceso de socio a Closy: Claude + MCP de WhatsApp Business, herramienta `whatsapp_biz_template_library` con `waba_id` del restaurante, `language: "es"` y `category: ["UTILITY"]`.
2. Para cada fila de la tabla de `TEMPLATES-LIBRARY.md`, anotar el `library_template_name`, el cuerpo **literal**, los parámetros (`{{1}}`… con su tipo: `TEXT`, `AMOUNT`, `DATE`…), los botones y si es `pre_approved`. Marcar "sin equivalente" donde no haya uno con el mismo sentido (las dos plantillas del encargado probablemente no lo tienen).
3. **No** cambiar las plantillas en la WABA del cliente durante el alta. El reemplazo es un cambio de código (parámetros posicionales en el envío, ver `TEMPLATES-LIBRARY.md` §"Qué implica reemplazar") que se hace una vez para todos los clientes, en un PR aparte.
4. Commitear el mapeo actualizado en `TEMPLATES-LIBRARY.md` (sin IDs ni datos del cliente) y avisar al owner para decidir el reemplazo.

Alternativa: si el restaurante dio acceso de socio a Closy sobre su WABA, el operador puede crear y revisar las plantillas con Claude + MCP de WhatsApp Business. Mismo contenido, sin copiar tokens.

---

## Paso 6 — Catálogo

1. API key del comercio (no se expone en el dashboard todavía; ver B7):
   ```bash
   export APIKEY=$(psql "$DIRECT_DB_URL" -Atc "SELECT api_key FROM merchants WHERE id='<merchant_id>'")
   ```
2. CSV con el formato de `examples/catalog-template.csv`:
   ```csv
   name,description,category,sku,price,stock
   Hamburguesa sencilla,Carne 120 g queso lechuga tomate,Hamburguesas,HAM-SEN,16000,100
   Hamburguesa doble,Doble carne doble queso,Hamburguesas,HAM-DOB,22000,100
   Coca-Cola 400 ml,,Bebidas,BEB-COCA-400,4000,100
   Coca-Cola 1.5 L,,Bebidas,BEB-COCA-1500,8000,100
   Papas fritas,Porción,Adiciones,ADI-PAPAS,6000,100
   ```
   Reglas para que el agente encuentre bien los productos:
   - Nombres como los dice la gente ("Perro especial", no "PER-ESP").
   - Cada presentación es una fila con su nombre completo ("Coca-Cola 400 ml").
   - Precios en pesos, sin puntos ni símbolos.
   - `stock`: en restaurantes no se controla stock (`trackStock=false`); poner un valor positivo. Lo que manda es activo/agotado, que el encargado cambia con `agotado` / `disponible`.
3. Importar:
   ```bash
   curl -X POST "$API/api/catalog/import-file" \
     -H "x-api-key: $APIKEY" -F "file=@menu.csv"
   ```
   Re-importar el mismo CSV es idempotente (por `sku`).
4. Fotos (opcional, requiere R2): `POST $API/api/products/<productId>/image` multipart (`file`) con la cookie de sesión. Las usa `ver_foto_producto`.
5. Verificar: `curl "$API/api/products" -H "x-api-key: $APIKEY"`.

---

## Paso 7 — Configuración comercial

### 7.1 Medios de pago, políticas y configuración de domicilios
Un solo `PATCH` parcial (lo que no se envía conserva su valor). `openingHours.day`: 0 = domingo … 6 = sábado; `close` menor que `open` = cruza la medianoche.

```bash
curl -X PATCH "$API/merchants/me/config" \
  -H "Cookie: session_id=$SID" -H "Content-Type: application/json" \
  -d '{
    "paymentMethods": [
      { "type": "cod", "label": "Efectivo contra entrega" },
      { "type": "transfer", "label": "Transferencia Nequi",
        "instructions": "Nequi 300 000 0001 a nombre de Burger Barrio SAS. Envía el comprobante por este chat." }
    ],
    "returnPolicy": null,
    "autoConfirmCod": true,
    "deliveryConfig": {
      "timezone": "America/Bogota",
      "openingHours": [
        { "day": 0, "open": "11:00", "close": "22:00" },
        { "day": 1, "open": "11:00", "close": "22:00" },
        { "day": 2, "open": "11:00", "close": "22:00" },
        { "day": 3, "open": "11:00", "close": "22:00" },
        { "day": 4, "open": "11:00", "close": "22:00" },
        { "day": 5, "open": "11:00", "close": "02:00" },
        { "day": 6, "open": "11:00", "close": "02:00" }
      ],
      "temporarilyClosed": false,
      "prepTimeMinutes": 25,
      "zones": [
        { "id": "cabecera", "name": "Cabecera", "aliases": ["cabecera del llano"],
          "fee": 4000, "minOrder": 15000, "etaMinutes": 20 },
        { "id": "canaveral", "name": "Cañaveral", "aliases": ["canaveral"],
          "fee": 6000, "minOrder": 20000, "etaMinutes": 30 }
      ],
      "freeDeliveryAbove": null,
      "pickupEnabled": true,
      "maxOrderAmountWithoutHuman": 300000,
      "assistantName": null,
      "toneHints": "cercano, rápido, colombiano",
      "notifications": { "mode": "template_always", "templateLanguage": "es",
                         "maxBusinessInitiatedPerOrder": 6 },
      "privacyPolicyUrl": "https://<restaurante>/privacidad",
      "pos": { "provider": "none", "enabled": false, "settings": {}, "secretRef": null }
    }
  }'
```

Respuestas: `400` con `errors: [{ path, message }]` indica el campo exacto (p. ej. `deliveryConfig.zones[0].fee`). `403` = la vertical está apagada o el comercio no es `restaurante` (volver al paso 2).

Decisiones por cliente:
- `notifications.mode`: `template_always` (recomendado, por defecto) o `auto` (texto libre si la ventana de 24 h está abierta: ahorra en mensajes de plantilla, pero más riesgo de calidad).
- Las cifras (tarifas, mínimos, minutos, cuentas) son **exactamente** las que el bot dirá. Nunca inventa otras (RN-00); si falta un dato, responde que no lo tiene.

### 7.2 Preguntas frecuentes
```bash
curl -X PATCH "$API/merchants/me/playbook" \
  -H "Cookie: session_id=$SID" -H "Content-Type: application/json" \
  -d '{ "faqs": [
        { "question": "¿Tienen opciones vegetarianas?",
          "keywords": ["vegetariana", "vegetariano", "sin carne"],
          "answer": "Sí, la hamburguesa de lentejas a $18.000." }
      ] }'
```
El agente solo responde preguntas del negocio con estos datos, la configuración y el catálogo.

### 7.3 Verificar que quedó completo
Si faltan zonas, horario, tiempo de preparación o medios de pago, el bot pasa a una persona y registra la alerta. Revisión rápida:
```sql
SELECT delivery_config->'zones' IS NOT NULL AND jsonb_array_length(delivery_config->'zones') > 0 AS zonas,
       jsonb_array_length(delivery_config->'openingHours') > 0 AS horario,
       (delivery_config->>'prepTimeMinutes')::int > 0 AS preparacion,
       jsonb_array_length(payment_methods) > 0 AS pagos
FROM merchant_configs WHERE merchant_id = '<merchant_id>';
```

---

## Paso 8 — Pruebas de aceptación (con un celular de prueba)

Antes de activar, el comercio está en `onboarding` y el bot responde "Tienda en configuración". Para probar, activar temporalmente (paso 10.1) **sin** anunciar el número, o probar en una franja acordada. Marcar cada caso:

**Cliente** (ver tableros 1–6 del lienzo "Closy Delivery · Flujos")
- [ ] Primer mensaje → aviso de privacidad con la URL del restaurante, una sola vez
- [ ] "2 hamburguesas sencillas sin cebolla y una coca 400" → carrito correcto con la nota y el subtotal de la BD
- [ ] "quiero una hamburguesa" → opciones con precio; "la doble" agrega la correcta
- [ ] Producto inexistente → dice que no lo maneja, ofrece la carta
- [ ] "menú" → categorías y precios reales
- [ ] Dirección con barrio de una zona → tarifa, mínimo y minutos correctos
- [ ] Barrio fuera de cobertura → ofrece recoger (si aplica)
- [ ] Efectivo "con 50" → cambio correcto en el resumen
- [ ] Resumen con botones **Sí, confirmo / No, cambiar algo** → al confirmar llega `pedido_confirmado`
- [ ] Transferencia → muestra la cuenta literal; foto del comprobante llega al encargado
- [ ] Nota de voz con un pedido → eco "🎙️ Entendí: «…»" y carrito correcto
- [ ] Foto de un producto → candidatos con precio, pide elegir
- [ ] "¿dónde está mi pedido?", "cancelar pedido", "lo mismo de la otra vez"
- [ ] Fuera de horario → próxima apertura, sin carrito
- [ ] "escríbeme un poema" → redirección fija

**Encargado** (tableros 7–8)
- [ ] Recibe la comanda completa del pedido de prueba
- [ ] `preparando <n> 30` → el cliente recibe `pedido_en_preparacion`
- [ ] `salio <n>` y `entregado <n>` → el cliente recibe cada plantilla, una vez
- [ ] Repetir `salio <n>` → "ya estaba en camino", sin mensaje nuevo al cliente
- [ ] `PAGADO ORD-xxxx` en un pedido por transferencia → confirmado + comanda
- [ ] `agotado <producto>` → el bot deja de ofrecerlo; `disponible <producto>` lo vuelve a ofrecer
- [ ] `cerrar tienda` / `abrir tienda`
- [ ] `reporte` muestra el pedido de prueba

**Revisión técnica**
- [ ] `outbox_messages` del comercio sin `FAILED`
- [ ] Logs sin errores de token o descarga de media para ese comercio

Al terminar, cancelar los pedidos de prueba (`cancelar <n> prueba`) para que no cuenten en el reporte.

---

## Paso 9 — Capacitar al encargado

Hoja de una página para el celular del encargado (los textos son los reales del bot; `ayuda` la muestra en WhatsApp):

| Escribe | Qué hace |
|---|---|
| `preparando 42` · `preparando 42 30` | Pedido 42 a cocina (opcional: minutos estimados). Avisa al cliente |
| `salio 42` | En camino. Avisa al cliente |
| `entregado 42` | Entregado. Avisa al cliente |
| `cancelar 42 sin gas` | Cancela con motivo. Avisa al cliente |
| `PAGADO ORD-0042` | Confirma un pago por transferencia (revisar antes el comprobante) |
| `agotado coca 400` / `disponible coca 400` | Deja de ofrecer / vuelve a ofrecer un producto |
| `cerrar tienda` / `abrir tienda` | Pausa o reanuda los pedidos (el menú sigue respondiendo) |
| `reporte` / `reporte mes` | Pedidos facturables del día / del mes |
| `ayuda` | Lista de comandos |

Puntos a explicar: `42`, `ORD-42` y `ORD-0042` valen igual; el bot **nunca** confirma un pago por la foto, eso lo hace el encargado; los pedidos grandes (sobre el monto máximo) llegan como handoff para revisión.

---

## Paso 10 — Activar y salir en vivo

1. Activar el comercio (valida canal, catálogo y configuración):
   ```bash
   curl -X POST "$API/onboarding/activate" -H "Cookie: session_id=$SID"
   ```
   Si responde `400 Missing requirements` con `details`, completar lo que falte.
2. El restaurante publica el número (redes, empaques, Google Maps). Solo se responde a quien escribe primero: no hay difusión ni marketing (RN-30).
3. **Primera semana:** revisar a diario `outbox_messages` en `FAILED`, el estado de las plantillas y las conversaciones con handoff; ajustar alias de barrios y nombres de productos según lo que escriben los clientes.

---

## Operación continua del cliente

| Cambio | Cómo |
|---|---|
| Precio, producto nuevo | Re-importar CSV (idempotente por `sku`) o `PATCH $API/api/products/:id` |
| Agotado del día | El encargado: `agotado …` / `disponible …` |
| Cierre imprevisto | El encargado: `cerrar tienda` / `abrir tienda` |
| Zonas, horario, tarifas, medios de pago | `PATCH /merchants/me/config` (solo los campos que cambian) |
| Nuevo número del encargado | Paso 3 (`PATCH /merchants/me`) |
| Plantilla rechazada o recategorizada | Paso 5 |
| Token revocado / número desconectado | Repetir el paso 4 (actualiza el canal existente) |

Los cambios en la BD se reflejan en el siguiente mensaje: un resumen hecho antes de un cambio de precio se rechaza y se vuelve a resumir (RN-12).

## Pausa y baja

- **Pausa** (falta de pago, mantenimiento): `UPDATE merchants SET status='paused' WHERE id='<merchant_id>';` → el bot responde "Tienda en configuración". Reanudar con `status='active'`.
- **Baja:**
  1. `status='paused'` y `UPDATE channels SET is_active=false WHERE merchant_id='<merchant_id>';`
  2. El restaurante quita el acceso de Closy en su Business Manager (el número y el WABA siguen siendo suyos).
  3. Retención: conversaciones según `MESSAGE_HISTORY_DAYS`; pedidos se conservan para facturación; borrar o anonimizar si el restaurante lo solicita.

## Problemas frecuentes

| Síntoma | Causa probable | Solución |
|---|---|---|
| El bot responde "Tienda en configuración" | `status` ≠ `active` | Paso 10.1 |
| El encargado escribe comandos y el bot le responde como cliente | Número del encargado vacío o distinto al celular desde el que escribe | Paso 3 |
| No llega la comanda | Mismo que arriba, o plantilla `comanda_nuevo_pedido` no aprobada | Pasos 3 y 5 |
| El bot dice que no tiene zonas/horario y pasa a una persona | Configuración comercial incompleta | Paso 7 |
| `403` en `PATCH /merchants/me/config` | Industria distinta de `restaurante` o vertical apagada | Paso 2 / `DELIVERY_ENABLED` |
| Notas de voz o fotos responden "¿Me lo escribes?" | Token del canal inválido, o media muy grande (audio > 2 min/16 MB, imagen > 10 MB) | Revisar canal (paso 4) y logs |
| Un estado no le llega al cliente | Opt-out del cliente, plantilla no aprobada o tope de 6 mensajes por pedido | Logs `skipped: …`; paso 5 si es la plantilla |
| El agente no encuentra un producto | Nombre distinto a como lo escriben los clientes | Ajustar nombre o descripción en el catálogo |
| El canal quedó `status: error` "Phone registration failed" | `/register` falló (p. ej. el número ya tenía otro PIN de 2 pasos) | Paso 4.4: `register-phone` |
| "Ese número está en la app WhatsApp Business" al conectar | Coexistencia no soportada | Paso 4.2.4: otro número o borrar la cuenta de la app |
| Barrio no reconocido | Falta alias | Agregar a `zones[].aliases` |

## Checklist de alta

- [ ] Paso 1 datos completos (★)
- [ ] Paso 2 comercio con `industry = restaurante`
- [ ] Paso 3 número del encargado configurado (`GET /merchants/me` lo muestra)
- [ ] Paso 4 canal `connected`, webhook suscrito y número registrado (`credentials.phoneRegistered = true`)
- [ ] Paso 5 las 10 plantillas `APPROVED` + `UTILITY`
- [ ] Paso 5.1 (solo la primera alta) mapeo de la Template Library completado en `TEMPLATES-LIBRARY.md`
- [ ] Paso 6 catálogo importado y revisado
- [ ] Paso 7 configuración comercial completa + FAQ
- [ ] Paso 8 todas las pruebas en verde y pedidos de prueba cancelados
- [ ] Paso 9 encargado capacitado
- [ ] Paso 10 comercio `active` y seguimiento de la primera semana agendado
