# Plantillas del catálogo vs. Template Library de Meta

> S6.1-T3 · 2026-12-03 · **Estado: PENDIENTE hasta el alta del primer cliente** (decisión del owner, 2026-12-04: Closy no tiene WABA propia para consultar la librería; se hace con la WABA del primer restaurante, ver `ALTA-CLIENTE.md` Paso 5.1). No se pudo leer el catálogo de la Template Library, así que **no se reemplazó ninguna plantilla**. Las 10 plantillas de `messaging/whatsapp-templates.catalog.ts` siguen siendo propias (UTILITY, `es`, parámetros con nombre) y el alta las crea tal cual.

## Por qué está pendiente

El catálogo de la librería (nombres, idiomas y cuerpos) no está publicado en la documentación. Solo se puede leer:

1. con la API `GET /message_template_library?language=es&topic=…`, que exige un token de una app/WABA;
2. en WhatsApp Manager → *Create template* → *Browse the WhatsApp Template Library*;
3. con la herramienta `whatsapp_biz_template_library` del MCP de WhatsApp Business.

En esta sesión: no hay token de Meta (las corridas no tienen credenciales reales), y el MCP pide elegir un negocio antes de listar. El portfolio de Closy ("Closy App", `927651103585574`) solo tiene una cuenta de prueba, y los demás portfolios del owner son de clientes: no se elige uno sin preguntar.

## Lo que sí está verificado (docs de Meta, 2026-12-03)

Fuente: [Template Library](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/template-library).

- Las plantillas de la librería son **UTILITY** (o AUTHENTICATION) y vienen ya categorizadas. **Su contenido es fijo y no se edita**: solo se adaptan los parámetros (y los botones). Si se elige *Customize template*, pasa a revisión como una plantilla propia.
- Los parámetros son **posicionales** (`{{1}}`, `{{2}}`…; el listado trae `body_params` de ejemplo y `body_param_types`). Tipos: `TEXT`, `AMOUNT`, `DATE`, `ADDRESS`, `PHONE NUMBER`, `EMAIL`, `NUMBER`. **Meta valida tipo y largo al enviar**: un valor fuera de rango hace fallar el envío.
- Crear desde la librería:
  ```json
  POST /{WABA_ID}/message_templates
  {
    "name": "pedido_en_camino",
    "language": "es",
    "category": "UTILITY",
    "library_template_name": "<nombre exacto en la librería>",
    "library_template_button_inputs": "[ … ]"
  }
  ```
  `library_template_button_inputs` es obligatorio si la plantilla de la librería tiene botones. Respuesta: `{ "id", "status": "APPROVED", "category": "UTILITY" }` (sin revisión si se usa sin cambios).
- Filtros del listado: industria `E_COMMERCE`, `FINANCIAL_SERVICES`; temas `ACCOUNT_UPDATE`, `CUSTOMER_FEEDBACK`, `ORDER_MANAGEMENT`, `PAYMENTS`; casos de uso, entre otros, `ORDER_CONFIRMATION`, `PAYMENT_DUE_REMINDER`, `PAYMENT_ACTION_REQUIRED`, `PAYMENT_CONFIRMATION`, `SHIPMENT_CONFIRMATION`, `DELIVERY_UPDATE`, `DELIVERY_CONFIRMATION`, `ORDER_OR_TRANSACTION_CANCEL`, `ORDER_DELAY`, `ORDER_PICK_UP`, `ORDER_ACTION_NEEDED`.

## Mapeo

`library_template_name`, cuerpo y parámetros de Meta: **pendientes** en todas las filas. La columna "caso de uso candidato" es solo el filtro con el que hay que buscar; no es un equivalente confirmado.

| Nuestra plantilla | Público | Parámetros nuestros | Caso de uso candidato (filtro) | `library_template_name` | Cuerpo y params de Meta | Diferencias |
|---|---|---|---|---|---|---|
| `pedido_confirmado` | cliente | customer_name, order_code, merchant_name, total, eta_minutes | `ORDER_CONFIRMATION` | pendiente | pendiente | pendiente |
| `pago_pendiente` | cliente | order_code, merchant_name, total | `PAYMENT_DUE_REMINDER` / `PAYMENT_ACTION_REQUIRED` | pendiente | pendiente | pendiente |
| `pago_confirmado` | cliente | order_code, total | `PAYMENT_CONFIRMATION` | pendiente | pendiente | pendiente |
| `pedido_en_preparacion` | cliente | order_code, merchant_name, eta_minutes | `DELIVERY_UPDATE` (dudoso) | pendiente | pendiente | pendiente |
| `pedido_en_camino` | cliente | order_code, merchant_name | `SHIPMENT_CONFIRMATION` / `DELIVERY_UPDATE` | pendiente | pendiente | pendiente |
| `pedido_entregado` | cliente | order_code, merchant_name | `DELIVERY_CONFIRMATION` | pendiente | pendiente | pendiente |
| `pedido_cancelado` | cliente | order_code, merchant_name, reason | `ORDER_OR_TRANSACTION_CANCEL` | pendiente | pendiente | pendiente |
| `seguimiento_atencion` | cliente | customer_name, merchant_name, order_code | `ORDER_ACTION_NEEDED` (dudoso) | pendiente | pendiente | pendiente |
| `comanda_nuevo_pedido` | encargado | order_code, items, fulfillment, address, payment, total | probablemente sin equivalente (la librería es para clientes finales) | pendiente | pendiente | pendiente |
| `alerta_operacion` | encargado | merchant_name, alert, order_code | probablemente sin equivalente | pendiente | pendiente | pendiente |

## Qué implica reemplazar una plantilla (para decidir antes de hacerlo)

1. **Parámetros posicionales.** `WhatsAppOutboundService.buildTemplatePayload` (`apps/api/src/channels/whatsapp/whatsapp-outbound.service.ts`) siempre envía `parameter_name`, que solo sirve para plantillas con parámetros con nombre. Una plantilla de la librería necesita parámetros posicionales en un orden fijo: hay que cambiar ese archivo (fuera de las superficies de esta tarea) o pasarle al outbox la lista ordenada. `TemplateName` y `NotifyRequest.params` **no** tendrían que cambiar: el catálogo traduciría nuestros nombres al orden de Meta.
2. **Texto fijo.** El cuerpo lo pone Meta. `renderTemplateBody` (lo que se guarda en el log y se usa como texto libre de respaldo) tendría que usar el cuerpo de la librería para no mostrar un texto distinto al enviado.
3. **Tipos y largos.** Hay que comprobar que nuestros valores pasen la validación de Meta en el envío (`total` como `$28.000` en un `AMOUNT`, `items` largos en un `TEXT`), o el envío falla.
4. **Idempotencia.** El alta y el script ya son idempotentes por nombre e idioma; una plantilla ya creada con el cuerpo propio no se "convierte" sola: habría que borrarla en la WABA o usar otro nombre (y el nombre es contrato, `TemplateName`).

El Meta Sandbox ya acepta `library_template_name` en `POST /message_templates` (solo UTILITY y con un catálogo ficticio, `SANDBOX_TEMPLATE_LIBRARY`), para poder probar el cambio cuando se haga.

## Cómo completar el mapeo

En el alta del primer restaurante, con su WABA conectada: el procedimiento está en `ALTA-CLIENTE.md` Paso 5.1 (WhatsApp Manager del cliente o MCP de WhatsApp Business con acceso de socio; sin copiar su token a la terminal). Referencia de la API, por si se hace con un token de servidor:

```bash
curl -G "https://graph.facebook.com/$WHATSAPP_API_VERSION/message_template_library" \
  -H "Authorization: Bearer $TOKEN" \
  --data-urlencode "language=es" --data-urlencode "topic=ORDER_MANAGEMENT"
# repetir con topic=PAYMENTS
```

Después: llenar la tabla (`library_template_name`, cuerpo, `body_params`/`body_param_types`, botones, orden de nuestros parámetros) y reemplazar solo las que tengan equivalente semántico, en un PR aparte que resuelva el punto 1 de la sección anterior.
