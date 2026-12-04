'use client';

/**
 * S6.1 — Hook compartido por el paso "Canal" del onboarding y la pantalla de canales vacía.
 * Prepara el SDK al montar, lanza Embedded Signup v5 en el click y cierra el alta en la API.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type CompleteWhatsAppSignupResponse, type EmbeddedSignupConfig } from './api';
import {
  buildCompleteRequest,
  EmbeddedSignupError,
  launchEmbeddedSignup,
  loadFacebookSdk,
} from './meta-embedded-signup';

export type EmbeddedSignupStatus = 'loading' | 'ready' | 'connecting' | 'completing' | 'unavailable';

export interface EmbeddedSignupFailure {
  /** Código estable para soporte (p. ej. `cancelled`, `invalid_code`, `coexistence_not_supported`). */
  reason: string;
  /** Mensaje para el usuario, en español. */
  message: string;
}

const MESSAGES: Record<string, string> = {
  cancelled: 'No completaste la conexión en la ventana de Meta. Puedes intentarlo de nuevo.',
  no_code:
    'Cerraste la ventana de Meta antes de terminar. Vuelve a conectar y pulsa "Finalizar" al final.',
  no_session_info: 'Meta no confirmó qué número conectaste. Intenta de nuevo.',
  sdk_load_failed:
    'No se pudo cargar el conector de Meta. Revisa bloqueadores de anuncios o tu conexión y recarga la página.',
  invalid_code: 'Meta rechazó la autorización (pudo vencer). Vuelve a conectar WhatsApp.',
  coexistence_not_supported:
    'Ese número está en la app WhatsApp Business. Closy aún no soporta coexistencia: usa un número que no esté en la app.',
  waba_fetch_failed: 'No pudimos leer tu cuenta de WhatsApp Business en Meta. Intenta de nuevo.',
};

function toFailure(error: unknown): EmbeddedSignupFailure {
  if (error instanceof EmbeddedSignupError) {
    if (error.reason === 'meta_error') {
      const code = error.detail?.errorCode ? ` (código ${error.detail.errorCode})` : '';
      return {
        reason: 'meta_error',
        message: `Meta reportó un error: ${error.detail?.errorMessage ?? 'error desconocido'}${code}.`,
      };
    }
    if (error.reason === 'cancelled' && error.detail?.currentStep) {
      return {
        reason: 'cancelled',
        message: `${MESSAGES.cancelled} (Te quedaste en el paso ${error.detail.currentStep}).`,
      };
    }
    return { reason: error.reason, message: MESSAGES[error.reason] ?? error.message };
  }
  if (error instanceof ApiError) {
    if (error.status === 409) {
      return { reason: 'phone_in_use', message: 'Ese número ya está conectado a otro comercio.' };
    }
    if (error.status === 403) {
      return {
        reason: 'forbidden',
        message: `${error.message}. Recarga la página y vuelve a intentarlo.`,
      };
    }
    const reason = error.reason ?? `http_${error.status}`;
    return { reason, message: MESSAGES[reason] ?? error.message };
  }
  return { reason: 'unknown_error', message: 'Error inesperado al conectar WhatsApp.' };
}

function registrationFailure(detail: string | null): EmbeddedSignupFailure {
  return {
    reason: 'phone_registration_failed',
    message: `Conectamos tu cuenta, pero Meta no registró el número${
      detail ? ` (${detail})` : ''
    }. Reintenta el registro; si sigue fallando, contacta a soporte.`,
  };
}

export function useWhatsAppEmbeddedSignup(options: {
  onConnected: (result: CompleteWhatsAppSignupResponse) => void;
}) {
  const { onConnected } = options;
  const [status, setStatus] = useState<EmbeddedSignupStatus>('loading');
  const [failure, setFailure] = useState<EmbeddedSignupFailure | null>(null);
  const configRef = useRef<EmbeddedSignupConfig | null>(null);
  const sdkRef = useRef<Awaited<ReturnType<typeof loadFacebookSdk>> | null>(null);
  const pendingRef = useRef<CompleteWhatsAppSignupResponse | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .getEmbeddedSignupConfig()
      .then(async (config) => {
        const fb = await loadFacebookSdk(config.appId, config.graphApiVersion);
        if (!alive) return;
        configRef.current = config;
        sdkRef.current = fb;
        setStatus('ready');
      })
      .catch((error: unknown) => {
        if (!alive) return;
        setStatus('unavailable');
        setFailure(toFailure(error));
      });
    return () => {
      alive = false;
    };
  }, []);

  const connect = useCallback(() => {
    const fb = sdkRef.current;
    const config = configRef.current;
    if (!fb || !config) return;
    setFailure(null);
    setStatus('connecting');

    // FB.login se llama en el mismo tick del click (si no, el navegador bloquea la ventana).
    const signup = launchEmbeddedSignup(fb, config.configId);
    // state fresco (la cookie dura 5 min y el usuario pudo tardar en hacer click).
    const freshConfig = api.getEmbeddedSignupConfig();

    void (async () => {
      try {
        const { code, finish } = await signup;
        const { state } = await freshConfig;
        setStatus('completing');
        const result = await api.completeWhatsAppSignup(buildCompleteRequest(code, finish, state));
        setStatus('ready');
        if (result.status === 'error') {
          // El canal existe, pero Meta no registró el número (S6.1-T2): se muestra y se reintenta.
          pendingRef.current = result;
          setFailure(registrationFailure(result.statusReason));
          return;
        }
        onConnected(result);
      } catch (error) {
        freshConfig.catch(() => undefined);
        setStatus('ready');
        setFailure(toFailure(error));
      }
    })();
  }, [onConnected]);

  /** Reintenta `POST /onboarding/whatsapp/:channelId/register-phone` tras un registro fallido. */
  const retryRegistration = useCallback(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    setFailure(null);
    setStatus('completing');
    void api
      .retryPhoneRegistration(pending.channelId)
      .then((res) => {
        setStatus('ready');
        if (!res.success) {
          setFailure(registrationFailure(res.message ?? null));
          return;
        }
        pendingRef.current = null;
        onConnected({ ...pending, status: 'connected', statusReason: null });
      })
      .catch((error: unknown) => {
        setStatus('ready');
        setFailure(toFailure(error));
      });
  }, [onConnected]);

  return {
    status,
    failure,
    connect,
    retryRegistration,
    canRetryRegistration: failure?.reason === 'phone_registration_failed',
    clearFailure: () => setFailure(null),
  };
}
