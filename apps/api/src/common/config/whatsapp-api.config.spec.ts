import {
  DEFAULT_WHATSAPP_API_VERSION,
  whatsappApiUrl,
  whatsappApiVersion,
} from './whatsapp-api.config';
import { envValidationSchema } from './env.validation';

describe('whatsapp-api.config (B4)', () => {
  it('el default es una versión vigente de Graph API (v18.0 fue retirada en ene-2026)', () => {
    expect(DEFAULT_WHATSAPP_API_VERSION).toBe('v27.0');
  });

  it('respeta WHATSAPP_API_VERSION y WHATSAPP_API_URL del entorno', () => {
    expect(whatsappApiVersion({ WHATSAPP_API_VERSION: 'v26.0' } as NodeJS.ProcessEnv)).toBe(
      'v26.0',
    );
    expect(whatsappApiVersion({} as NodeJS.ProcessEnv)).toBe('v27.0');
    expect(whatsappApiUrl({ WHATSAPP_API_URL: 'http://sandbox:9/' } as NodeJS.ProcessEnv)).toBe(
      'http://sandbox:9',
    );
    expect(whatsappApiUrl({} as NodeJS.ProcessEnv)).toBe('https://graph.facebook.com');
  });

  it('env.validation aplica el default y rechaza formatos inválidos', () => {
    const base = { DATABASE_URL: 'postgresql://x', DASHBOARD_URL: 'http://d' };
    const ok = envValidationSchema.validate(base, { allowUnknown: true });
    expect(ok.error).toBeUndefined();
    expect(ok.value.WHATSAPP_API_VERSION).toBe('v27.0');
    const bad = envValidationSchema.validate(
      { ...base, WHATSAPP_API_VERSION: '27' },
      { allowUnknown: true },
    );
    expect(bad.error?.message).toContain('WHATSAPP_API_VERSION');
  });
});
