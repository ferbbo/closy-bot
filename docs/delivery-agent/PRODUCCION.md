# Migración a producción — Closy Delivery Agent (plataforma y app)

> Documento operativo. Cubre lo que se hace **una sola vez** para poner la plataforma en producción, la infraestructura, los proveedores externos, la operación y el escalado.
> El alta de cada restaurante está en [`ALTA-CLIENTE.md`](./ALTA-CLIENTE.md).
>
> Estado del código al escribirlo (2026-11-28): la vertical está completa en `feat/delivery-agent` (PR #137 → `dev`, listo para revisión). Todo lo de este documento se verificó contra el código de esa rama; donde algo depende de Meta, Groq u otro proveedor y no se pudo comprobar desde el repo, se marca **(verificar)**.

---

## 0. Resumen en una página

| Tema | Decisión |
|---|---|
| Hosting API | **Fly.io**, 1 app NestJS (`apps/api`) siempre encendida. Decisión previa en `docs/architecture/deployment-strategy.md` |
| Base de datos | **Supabase PostgreSQL** (plan Pro desde el día 1) |
| Dashboard | **Vercel** (`apps/dashboard`, Next.js) |
| LLM, voz y visión | **Groq** (plan de pago) |
| WhatsApp | **Meta WhatsApp Cloud API** con **una** app de Meta (Closy) y **Embedded Signup** por cliente |
| Imágenes de productos | **Cloudflare R2** |
| Login del dashboard | **Google** y **Microsoft** (OIDC) |
| Activación de la vertical | `FEATURES_MODE=full` + `DELIVERY_ENABLED=true`. Solo afecta a comercios con `industry = restaurante` |
| Antes del primer cliente | Resolver los **bloqueantes P0 de la §2** (B1 pendiente en #161; B2 y B3 resueltos en #160) y generar `CHANNEL_CREDENTIALS_KEY` (B5). B4 y B5 ya están resueltos en el código |

Orden de ejecución: §2 bloqueantes → §3 proveedores → §4 variables → §5 paso a paso → §6 configuración mínima → §8 operación. El escalado (§7) se aplica cuando se cruzan los umbrales.

---

## 1. Arquitectura de producción

```
                    Clientes finales (WhatsApp)           Encargado del restaurante (WhatsApp)
                                 │                                       │
                                 ▼                                       ▼
                ┌───────────────────────────────────────────────────────────────┐
                │                 Meta WhatsApp Cloud API                       │
                │   1 app de Meta (Closy) · 1 WABA por restaurante (del cliente) │
                └───────────────┬───────────────────────────────▲───────────────┘
            webhook firmado     │ POST /webhooks/whatsapp       │ Graph API (token del canal)
            (X-Hub-Signature)   ▼                               │
                ┌───────────────────────────────────────────────────────────────┐
                │ Fly.io · app "closy-api" (NestJS, apps/api)                    │
                │  • Webhook WhatsApp + vertical delivery (agente, herramientas) │
                │  • REST para el dashboard (cookie de sesión) y catálogo (API key)│
                │  • Schedulers en proceso (@nestjs/schedule):                   │
                │      outbox cada 10 s · barrido de ráfagas 60 s ·              │
                │      limpieza de carritos 2 AM · retención 3 AM ·              │
                │      resúmenes 4 AM · sesiones cada 6 h                        │
                └──────┬──────────────┬──────────────┬──────────────┬───────────┘
                       │ Prisma       │ HTTPS        │ S3 API       │ OIDC
                       ▼              ▼              ▼              ▼
              ┌──────────────┐ ┌────────────┐ ┌──────────────┐ ┌──────────────────┐
              │ Supabase     │ │ Groq       │ │ Cloudflare R2│ │ Google/Microsoft │
              │ PostgreSQL   │ │ LLM · STT ·│ │ imágenes de  │ │ login dashboard  │
              │ (fuente de   │ │ visión     │ │ productos    │ │                  │
              │ verdad RN-00)│ └────────────┘ └──────────────┘ └──────────────────┘
              └──────────────┘
                       ▲
                       │ HTTPS (cookie de sesión, CORS)
              ┌──────────────────┐
              │ Vercel · dashboard│  ← el restaurante entra aquí (login, Embedded Signup)
              └──────────────────┘
```

Puntos de la arquitectura que condicionan la infraestructura:
- **Todo corre en un solo proceso** (web + schedulers). No hay Redis ni cola externa: el outbox vive en PostgreSQL y se reclama con `SKIP LOCKED`; el buffer de ráfagas vive en `Conversation.metadata` y se reclama con compare-and-set.
- **El webhook procesa el mensaje dentro del request** (`whatsapp.controller.ts` → orquestador → agente). Con `DELIVERY_DEBOUNCE_MS > 0`, los textos de restaurantes se desvían al buffer y el webhook responde rápido. Las notas de voz y fotos se procesan dentro del request (descarga + Groq). Meta reintenta si no recibe 200 a tiempo; el dedupe por `message_id` evita duplicados, pero conviene un ACK asíncrono en la fase de escala (§7).
- **Las credenciales de WhatsApp son por cliente** (`channels.credentials`, las guarda el Embedded Signup). Las variables `WHATSAPP_ACCESS_TOKEN`/`WHATSAPP_PHONE_NUMBER_ID` son solo respaldo y en producción multi-cliente deben quedar **vacías**.
- **Esquema sin migraciones:** se aplica con `prisma db push` (convención del repo).

---

## 2. Bloqueantes antes de producción

Encontrados al revisar el código para este documento. Los **P0** impiden atender clientes reales.

| # | Prioridad | Problema (verificado en el código) | Impacto | Acción |
|---|---|---|---|---|
| B1 | **P0** | `apps/api/Dockerfile` termina en `CMD ["pnpm","dev"]` (modo desarrollo, `nest start --watch`), con `EXPOSE 4000` mientras la app escucha en `PORT=3000`. El del dashboard corre `dev:dashboard`. | Producción en modo watch, sin build, más memoria y arranques lentos; puerto mal declarado | Dockerfile de producción: `pnpm install --frozen-lockfile` → `pnpm db:generate` → `pnpm --filter @closy-bot/api build` → imagen final con `node dist/main`, `ENV NODE_ENV=production`, `EXPOSE 3000`. Dashboard: desplegar en Vercel (no usa Dockerfile) |
| B2 | **P0 · resuelto en #160** | `merchant.whatsappNumber` guardaba el **email** del dueño en los comercios creados por login Google/Microsoft (`auth.service.ts`: `whatsappNumber: email // TODO`). Ese mismo campo se usa para: enviar la comanda (`whatsapp-kitchen.sink.ts`), enviar `alerta_operacion` (`business-messenger.service.ts`) y reconocer al encargado (`conversation.orchestrator.ts`). No hay endpoint para cambiarlo (`UpdateMerchantDto` solo acepta `name` e `industry`). | Ningún restaurante real recibía comandas ni alertas, y sus comandos (`preparando`, `agotado`…) se trataban como mensajes de cliente. También afectaba los avisos legacy al comercio (handoff, pagos, tickets) | **Resuelto:** columna `merchants.email` (aditiva), el login ya no escribe en `whatsappNumber`, migración automática en el siguiente login y `PATCH /merchants/me { whatsappNumber }` (ver `ALTA-CLIENTE.md` paso 3) |
| B3 | **P0 · resuelto en #160** | El reconocimiento del encargado comparaba exacto `input.from === merchant.whatsappNumber`. Meta envía `from` sin "+" (ej. `573001234567`). | Si el número se guardaba con "+", el encargado no se reconocía | **Resuelto:** `isSamePhone` compara solo dígitos en el orquestador, el desvío de ráfagas y el reenvío de mensajes; `PATCH /merchants/me` guarda solo dígitos |
| B4 | **P0 · resuelto** | `WHATSAPP_API_VERSION` era `v18.0`, que Meta **retiró el 26-ene-2026** (changelog de Graph API). | Todas las llamadas a Graph API (mensajes, media, plantillas, Embedded Signup) habrían fallado | **Resuelto:** default `v27.0` (vigente desde el 4-nov-2026) en una sola constante (`common/config/whatsapp-api.config.ts`) usada por env.validation, outbound, media, Embedded Signup, health y `register-whatsapp-templates`. Revisado el changelog v24–v27 + WhatsApp: sin cambios incompatibles para lo que usamos. Para subirla después: solo `WHATSAPP_API_VERSION` + suite + prueba de humo |
| B5 | **P1 · resuelto** | `channels.credentials` guardaba el token de cada cliente **sin cifrar**. | Un volcado de la BD exponía los tokens de todos los clientes | **Resuelto:** AES-256-GCM a nivel de aplicación (`CredentialsCipher` + middleware Prisma de `Channel`). Se cifran los campos secretos (`accessToken`, `appSecret`, …); los ids (`phoneNumberId`, `wabaId`) quedan en claro para los filtros. `CHANNEL_CREDENTIALS_KEY` es **obligatoria** con `NODE_ENV=production` (la app no arranca sin ella). Filas antiguas: `scripts/encrypt-channel-credentials.ts --apply`. Rotación: §4.1 |
| B6 | **P1** | `docs/architecture/deployment-strategy.md` describe políticas **RLS**, pero el código no fija `app.current_tenant` (0 referencias). | Activar ese script de RLS tal cual bloquearía consultas si la app se conecta con un rol sin `BYPASSRLS`, o no protegería nada si se conecta como dueño | **No ejecutar** el script de RLS en esta etapa. El aislamiento hoy es por `merchantId` en cada consulta (cubierto por tests). Si se quiere RLS, es un proyecto aparte |
| B7 | P2 | La API key del comercio (para `POST /api/catalog/import-file`) no se expone en ningún endpoint. | El operador tiene que leerla de la BD | Endpoint autenticado para verla/rotarla desde el dashboard |
| B8 | P2 | El comentario de `.env.example` dice "use dev/full ONLY in non-production", pero la vertical **requiere** `FEATURES_MODE=full` (o `dev`). | Confusión al configurar | Usar `FEATURES_MODE=full` con todos los flags B2 en `false` salvo `DELIVERY_ENABLED=true`. Actualizar el comentario |
| B9 | P2 | Los schedulers corren en cada instancia. Con 2+ máquinas, los jobs diarios (limpieza, retención, resúmenes) se ejecutan una vez por máquina. El outbox y el barrido de ráfagas son seguros (reclamo atómico). | Trabajo duplicado; los resúmenes duplicados gastan tokens de Groq | Al escalar a 2+ máquinas: variable para encender los schedulers en una sola instancia (cambio pequeño) o grupo de procesos `worker` en Fly (§7) |

| B10 | P2 | No hay endpoints de administración: la configuración del comercio (`PATCH /merchants/me/config`, `/merchants/me/playbook`, `POST /onboarding/activate`) solo acepta la cookie de sesión **del propio comercio**, y la vertical no tiene pantallas en el dashboard. | En el alta, el operador debe usar la cookie de la sesión del restaurante (ver `ALTA-CLIENTE.md`); no escala más allá de pocos clientes | Endpoints de operador con rol propio (actuar sobre un `merchantId`) o pantallas de configuración de domicilios en el dashboard |

Dueño sugerido: B1 antes del piloto (B4 y B5 ya resueltos desde el primer cliente); B6 antes del segundo cliente; B7–B10 en la fase de crecimiento.

---

## 3. Proveedores externos: qué configurar y cómo

### 3.1 Meta (WhatsApp Cloud API + Embedded Signup) — el más largo, empezar primero
Modelo: **una app de Meta de Closy**. Cada restaurante conecta **su propio** WABA y número con Embedded Signup; Closy queda con acceso. Así el restaurante es dueño de su número, paga sus conversaciones a Meta con su medio de pago y un problema en un cliente no tumba a los demás.

1. **Business Portfolio de Closy** en business.facebook.com, con **verificación del negocio** completada (documentos legales de la empresa).
2. **App de Meta** (developers.facebook.com → Crear app → tipo Business), vinculada al portfolio. Se puede partir de la app de pruebas **Closy-bot-qa** (App ID `1579465619796698`) o crear una app de producción separada (**recomendado**: separa pruebas de clientes reales).
3. Caso de uso **WhatsApp Business Messaging** en la app.
4. **Proveedor de tecnología (Tech Provider):** para conectar WABAs de otros negocios con Embedded Signup, Meta exige que la app pase por el proceso de Tech Provider y obtenga **acceso avanzado** a `whatsapp_business_management`, `whatsapp_business_messaging` y `business_management` vía App Review **(verificar requisitos vigentes en la documentación de Meta)**. Preparar: video del flujo de Embedded Signup desde el dashboard, política de privacidad pública, términos de servicio y URL de eliminación de datos.
5. **Configuración de Embedded Signup** (Facebook Login for Business → Configurations → Crear): producto WhatsApp, permisos de arriba. El ID resultante va en `META_CONFIG_ID`. Guía detallada: `docs/setup/meta-embedded-signup.md`.
6. **Dominio del SDK de JS:** agregar el dominio público del dashboard en *Allowed Domains for the JavaScript SDK* (Embedded Signup v5 usa el SDK de JS). Ya **no** hay URIs de redirección OAuth que registrar (S6.2).
7. **Webhook** (app → WhatsApp → Configuration):
   - Callback URL: `https://api.<dominio>/webhooks/whatsapp`
   - Verify token: un valor aleatorio largo = `WHATSAPP_WEBHOOK_VERIFY_TOKEN`
   - Campos: `messages`, `message_template_status_update`, `template_category_update`, `phone_number_quality_update` (también `account_update` y `message_template_quality_update`, como en Closy-bot-qa).
   - El Embedded Signup suscribe además cada WABA a la app (`subscribed_apps`) automáticamente al crear el canal.
8. **App Secret** (app → Configuración → Básica) = `WHATSAPP_APP_SECRET` **y** `META_APP_SECRET` (es el mismo valor: uno firma los webhooks, el otro se usa en el intercambio OAuth). App ID = `META_APP_ID`.
9. **Modo Live** de la app una vez aprobado el App Review.
10. **Pago de conversaciones:** lo paga cada WABA (cada restaurante agrega su medio de pago en su Business Manager). Closy no paga mensajes de clientes en este modelo.
11. **Plantillas:** se registran **por WABA**, en el alta de cada cliente (`ALTA-CLIENTE.md` paso 5). No hay paso de plataforma.

Uso de Claude + MCP de Meta: útil para la configuración única de la app, revisar el estado del App Review, probar el webhook y diagnosticar calidad/plantillas. **No** se usa para dar de alta números de clientes (eso es el Embedded Signup) ni para mover tokens por el chat.

### 3.2 Groq (LLM del agente, transcripción y visión)
1. Cuenta de organización en console.groq.com con **plan de pago** (el gratuito tiene límites de solicitudes y tokens por minuto que no alcanzan para un viernes en la noche) **(verificar límites del plan elegido en la consola)**.
2. API key de producción → `GROQ_API_KEY`. Una key distinta para staging.
3. Confirmar que los modelos configurados siguen disponibles **(verificar en la consola; Groq retira modelos)**:
   - `DELIVERY_LLM_MODEL=llama-3.3-70b-versatile` (agente con tool calling)
   - `DELIVERY_STT_MODEL=whisper-large-v3-turbo` (notas de voz)
   - `DELIVERY_VISION_MODEL=meta-llama/llama-4-scout-17b-16e-instruct` (fotos)
4. Alertas de gasto en la consola. El consumo por turno es de 2 a 5 llamadas al LLM (bucle de herramientas + reintento del validador si aplica).
5. Si Groq cae: el agente usa el parser determinista (`fallback-parser`) para frases simples o pide reformular; nunca responde 500. Voz y fotos piden escribir el pedido.

### 3.3 Supabase (PostgreSQL)
1. Proyecto en la **misma región que Fly** (ver §6, región).
2. **Plan Pro** desde el piloto: el plan Free pausa proyectos inactivos y no tiene backups diarios.
3. Dos cadenas de conexión:
   - **Runtime** (la que usa la app): pooler en modo transacción, puerto 6543, con `?pgbouncer=true&connection_limit=5` → `DATABASE_URL` en Fly.
   - **Directa** (solo para `db push` y tareas de mantenimiento): puerto 5432. Prisma no tiene `directUrl` en `schema.prisma`, así que el `db push` se corre con `DATABASE_URL` apuntando a la directa en esa sesión.
4. Backups diarios (incluidos en Pro). Activar **PITR** cuando haya clientes pagando.
5. Contraseña de la BD solo en secretos de Fly y en el gestor de contraseñas del equipo.
6. **No** ejecutar el script de RLS de `deployment-strategy.md` (ver B6).

### 3.4 Fly.io (API)
1. `fly launch --no-deploy` en la raíz, app `closy-api`, región elegida (§6).
2. `fly.toml` mínimo:
   ```toml
   app = "closy-api"
   primary_region = "<región>"

   [build]
     dockerfile = "apps/api/Dockerfile"   # el de producción (B1)

   [env]
     NODE_ENV = "production"
     PORT = "3000"

   [http_service]
     internal_port = 3000
     force_https = true
     auto_stop_machines = "off"       # el outbox y el barrido corren en proceso
     auto_start_machines = true
     min_machines_running = 1

     [[http_service.checks]]
       grace_period = "30s"
       interval = "15s"
       method = "GET"
       path = "/health"
       timeout = "5s"

   [[vm]]
     size = "shared-cpu-1x"
     memory = "1gb"
   ```
3. Secretos: `fly secrets set DATABASE_URL=... GROQ_API_KEY=... ...` (lista completa en §4). Nunca en `fly.toml`.
4. Dominio: `fly certs add api.<dominio>` y registro CNAME/A en el DNS.
5. `auto_stop_machines = "off"`: si la máquina se apaga, el outbox no envía y el barrido de ráfagas no corre.

### 3.5 Vercel (dashboard)
1. Proyecto con root `apps/dashboard`, build `next build`.
2. Variables: `NEXT_PUBLIC_API_URL=https://api.<dominio>`, `NEXT_PUBLIC_FEATURES_MODE=mvp` y todos los `NEXT_PUBLIC_*_ENABLED=false` (la vertical no tiene UI propia; el dashboard sigue en modo MVP).
3. Dominio `dashboard.<dominio>`.

### 3.6 Login del dashboard (Google y Microsoft OIDC)
- **Google Cloud Console** → Credenciales → ID de cliente OAuth (web). URI de redirección: `https://api.<dominio>/auth/callback/google`. → `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`. Pantalla de consentimiento en modo producción.
- **Microsoft Entra ID** → Registro de aplicaciones (cuentas personales y de organización). Redirección: `https://api.<dominio>/auth/callback/microsoft`. → `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`.
- `AUTH_REDIRECT_URL=https://api.<dominio>`, `DASHBOARD_URL=https://dashboard.<dominio>`, `AUTH_COOKIE_DOMAIN=.<dominio>` (la cookie debe servir a `api.` y `dashboard.`), `CORS_ORIGINS=https://dashboard.<dominio>`.

### 3.7 Cloudflare R2 (imágenes de productos)
Opcional para arrancar (sin R2, la subida de imágenes responde 503 y `ver_foto_producto` dice que no hay foto). Guía: `docs/setup/cloudflare-r2-setup.md`. Bucket `closy-bot-products`, token con permiso de lectura/escritura solo a ese bucket, dominio público `cdn.<dominio>`.

### 3.8 DNS y dominio
| Registro | Apunta a |
|---|---|
| `api.<dominio>` | Fly.io (`fly certs add`) |
| `dashboard.<dominio>` | Vercel |
| `cdn.<dominio>` | R2 (opcional) |

### 3.9 Observabilidad (no está en el repo; recomendado)
- **Logs:** `fly logs` + envío a un agregador (Better Stack, Grafana Cloud o similar) vía log shipper de Fly.
- **Uptime:** monitor externo sobre `https://api.<dominio>/health` y `/health/db` cada minuto.
- **Errores:** Sentry u otro (requiere agregar SDK; opcional en el piloto).
- Los logs ya enmascaran teléfonos en la vertical. Deuda conocida: `CatalogService`/`ProductRepository` (legacy) loguean el texto de búsqueda del cliente.

### 3.10 Pasarela de pagos
**No aplica** a la vertical: el pago es efectivo o transferencia verificada por el encargado (`PAGADO`). El webhook de pagos legacy (`PAYMENT_WEBHOOK_SECRET`) solo se configura si se usa el flujo de link de pago del bot genérico.

---

## 4. Variables de entorno de producción (Fly)

Todas están declaradas en `apps/api/src/common/config/env.validation.ts`. 🔒 = secreto (`fly secrets set`).

| Variable | Valor en producción | Notas |
|---|---|---|
| `NODE_ENV` | `production` | |
| `PORT` | `3000` | |
| `LOG_LEVEL` | `info` | |
| 🔒 `DATABASE_URL` | pooler Supabase `:6543?pgbouncer=true&connection_limit=5` | |
| `CORS_ORIGINS` | `https://dashboard.<dominio>` | |
| `DASHBOARD_URL` | `https://dashboard.<dominio>` | requerido por Joi |
| `FEATURES_MODE` | `full` | requerido para la vertical (B8) |
| `DELIVERY_ENABLED` | `false` al primer deploy → `true` en el paso 6 de §5 | kill-switch de la vertical |
| `MULTI_CHANNEL_ENABLED`, `INSTAGRAM_ENABLED`, `PLAYBOOK_EDITOR_ENABLED`, `INDUSTRIES_ENABLED` | `false` | |
| `DELIVERY_LLM_MODEL` / `DELIVERY_STT_MODEL` / `DELIVERY_VISION_MODEL` | los de §3.2 | verificar disponibilidad |
| `DELIVERY_DEBOUNCE_MS` | `4000` | 0 desactiva el agrupado |
| 🔒 `GROQ_API_KEY` | key de producción | |
| `LLM_ENABLED` y flags `LLM_*` | según el bot legacy | no afectan a la vertical |
| `WHATSAPP_API_URL` | `https://graph.facebook.com` | |
| `WHATSAPP_API_VERSION` | `v27.0` (default del código, B4) | dejarla vacía usa el default; subirla solo tras revisar el changelog |
| `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` | **vacías** | multi-cliente: los tokens viven en `channels` |
| 🔒 `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | aleatorio largo | igual al configurado en Meta |
| 🔒 `WHATSAPP_APP_SECRET` | App Secret de Meta | sin él, la firma del webhook **no se valida** (el guard solo avisa) |
| 🔒 `CHANNEL_CREDENTIALS_KEY` | `openssl rand -base64 32` | **obligatoria** (B5): cifra los tokens de cada cliente. Guardar también en el gestor de contraseñas de la empresa: si se pierde, hay que reconectar cada WhatsApp |
| 🔒 `CHANNEL_CREDENTIALS_KEY_PREVIOUS` | vacía | solo durante una rotación (§4.1) |
| `WHATSAPP_SANDBOX` | `false` | nunca `true` en producción |
| `META_APP_ID` | ID de la app | |
| 🔒 `META_APP_SECRET` | App Secret (mismo que arriba) | |
| `META_CONFIG_ID` | ID de configuración de Embedded Signup | |
| `META_REDIRECT_URI` | `https://api.<dominio>/onboarding/whatsapp/callback` | solo deriva la URL del webhook; ya no es una URI de OAuth (S6.2) |
| 🔒 `GOOGLE_CLIENT_ID` / 🔒 `GOOGLE_CLIENT_SECRET` | §3.6 | |
| 🔒 `MICROSOFT_CLIENT_ID` / 🔒 `MICROSOFT_CLIENT_SECRET` | §3.6 | |
| `AUTH_REDIRECT_URL` | `https://api.<dominio>` | |
| `AUTH_COOKIE_DOMAIN` | `.<dominio>` | |
| `AUTH_SESSION_TTL_HOURS` | `24` | |
| `OUTBOX_DISPATCHER_ENABLED` | `true` | |
| `OUTBOX_BATCH_SIZE` / `OUTBOX_MAX_ATTEMPTS` | `10` / `5` | subir el batch al escalar (§7) |
| `CART_TTL_HOURS` | `24` | |
| `MESSAGE_HISTORY_DAYS` | `30` | retención (PII mínima) |
| 🔒 `R2_*` | §3.7 | opcional |

Checklist: el arranque falla si falta `DATABASE_URL`, `DASHBOARD_URL` o (con `NODE_ENV=production`) `CHANNEL_CREDENTIALS_KEY` (Joi). Revisar `fly logs` tras cada cambio de secretos (Fly reinicia la máquina).

### 4.1 Rotación de `CHANNEL_CREDENTIALS_KEY` (B5)
1. `fly secrets set CHANNEL_CREDENTIALS_KEY_PREVIOUS=<actual> CHANNEL_CREDENTIALS_KEY=$(openssl rand -base64 32)` (la app lee con ambas y escribe con la nueva).
2. `DATABASE_URL=<directa> CHANNEL_CREDENTIALS_KEY=<nueva> CHANNEL_CREDENTIALS_KEY_PREVIOUS=<anterior> npx tsx scripts/encrypt-channel-credentials.ts` (dry-run) y luego con `--apply`.
3. Repetir el dry-run: debe decir `0 con secretos por cifrar`. Entonces `fly secrets unset CHANNEL_CREDENTIALS_KEY_PREVIOUS`.

---

## 5. Paso a paso de la migración

### Fase 0 — Cuentas y trámites largos (empezar ya; corren en paralelo)
1. Verificación del negocio de Closy en Meta + App Review / Tech Provider (§3.1). Es lo más lento y depende de Meta.
2. Cuentas: Fly.io, Supabase (Pro), Vercel, Groq (pago), Google Cloud, Microsoft Entra, Cloudflare. Todas a nombre de la empresa, con 2FA y al menos 2 administradores.
3. Dominio y DNS bajo control del equipo.

### Fase 1 — Código listo para producción
1. Mergear #137 a `dev` (revisión humana; revisar D-041 y D-016) y luego a `main` según el flujo del repo.
2. Resolver **B1** (§2): mergear #161 tras `docker build`. B2 y B3 ya están resueltos (#160); B4 (Graph API v27.0) y B5 (cifrado de credenciales) también.
3. Generar `CHANNEL_CREDENTIALS_KEY` y guardarla en Fly y en el gestor de contraseñas (§4). Si la BD ya tiene canales de pruebas, correr `scripts/encrypt-channel-credentials.ts --apply` una vez.
4. CI recomendado (no existe en el repo): GitHub Actions con `tsc --noEmit`, `pnpm lint`, unit, e2e contra Postgres de servicio y `FEATURES_MODE=mvp` e2e; deploy a Fly solo desde `main`.

### Fase 2 — Infraestructura
1. Crear proyecto Supabase (región §6), guardar las dos cadenas de conexión.
2. Crear la app de Fly con el `fly.toml` de §3.4 y cargar los secretos de §4 con `DELIVERY_ENABLED=false`.
3. Crear el proyecto de Vercel y sus variables.
4. Configurar DNS y certificados.

### Fase 3 — Esquema de base de datos
1. Backup previo (si la BD ya tiene datos del bot legacy): `pg_dump` con la conexión directa.
2. Con la conexión **directa**:
   ```bash
   DATABASE_URL="<directa :5432>" pnpm db:generate
   DATABASE_URL="<directa :5432>" npx prisma db push --schema=prisma/schema.prisma
   ```
3. Si pide `--accept-data-loss`: es por el unique nuevo de `cart_items` (`[cartId, variantId, notes]`, superconjunto del anterior, D-016). No hay pérdida real. Revisar el mensaje: si menciona **cualquier otra** tabla o columna, **parar** y revisar.
4. Si la BD ya tiene comercios creados por login antes de #160, mover su email fuera del campo del teléfono (también se hace solo en su siguiente login):
   ```sql
   UPDATE merchants SET email = whatsapp_number, whatsapp_number = ''
   WHERE whatsapp_number LIKE '%@%' AND email IS NULL;
   ```
   Después, cada comercio configura el número del encargado (`ALTA-CLIENTE.md` paso 3).
5. No correr `db:seed:delivery` en producción (crea el comercio demo "Burger Barrio").

### Fase 4 — Primer deploy con la vertical apagada
1. `fly deploy`.
2. Verificar: `GET https://api.<dominio>/health` y `/health/db` → 200; `fly logs` sin errores de Joi; log "Meta signature guard enabled".
3. Dashboard: login con Google y con Microsoft funciona; la cookie se guarda para `.<dominio>`.
4. En este punto el comportamiento es el legacy (`DELIVERY_ENABLED=false`).

### Fase 5 — Webhook de Meta
1. En la app de Meta, guardar la Callback URL y el verify token (§3.1 paso 7). Meta hace un `GET` de verificación: debe responder el `hub.challenge`.
2. Suscribir los campos del webhook.
3. Probar con el número de prueba de la app (o con la herramienta de prueba de webhooks del MCP de Meta): un mensaje entrante debe aparecer en `fly logs` con firma válida.

### Fase 6 — Encender la vertical
1. `fly secrets set DELIVERY_ENABLED=true` (reinicia la máquina).
2. Solo cambia el comportamiento de comercios con `industry = restaurante`. Los demás siguen igual (RN-21, verificado con la suite en modo mvp).

### Fase 7 — Piloto interno
1. Dar de alta un restaurante de prueba propio siguiendo `ALTA-CLIENTE.md` completo, con un número real.
2. Correr la batería de pruebas de aceptación (`ALTA-CLIENTE.md` paso 8).
3. Revisar en la BD: `outbox_messages` sin `FAILED` inesperados; `whatsapp_template_states` con las 10 plantillas `APPROVED`/`UTILITY`.

### Fase 8 — Primer cliente real
1. Alta con `ALTA-CLIENTE.md`.
2. Primera semana con monitoreo diario (§8.2).

### Rollback (de menor a mayor impacto)
| Situación | Acción | Tiempo |
|---|---|---|
| La vertical se porta mal | `fly secrets set DELIVERY_ENABLED=false` → todos los restaurantes vuelven al bot legacy | ~1 min |
| Un restaurante con problemas | `UPDATE merchants SET status='paused' WHERE id=...` → el bot responde "Tienda en configuración" | inmediato |
| Deploy malo | `fly releases` → `fly deploy --image <imagen anterior>` | ~3 min |
| Datos dañados | Restaurar backup / PITR de Supabase | según tamaño |

---

## 6. Configuración mínima operativa (piloto: 1–10 restaurantes)

| Componente | Configuración | Por qué |
|---|---|---|
| **API (Fly)** | 1 máquina `shared-cpu-1x`, **1 GB RAM**, siempre encendida | Node + Nest + Prisma usan ~300–400 MB en reposo; una nota de voz (hasta 16 MB) o foto (hasta 10 MB) se procesa en memoria; margen para picos |
| **Región** | Recomendado: **la misma región de EE. UU. para Fly y Supabase** (p. ej. Fly `iad` + Supabase `us-east-1`) | Los clientes no se conectan a la API: llegan vía Meta. Las llamadas que pesan en la latencia son API → Groq (EE. UU., 2–5 por turno) y API ↔ BD. `deployment-strategy.md` eligió São Paulo (`gru`) por latencia a Meta; con el agente LLM, el costo dominante es Groq. **Decisión del owner: registrar en DECISIONS** |
| **Base de datos** | Supabase **Pro**, compute más pequeño del plan, pooler transacción, `connection_limit=5` por instancia | Volumen bajo; backups diarios; sin pausa por inactividad |
| **Groq** | Plan de pago, una key | Límites por minuto suficientes para picos de cena |
| **Dashboard** | Vercel (Hobby sirve al inicio; Pro si es uso comercial **(verificar términos)**) | |
| **R2** | 1 bucket | Opcional |
| **Monitoreo** | Uptime externo en `/health` y `/health/db` + alertas de logs (`ERROR`, `FAILED`, `429`) | |
| **Backups** | Diarios (Pro) + `pg_dump` semanal fuera de Supabase | |
| **Costo orientativo** | Fly ~US$7–15/mes, Supabase Pro US$25/mes, Vercel 0–20, Groq por uso, Meta: lo paga cada restaurante **(verificar precios vigentes)** | |

Disponibilidad: con una máquina, un reinicio o deploy deja la API caída unos segundos; Meta reintenta los webhooks, así que no se pierden mensajes, solo se retrasan. Para cero cortes en deploys, pasar a 2 máquinas (requiere B9).

---

## 7. Plan de escalado

### 7.1 Cómo estimar la carga
- Mensajes entrantes por minuto en hora pico ≈ `restaurantes × pedidos/hora en pico × ~10 mensajes por pedido ÷ 60`.
- Llamadas a Groq por minuto ≈ mensajes × 2–5 (con debounce, varios mensajes seguidos cuentan como un turno).
- Ejemplo: 50 restaurantes × 20 pedidos/hora × 10 ÷ 60 ≈ **170 mensajes/min** (~3/s) y **350–850 llamadas a Groq/min**. Comparar con los límites del plan de Groq **antes** de llegar ahí.

### 7.2 Métricas que disparan el escalado
| Métrica | Dónde se ve | Umbral para actuar |
|---|---|---|
| CPU / memoria de la máquina | `fly dashboard` / métricas | CPU > 70 % sostenido en pico, memoria > 80 % |
| Latencia del webhook (p95) | logs / APM | > 5 s |
| Outbox pendiente | `SELECT count(*) FROM outbox_messages WHERE status='PENDING' AND created_at < now() - interval '1 minute'` | > 0 de forma sostenida |
| Outbox fallido | `status='FAILED'` | cualquiera que no sea error de Meta del cliente |
| Errores 429 de Groq | logs | > 1 % de las llamadas |
| Conexiones a la BD | panel de Supabase | > 70 % del máximo del plan |

### 7.3 Etapas
| Etapa | Restaurantes | Infraestructura | Cambios de código |
|---|---|---|---|
| **Piloto** | 1–10 | §6 | B1 |
| **Crecimiento** | 10–50 | 2 máquinas `shared-cpu-2x` / 2 GB (alta disponibilidad, deploys sin corte); Supabase con compute mediano y PITR; Groq con límites ampliados; `OUTBOX_BATCH_SIZE=25` | B4–B6, **B9** (schedulers en una sola instancia o grupo `worker`), endpoint de API key (B7), CI con deploy |
| **Escala** | 50–300 | Separar procesos en Fly: grupo `web` (webhook + REST, 2–4 máquinas `performance-1x`) y grupo `worker` (schedulers + outbox, 1–2 máquinas). Supabase compute grande; réplica de lectura para reportes si hace falta | ACK asíncrono del webhook (guardar el mensaje y procesarlo en el worker vía tabla de entrada con `SKIP LOCKED`, mismo patrón que el outbox); límite de concurrencia/cola por comercio hacia Groq; cifrado de credenciales con KMS; métricas por comercio |
| **Más de 300** | — | Evaluar sharding por grupo de comercios o BD por tenant grande (ya previsto en `deployment-strategy.md`) | Según medición |

Lo que **no** hace falta agregar pronto: Redis, Kafka ni Kubernetes. PostgreSQL ya resuelve la cola (outbox) y la coordinación (ráfagas) con bloqueo atómico.

---

## 8. Operación

### 8.1 Despliegues
- Solo desde `main`, con CI en verde (tsc, lint, unit, e2e, e2e mvp).
- Cambios de schema: siempre aditivos (regla del proyecto). Antes de `db push`, backup y lectura del aviso de Prisma.
- Secretos: `fly secrets set` (reinicia). Rotar `GROQ_API_KEY`, `WHATSAPP_APP_SECRET` y credenciales OIDC al menos una vez al año o ante cualquier sospecha.

### 8.2 Monitoreo diario (piloto) / semanal (después)
| Qué | Cómo | Acción |
|---|---|---|
| Salud de la API | uptime `/health`, `/health/db` | si cae: `fly logs`, `fly machine restart` |
| Envíos fallidos | `outbox_messages` en `FAILED` por comercio | error de Meta del cliente (token vencido, número desconectado) → ver `ALTA-CLIENTE.md` troubleshooting |
| Estado de los canales | `GET /channels` y `GET /channels/:id/health` (dashboard del cliente) | `status` distinto de `connected` → reconectar con Embedded Signup |
| Plantillas | `whatsapp_template_states` por WABA | alguna fuera de `APPROVED`/`UTILITY` → el sistema ya dejó de usarla y avisó al encargado; corregir y re-registrar |
| Calidad del número | alertas `alerta_operacion` / webhook `phone_number_quality_update` | calidad baja → revisar quejas y volumen del restaurante |
| Validador de cifras | logs con `groundingFailures` | aumento → revisar prompt/modelo; nunca llega una cifra inválida al cliente |
| Groq | 429 / timeouts en logs | subir plan o límites |

### 8.3 Incidentes frecuentes
| Incidente | Efecto | Respuesta |
|---|---|---|
| Groq caído | el agente usa el parser determinista o pide reformular; voz/foto piden texto | esperar o cambiar de modelo vía `DELIVERY_*_MODEL` |
| Meta caído / webhook rechazado | los mensajes llegan con retraso (Meta reintenta) | verificar firma (`WHATSAPP_APP_SECRET`) y URL |
| Token de un cliente revocado | ese restaurante no envía ni descarga media (los demás siguen) | el cliente repite el Embedded Signup |
| Plantilla recategorizada a MARKETING | deja de usarse sola + alerta al encargado | corregir texto en el catálogo, re-registrar |
| Máquina caída | Fly la reinicia; Meta reintenta | revisar memoria (media grande) |

### 8.4 Datos y privacidad
- PII mínima: el teléfono se enmascara en logs; la dirección solo vive en `orders`; la media no se guarda.
- Retención: `MESSAGE_HISTORY_DAYS=30` (job diario).
- Solicitud de borrado de un cliente final: borrar sus conversaciones y anonimizar `orders.customer_phone`/dirección (procedimiento manual por SQL hoy).

---

## 9. Gestión de clientes (modelo multi-tenant)

### 9.1 Qué es "un cliente" en el sistema
| Pieza | Dónde | Quién la crea |
|---|---|---|
| Comercio | `merchants` (`industry = restaurante`, `status`, `whatsapp_number` del encargado) | login en el dashboard + operador |
| Canal WhatsApp | `channels` (token, `phoneNumberId`, `wabaId`, estado del webhook) | Embedded Signup |
| Configuración comercial | `merchant_configs` (`paymentMethods`, `returnPolicy`, `deliveryConfig`) | operador o restaurante vía API |
| FAQ | `merchants.playbook_config.faqs` | operador vía API |
| Catálogo | `categories`, `products`, `product_variants` | CSV o API |
| Plantillas | en Meta (por WABA) + `whatsapp_template_states` | script en el alta |
| Pedidos, carritos, conversaciones | tablas con `merchant_id` | el bot |

Todo está aislado por `merchant_id` en cada consulta. Un comercio no ve datos de otro (cubierto por los tests e2e de multi-tenancy).

### 9.2 Ciclo de vida
```
onboarding ──(canal + catálogo + config completos → POST /onboarding/activate)──► active
active ──(pausa temporal: UPDATE status='paused')──► paused ──► active
active ──(baja)──► paused + canal desactivado + WABA desvinculado + retención de datos
```
- `onboarding`/`paused`: el bot responde "Tienda en configuración. Por favor intenta más tarde."
- Cierre del día a día (no es pausa): el encargado escribe `cerrar tienda` / `abrir tienda`.

### 9.3 Costos por cliente
- **Meta:** lo paga cada restaurante (su WABA).
- **Groq:** compartido por la plataforma. Para atribuirlo, contar turnos por `merchant_id` (logs) — no hay medición por comercio en el código hoy.
- **Infraestructura:** fija por etapa (§6–§7).
- Base de cobro sugerida por la spec: **pedidos facturables** (`reporte mes`), con el criterio D-041 pendiente de validar.

### 9.4 Límites operativos por cliente (configurables en `deliveryConfig`)
`maxOrderAmountWithoutHuman` (300.000 COP por defecto), `maxQtyPerLine` (20), `maxLines` (15), `notifications.maxBusinessInitiatedPerOrder` (6). Ver `ALTA-CLIENTE.md` paso 7.

---

## 10. Checklist de salida a producción

- [ ] B1 Dockerfile de producción (B2 y B3 resueltos en #160)
- [x] Versión de Graph API vigente: v27.0 por defecto (B4, resuelto en el código)
- [ ] `CHANNEL_CREDENTIALS_KEY` generada, cargada en Fly y guardada en el gestor de contraseñas (B5); la app no arranca en producción sin ella
- [ ] Verificación del negocio de Closy + App Review / Tech Provider aprobados; app en modo Live
- [ ] Supabase Pro en la región elegida; backups activos
- [ ] Fly con `fly.toml` de §3.4, secretos de §4, health checks en verde
- [ ] Vercel + login Google y Microsoft funcionando con cookie en `.<dominio>`
- [ ] `db push` aplicado (aviso revisado)
- [ ] Webhook verificado y con los 4 campos suscritos; log de firma válida
- [ ] `FEATURES_MODE=full`, `DELIVERY_ENABLED=true`, resto de flags B2 en `false`
- [ ] `WHATSAPP_ACCESS_TOKEN` y `WHATSAPP_PHONE_NUMBER_ID` vacías
- [ ] Piloto interno completo (`ALTA-CLIENTE.md` paso 8 en verde)
- [ ] Monitoreo de uptime y alertas de logs activos
- [ ] Rollback probado (`DELIVERY_ENABLED=false` y vuelta)
