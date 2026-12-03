/**
 * S6.1 — Embedded Signup v5 de WhatsApp con el SDK de JS de Facebook.
 *
 * Meta retiró las versiones v2/v3 el 15-oct-2026 y la versión solo se elige con
 * `extras.version` en `FB.login` (el redirect OAuth no la soporta). La v5 activa por defecto
 * el onboarding de números de la WhatsApp Business app (coexistencia): aquí se desactiva.
 *
 * Flujo: `FB.login` devuelve el `code` (TTL 5 min) y la ventana de Meta emite el session
 * info (`message`, `type: "WA_EMBEDDED_SIGNUP"`). Con `FINISH` + `code`, el dashboard llama a
 * `POST /onboarding/whatsapp/complete`.
 */
import type { CompleteWhatsAppSignupRequest } from './api';

export const FACEBOOK_SDK_URL = 'https://connect.facebook.net/en_US/sdk.js';

export const EMBEDDED_SIGNUP_EXTRAS = {
  setup: {},
  version: 'v5',
  features: [{ name: 'whatsapp_business_app_onboarding', enabled: false }],
} as const;

export type SessionInfoEvent =
  | {
      kind: 'finish';
      phoneNumberId: string;
      wabaId: string;
      businessId?: string;
      isOnBizApp: boolean;
    }
  | { kind: 'cancel'; currentStep?: string }
  | { kind: 'error'; errorMessage?: string; errorCode?: number; sessionId?: string };

/** Solo se aceptan mensajes de https://facebook.com o de un subdominio. */
export function isFacebookOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      url.protocol === 'https:' &&
      (url.hostname === 'facebook.com' || url.hostname.endsWith('.facebook.com'))
    );
  } catch {
    return false;
  }
}

const asString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;

/** Parsea el session info de Embedded Signup; `null` si el mensaje no es de Embedded Signup. */
export function parseSessionInfoEvent(raw: unknown): SessionInfoEvent | null {
  let msg: unknown = raw;
  if (typeof raw === 'string') {
    try {
      msg = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!msg || typeof msg !== 'object') return null;
  const { type, event, data } = msg as { type?: unknown; event?: unknown; data?: unknown };
  if (type !== 'WA_EMBEDDED_SIGNUP' || typeof event !== 'string') return null;
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;

  if (event.startsWith('FINISH')) {
    const phoneNumberId = asString(d.phone_number_id);
    const ids = Array.isArray(d.messaging_account_ids) ? d.messaging_account_ids : [];
    // v5 usa messaging_account_ids; waba_id queda como respaldo para sesiones v4.
    const wabaId = asString(ids[0]) ?? asString(d.waba_id);
    if (!phoneNumberId || !wabaId) return null;
    return {
      kind: 'finish',
      phoneNumberId,
      wabaId,
      businessId: asString(d.business_id),
      isOnBizApp: d.is_on_biz_app === true || event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
    };
  }
  if (event === 'CANCEL') return { kind: 'cancel', currentStep: asString(d.current_step) };
  if (event === 'ERROR') {
    return {
      kind: 'error',
      errorMessage: asString(d.error_message),
      errorCode: typeof d.error_code === 'number' ? d.error_code : undefined,
      sessionId: asString(d.session_id),
    };
  }
  return null;
}

export function buildCompleteRequest(
  code: string,
  finish: Extract<SessionInfoEvent, { kind: 'finish' }>,
  state: string,
): CompleteWhatsAppSignupRequest {
  return {
    code,
    phoneNumberId: finish.phoneNumberId,
    wabaId: finish.wabaId,
    businessId: finish.businessId,
    isOnBizApp: finish.isOnBizApp,
    state,
  };
}

// ─── SDK de JS ──────────────────────────────────────────────────────────────

interface FbLoginResponse {
  authResponse?: { code?: string } | null;
  status?: string;
}
interface FacebookSdk {
  init(opts: { appId: string; autoLogAppEvents?: boolean; xfbml?: boolean; version: string }): void;
  login(cb: (response: FbLoginResponse) => void, opts: Record<string, unknown>): void;
}
declare global {
  interface Window {
    FB?: FacebookSdk;
    fbAsyncInit?: () => void;
  }
}

let sdkPromise: Promise<FacebookSdk> | null = null;
let initializedAppId: string | null = null;

/** Carga e inicializa el SDK una sola vez (`FB.init` con el App ID y la versión de Graph). */
export function loadFacebookSdk(appId: string, graphApiVersion: string): Promise<FacebookSdk> {
  const init = (fb: FacebookSdk) => {
    if (initializedAppId !== appId) {
      fb.init({ appId, autoLogAppEvents: true, xfbml: false, version: graphApiVersion });
      initializedAppId = appId;
    }
    return fb;
  };
  if (window.FB) return Promise.resolve(init(window.FB));
  if (!sdkPromise) {
    sdkPromise = new Promise<FacebookSdk>((resolve, reject) => {
      window.fbAsyncInit = () => {
        if (window.FB) resolve(window.FB);
        else reject(new EmbeddedSignupError('sdk_load_failed'));
      };
      const script = document.createElement('script');
      script.src = FACEBOOK_SDK_URL;
      script.async = true;
      script.defer = true;
      script.crossOrigin = 'anonymous';
      script.onerror = () => {
        sdkPromise = null;
        reject(new EmbeddedSignupError('sdk_load_failed'));
      };
      document.body.appendChild(script);
    });
  }
  return sdkPromise.then(init);
}

export type EmbeddedSignupErrorReason =
  | 'sdk_load_failed'
  | 'cancelled'
  | 'meta_error'
  | 'no_code'
  | 'no_session_info';

export class EmbeddedSignupError extends Error {
  constructor(
    public readonly reason: EmbeddedSignupErrorReason,
    public readonly detail?: { currentStep?: string; errorMessage?: string; errorCode?: number },
  ) {
    super(reason);
    this.name = 'EmbeddedSignupError';
  }
}

/** Espera tras el callback de `FB.login` por si el session info llega después. */
const SESSION_INFO_GRACE_MS = 3000;

/**
 * Abre Embedded Signup. Llamar **sincrónicamente** desde el click (el SDK ya debe estar
 * cargado), o el navegador bloquea la ventana. Resuelve con el `code` y el FINISH.
 */
export function launchEmbeddedSignup(
  fb: FacebookSdk,
  configId: string,
): Promise<{ code: string; finish: Extract<SessionInfoEvent, { kind: 'finish' }> }> {
  return new Promise((resolve, reject) => {
    let code: string | null = null;
    let loginDone = false;
    let info: SessionInfoEvent | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      window.removeEventListener('message', onMessage);
      if (timer) clearTimeout(timer);
    };
    const settle = () => {
      if (info?.kind === 'cancel' || info?.kind === 'error') {
        cleanup();
        reject(
          new EmbeddedSignupError(info.kind === 'cancel' ? 'cancelled' : 'meta_error', {
            currentStep: info.kind === 'cancel' ? info.currentStep : undefined,
            errorMessage: info.kind === 'error' ? info.errorMessage : undefined,
            errorCode: info.kind === 'error' ? info.errorCode : undefined,
          }),
        );
        return;
      }
      if (!loginDone) return;
      if (info?.kind === 'finish' && code) {
        cleanup();
        resolve({ code, finish: info });
        return;
      }
      if (info?.kind === 'finish' && !code) {
        // Cerrar con la X en la pantalla final envía el session info pero no el código.
        cleanup();
        reject(new EmbeddedSignupError('no_code'));
        return;
      }
      if (!timer) {
        timer = setTimeout(() => {
          cleanup();
          reject(new EmbeddedSignupError(code ? 'no_session_info' : 'cancelled'));
        }, SESSION_INFO_GRACE_MS);
      }
    };
    const onMessage = (event: MessageEvent) => {
      if (!isFacebookOrigin(event.origin)) return;
      const parsed = parseSessionInfoEvent(event.data);
      if (!parsed) return;
      info = parsed;
      settle();
    };

    window.addEventListener('message', onMessage);
    fb.login(
      (response) => {
        code = response.authResponse?.code ?? null;
        loginDone = true;
        settle();
      },
      {
        config_id: configId,
        response_type: 'code',
        override_default_response_type: true,
        extras: EMBEDDED_SIGNUP_EXTRAS,
      },
    );
  });
}
