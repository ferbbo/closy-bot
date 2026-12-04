# Meta Embedded Signup - Setup Guide

> **PR-13**: WhatsApp Channel Onboarding via Meta Embedded Signup OAuth Flow
> **S6.1 (2026-12)**: migrado a **Embedded Signup v5** con el SDK de JS de Facebook, coexistencia desactivada, registro del número (`/register`) y creación de las plantillas del catálogo.

This guide covers the setup for merchant self-service WhatsApp channel onboarding using Meta's Embedded Signup feature.

> **Por qué cambió (S6.1).** Meta dio de baja Embedded Signup v2/v3 el 15-oct-2026. La versión solo se elige con `extras.version` en `FB.login` (SDK de JS); el redirect a `dialog/oauth` no la soporta. El dashboard ahora lanza el flujo con el SDK y cierra el alta con `POST /onboarding/whatsapp/complete`. `GET /start` y `GET /callback` siguen existiendo sin cambios (flujo legacy), pero el dashboard ya no los usa.

### Flujo v5 (resumen)

1. El dashboard pide `GET /onboarding/whatsapp/embedded-signup/config` → `{ appId, configId, graphApiVersion, state }` y la cookie `meta_oauth_state`.
2. Carga `https://connect.facebook.net/en_US/sdk.js`, hace `FB.init({ appId, version: graphApiVersion })` y, en el click, `FB.login` con:
   ```js
   {
     config_id: configId,
     response_type: 'code',
     override_default_response_type: true,
     extras: {
       setup: {},
       version: 'v5',
       features: [{ name: 'whatsapp_business_app_onboarding', enabled: false }], // sin coexistencia
     },
   }
   ```
3. Escucha el session info (`message` de `https://*.facebook.com`, `type: "WA_EMBEDDED_SIGNUP"`): `FINISH` trae `phone_number_id`, `messaging_account_ids` (= WABA ID), `business_id`, `is_on_biz_app`; `CANCEL` (`current_step`) y `ERROR` (`error_message`, `error_code`) se muestran en la UI.
4. Con `FINISH` + `code` (TTL 5 min) llama a `POST /onboarding/whatsapp/complete`. La API, en este orden: valida el state → rechaza `is_on_biz_app: true` → canjea el código (`GET /oauth/access_token`, sin `redirect_uri`) → lee la WABA y busca el `phone_number_id` del session info → crea/actualiza el canal → `POST /{WABA_ID}/subscribed_apps` → `POST /{PHONE_NUMBER_ID}/register` con PIN de 6 dígitos → crea las 10 plantillas utility del catálogo (solo vertical de domicilios activa y comercio `restaurante`).

## Prerequisites

- A Meta (Facebook) Developer Account
- A Meta App with WhatsApp Business Platform access
- Access to Meta Business Manager

## 1. Create Meta App

1. Go to [Meta for Developers](https://developers.facebook.com/)
2. Navigate to "My Apps" → "Create App"
3. Select "Business" as the app type
4. Fill in app details and create the app

## 2. Enable WhatsApp Business Platform

1. In your app dashboard, go to "Add Products"
2. Find "WhatsApp" and click "Set Up"
3. Complete the WhatsApp Business Platform setup wizard

## 3. Configure Embedded Signup

### 3.1 Create Configuration

1. In your app dashboard, go to **Facebook Login for Business → Configurations** and click **Create configuration**.
2. Choose login variation **WhatsApp Embedded Signup** and the product **Cloud API**.
3. Permissions: `whatsapp_business_management` and `whatsapp_business_messaging`.
4. Click "Create" and note down your **Configuration ID** → `META_CONFIG_ID`.

> Esta configuración la crea el owner en Meta (no se hace con código).

### 3.3 Allowed Domains del SDK de JS (S6.1)

El dashboard usa el SDK de JS, así que Meta exige que su dominio esté autorizado:

1. **Facebook Login for Business → Settings** (o *Facebook Login → Settings*): **Login with the JavaScript SDK = Yes**.
2. **Allowed Domains for the JavaScript SDK**: agregar el dominio público del dashboard (p. ej. `https://app.closy.co`). Para probar en local, usar un túnel https (ngrok) o el dominio de staging y agregarlo también.

> También es un paso manual del owner en Meta.

### 3.2 Get App Credentials

1. Go to **Settings → Basic** in your app dashboard
2. Note down:
   - **App ID**
   - **App Secret** (click "Show" to reveal)

## 4. Configure Environment Variables

Add the following to your `.env` file:

```bash
# PR-13: Meta Embedded Signup (WhatsApp Channel Onboarding)
META_APP_ID="your-meta-app-id"
META_APP_SECRET="your-meta-app-secret"
META_CONFIG_ID="your-config-id"
META_REDIRECT_URI="https://yourdomain.com/onboarding/whatsapp/callback"
```

**Important Notes:**

- El flujo v5 (S6.1) solo necesita `META_APP_ID`, `META_APP_SECRET`, `META_CONFIG_ID` y `WHATSAPP_API_VERSION` (la versión de Graph que se pasa a `FB.init` y se usa en las llamadas). No hay variables nuevas.
- `META_REDIRECT_URI` solo lo usa el flujo legacy (`/start` + `/callback`) y para derivar la URL del webhook (`…/webhooks/whatsapp`); mantenlo apuntando a la API.
- `META_REDIRECT_URI` must be the **complete callback URL** including protocol and path
- This URL must be added to your Meta App's redirect URI allowlist (see next section)
- For development, you can use `http://localhost:3000/onboarding/whatsapp/callback`

## 5. Configure OAuth Redirect URIs in Meta App

> Solo para el flujo legacy (`GET /start` → `GET /callback`). El flujo v5 canjea el código del SDK de JS sin `redirect_uri`.

1. Go to your app dashboard → **Settings → Basic**
2. Scroll to **"OAuth Redirect URIs"** (or add under Products → Facebook Login → Settings)
3. Click "Add Platform" → "Website"
4. Add your callback URL:
   - Production: `https://yourdomain.com/onboarding/whatsapp/callback`
   - Development: `http://localhost:3000/onboarding/whatsapp/callback`
5. Save changes

## 6. Webhook Configuration

The onboarding flow will automatically subscribe webhooks for the connected WhatsApp Business Account. Ensure your webhook endpoint is configured:

1. In your app dashboard, go to **WhatsApp → Configuration → Webhook Configuration**
2. Set **Callback URL**: `https://yourdomain.com/webhooks/whatsapp`
3. Set **Verify Token**: Your `WHATSAPP_WEBHOOK_VERIFY_TOKEN` value
4. Subscribe to webhook fields:
   - `messages`
   - `message_status` (optional for delivery receipts)

## 7. Test the Flow

### 7.1 Start Development Server

```bash
pnpm dev
```

### 7.2 Launch Embedded Signup v5

1. Ensure you have a merchant session (authenticated via `/auth/google` or `/auth/microsoft`).
2. In the dashboard: onboarding → paso **Canal**, or **Canales** (empty state) → **Conectar WhatsApp**. The Meta window opens (SDK de JS, v5).
3. In Meta: business portfolio → WhatsApp Business account → **un número que no esté en la WhatsApp Business app** → display name → verification code → permissions → **Finalizar**.
4. The dashboard calls `POST /onboarding/whatsapp/complete` and advances when the channel is `connected`.

Sin Meta real (tests y demo): los e2e `test/whatsapp-onboarding.e2e-spec.ts` corren todo el flujo contra el Meta Sandbox (`apps/api/test/meta-sandbox/`): canje, WABA, `subscribed_apps`, `register` y plantillas.

### 7.3 Verify Channel Creation

Check the database:

```sql
SELECT id, merchant_id, type, external_id, waba_id, status, webhook_subscribed
FROM channels
WHERE type = 'WHATSAPP'
ORDER BY created_at DESC
LIMIT 1;
```

Expected result:
- `status`: `connected` (`error` si falló el registro del número; ver §8)
- `webhook_subscribed`: `true`
- `waba_id`: Your WABA ID
- `credentials->>'phoneRegistered'`: `true`

## 8. Troubleshooting

### State Mismatch (403 Forbidden)

**Issue**: Callback returns 403 with "Invalid state parameter (CSRF protection)"

**Causes**:
- Cookie `meta_oauth_state` expired (5 min TTL)
- Browser blocked cookies (sameSite/secure settings)
- Multiple OAuth flows started simultaneously

**Solution**:
- Restart the flow from `/onboarding/whatsapp/start`
- Check browser console for cookie warnings
- Ensure `NODE_ENV=production` sets `secure: true` for cookies

### Phone Number Already Connected (409 Conflict)

**Issue**: Callback returns 409 with "Phone number already connected to another merchant"

**Cause**: The `phone_number_id` is already linked to a different merchant

**Solution**:
- Use a different WhatsApp number
- Or disconnect the number from the other merchant first

### Webhook Subscription Failed

**Issue**: Channel created with `webhook_subscribed: false` and `status_reason` contains error

**Causes**:
- Invalid `WHATSAPP_WEBHOOK_VERIFY_TOKEN`
- Webhook URL not reachable from Meta servers
- Incorrect permissions on WABA

**Solution**:
1. Check webhook configuration in Meta App Dashboard
2. Ensure your server is publicly accessible (use ngrok for local dev)
3. Use the retry endpoint: `POST /onboarding/whatsapp/:channelId/subscribe-webhook`

### Coexistence not supported (400 `coexistence_not_supported`)

El número elegido está en la WhatsApp Business app (`is_on_biz_app: true`). Closy no soporta coexistencia: el flujo se lanza con `whatsapp_business_app_onboarding` desactivado y la API rechaza el alta sin registrar el número ni crear el canal. Usar un número que no esté en la app (o borrar la cuenta de la app en ese número primero).

### Invalid code (400 `invalid_code`)

El código de `FB.login` vence a los 5 minutos y se usa una sola vez. Repetir **Conectar WhatsApp**.

### Phone registration failed (`status: error`)

`POST /{PHONE_NUMBER_ID}/register` falló (p. ej. el número ya tenía un PIN de verificación en dos pasos distinto). El canal queda `status: error` con `status_reason = "Phone registration failed: …"` y `credentials.phoneRegistered = false`. El PIN usado está en `credentials.registrationPin`; reintentar:

```bash
curl -X POST "http://localhost:3000/onboarding/whatsapp/{channelId}/register-phone" \
  -H "Cookie: session_id=your-session-id"
```

Si el número tenía otro PIN, el cliente debe desactivar la verificación en dos pasos en WhatsApp Manager (o darnos el PIN) antes de reintentar.

### Retry Webhook Subscription

If webhook subscription failed during onboarding, you can manually retry:

```bash
curl -X POST "http://localhost:3000/onboarding/whatsapp/{channelId}/subscribe-webhook" \
  -H "Cookie: session_id=your-session-id"
```

**Note**: This endpoint is rate-limited to 5 requests per minute per merchant.

## 9. Production Checklist

Before going to production, ensure:

- [ ] Configuración de Facebook Login for Business tipo **Embedded Signup** con **Cloud API** creada y su ID en `META_CONFIG_ID`
- [ ] Dominio del dashboard en **Allowed Domains for the JavaScript SDK**
- [ ] `META_APP_ID`, `META_APP_SECRET`, `META_CONFIG_ID` are set in production environment
- [ ] `META_REDIRECT_URI` points to your production callback URL
- [ ] Production callback URL is added to Meta App's OAuth Redirect URIs allowlist
- [ ] Webhook URL is publicly accessible and configured in Meta App Dashboard
- [ ] `NODE_ENV=production` is set (enables `secure: true` for cookies)
- [ ] `AUTH_REDIRECT_URL` is set to your production domain
- [ ] SSL/TLS certificate is valid for your domain
- [ ] Rate limiting is configured appropriately (default: 5 req/min per merchant)

## 10. Security Considerations

### Anti-CSRF Protection

The flow uses a `state` parameter stored in an httpOnly cookie with 5-minute TTL. This prevents:
- Cross-Site Request Forgery (CSRF) attacks
- Replay attacks (expired state cookies)

### Credentials Storage

Channel credentials (`accessToken`, `wabaId`, `phoneNumberId`, `appSecret`, and since S6.1 `businessId`, `registrationPin`, `phoneRegistered`) are stored in the `credentials` JSON field. ⚠️ `registrationPin` is the number's two-step verification PIN: treat it like the token (never log it).

**TODO**: Encrypt credentials at rest using a key management service (planned for future PR).

### Rate Limiting

The retry webhook endpoint is rate-limited to prevent abuse:
- **Limit**: 5 requests per minute per merchant
- **Scope**: Per merchant (not global)
- **Response**: 429 Too Many Requests if limit exceeded

## 11. API Reference

### Endpoints

#### `GET /onboarding/whatsapp/embedded-signup/config` (S6.1)

**Auth**: Required (SessionAuthGuard)

**Response 200**:
```json
{ "appId": "123", "configId": "456", "graphApiVersion": "v21.0", "state": "uuid-v4" }
```

**Cookies Set**: `meta_oauth_state` (= `state`), httpOnly, sameSite=lax, 5min TTL.

```bash
curl -i "$API/onboarding/whatsapp/embedded-signup/config" -H "Cookie: session_id=$SID"
```

---

#### `POST /onboarding/whatsapp/complete` (S6.1)

**Auth**: Required (SessionAuthGuard) + cookie `meta_oauth_state` igual a `state`.

**Body** (del `code` de `FB.login` y el session info `FINISH`):
```json
{
  "code": "AQB…",
  "phoneNumberId": "106540352242922",
  "wabaId": "524126980791429",
  "businessId": "2729063490586005",
  "isOnBizApp": false,
  "state": "uuid-v4"
}
```
`wabaId` = `messaging_account_ids[0]`. `businessId` e `isOnBizApp` son opcionales.

**Response 200**:
```json
{
  "channelId": "ck…",
  "displayName": "Burger Barrio",
  "status": "connected",
  "statusReason": null,
  "webhookSubscribed": true,
  "templates": { "created": ["pedido_confirmado", "…"], "existing": [], "failed": [] }
}
```
`status: "error"` + `statusReason: "Phone registration failed: …"` si falló `/register` (el canal existe; reintentar con `register-phone`). `templates` es `null` si la vertical de domicilios está apagada o el comercio no es `restaurante`.

**Errors**:
- `400`: body inválido · `{ "reason": "invalid_code" }` · `{ "reason": "coexistence_not_supported" }` · `phone_number_id … not found in WABA …`
- `403 Forbidden`: state mismatch (CSRF) · multi-canal en modo MVP
- `409 Conflict`: número conectado a otro comercio
- `502 Bad Gateway`: `{ "reason": "waba_fetch_failed" }`

```bash
curl -X POST "$API/onboarding/whatsapp/complete" \
  -H "Cookie: session_id=$SID; meta_oauth_state=$STATE" -H "Content-Type: application/json" \
  -d '{"code":"'$CODE'","phoneNumberId":"'$PHONE_ID'","wabaId":"'$WABA_ID'","state":"'$STATE'"}'
```

---

#### `POST /onboarding/whatsapp/:channelId/register-phone` (S6.1)

**Auth**: Required (SessionAuthGuard) · **Rate Limit**: 5 req/min

Reintenta `POST /{PHONE_NUMBER_ID}/register` con el PIN guardado. **Response 201**: `{ "success": true, "message": "Phone number registered" }` o `{ "success": false, "message": "Meta API error: …" }`. `404` si el canal no es del comercio.

---

#### `GET /onboarding/whatsapp/start` (legacy)

**Auth**: Required (SessionAuthGuard)

**Response**: 302 redirect to Meta OAuth URL

**Cookies Set**:
- `meta_oauth_state`: UUID v4, httpOnly, sameSite=lax, 5min TTL

---

#### `GET /onboarding/whatsapp/callback` (legacy)

**Auth**: Required (SessionAuthGuard)

**Query Parameters**:
- `code` (string): Authorization code from Meta
- `state` (string): State parameter for CSRF protection

**Success**: 200 HTML que hace `window.opener.postMessage({ type: 'whatsapp-connected', channelId })` y cierra la ventana.

**Errors**:
- `403 Forbidden`: State mismatch (CSRF protection)
- `409 Conflict`: Phone number already connected to another merchant
- 200 HTML con `whatsapp-error` (`invalid_code`, `waba_fetch_failed`, …) para otros errores

No registra el número ni crea plantillas: usa `phone_numbers[0]` de la WABA y solo sirve para versiones de Embedded Signup que Meta ya retiró.

---

#### `POST /onboarding/whatsapp/:channelId/subscribe-webhook`

**Auth**: Required (SessionAuthGuard)

**Rate Limit**: 5 requests per minute per merchant

**Response**:
```json
{
  "success": true,
  "message": "Webhook subscription successful"
}
```

**Errors**:
- `403 Forbidden`: Channel not owned by merchant
- `404 Not Found`: Channel not found
- `429 Too Many Requests`: Rate limit exceeded

---

## 12. Further Reading

- [Embedded Signup v5](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/version-5)
- [Embedded Signup implementation (launch + session logging)](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/implementation)
- [Onboarding customers as a Tech Provider (token, subscribed_apps, register)](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-customers-as-a-tech-provider)
- [Meta Embedded Signup Documentation](https://developers.facebook.com/docs/whatsapp/embedded-signup)
- [WhatsApp Cloud API Documentation](https://developers.facebook.com/docs/whatsapp/cloud-api)
- [OAuth 2.0 Authorization Code Flow](https://oauth.net/2/grant-types/authorization-code/)

---

**Last Updated**: S6.1 (Embedded Signup v5)  
**Next Steps**: See PR-14 for Channel Health + Status Management (auto-healing, diagnostics)
