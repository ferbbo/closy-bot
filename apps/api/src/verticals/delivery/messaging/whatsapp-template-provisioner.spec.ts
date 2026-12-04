import { provisionWhatsAppTemplates } from './whatsapp-template-provisioner';
import { WHATSAPP_TEMPLATES } from './whatsapp-templates.catalog';

type Call = { url: string; init?: RequestInit };

function fakeFetch(handler: (call: Call) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  const impl = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    const { status, body } = handler(call);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    } as Response;
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

const base = {
  apiUrl: 'http://graph.test',
  apiVersion: 'v21.0',
  wabaId: 'waba-1',
  accessToken: 'secret-token',
};

describe('provisionWhatsAppTemplates (S6.1-T3)', () => {
  it('creates the 10 catalog templates when the WABA has none', async () => {
    const { impl, calls } = fakeFetch((c) =>
      c.init?.method === 'POST'
        ? { status: 200, body: { id: 'x', status: 'PENDING', category: 'UTILITY' } }
        : { status: 200, body: { data: [] } },
    );

    const report = await provisionWhatsAppTemplates({ ...base, fetchImpl: impl });

    expect(report.created).toEqual(WHATSAPP_TEMPLATES.map((t) => t.name));
    expect(report.existing).toEqual([]);
    expect(report.failed).toEqual([]);
    const posts = calls.filter((c) => c.init?.method === 'POST');
    expect(posts).toHaveLength(10);
    expect(posts[0].url).toBe('http://graph.test/v21.0/waba-1/message_templates');
    expect((posts[0].init?.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret-token',
    );
    const payload = JSON.parse(posts[0].init?.body as string);
    expect(payload).toMatchObject({
      name: 'pedido_confirmado',
      language: 'es',
      category: 'UTILITY',
      parameter_format: 'named',
    });
  });

  it('is idempotent: skips templates that already exist in the same language', async () => {
    const { impl, calls } = fakeFetch((c) =>
      c.init?.method === 'POST'
        ? { status: 200, body: { id: 'x', status: 'APPROVED', category: 'UTILITY' } }
        : {
            status: 200,
            body: {
              data: [
                { name: 'pedido_confirmado', language: 'es', status: 'APPROVED' },
                { name: 'pago_pendiente', language: 'en_US', status: 'APPROVED' },
              ],
            },
          },
    );

    const report = await provisionWhatsAppTemplates({ ...base, fetchImpl: impl });

    expect(report.existing).toEqual(['pedido_confirmado']);
    expect(report.created).toHaveLength(9);
    expect(report.created).toContain('pago_pendiente');
    expect(calls.filter((c) => c.init?.method === 'POST')).toHaveLength(9);
  });

  it('follows list pagination', async () => {
    const { impl } = fakeFetch((c) => {
      if (c.init?.method === 'POST') return { status: 200, body: { id: 'x' } };
      if (c.url.includes('after=p2')) {
        return { status: 200, body: { data: [{ name: 'alerta_operacion', language: 'es' }] } };
      }
      return {
        status: 200,
        body: {
          data: [{ name: 'pedido_confirmado', language: 'es' }],
          paging: { next: 'http://graph.test/v21.0/waba-1/message_templates?after=p2' },
        },
      };
    });

    const report = await provisionWhatsAppTemplates({ ...base, fetchImpl: impl });

    expect(report.existing.sort()).toEqual(['alerta_operacion', 'pedido_confirmado']);
    expect(report.created).toHaveLength(8);
  });

  it('treats a duplicate error from Meta as existing, and reports other errors without failing the rest', async () => {
    const { impl } = fakeFetch((c) => {
      if (c.init?.method !== 'POST') return { status: 200, body: { data: [] } };
      const name = JSON.parse(c.init.body as string).name as string;
      if (name === 'pedido_confirmado') {
        return {
          status: 400,
          body: {
            error: {
              code: 100,
              error_subcode: 2388024,
              message: 'Invalid parameter',
              error_user_msg: 'Content in this language already exists',
            },
          },
        };
      }
      if (name === 'pago_pendiente') {
        return { status: 400, body: { error: { code: 100, message: 'Invalid parameter' } } };
      }
      return { status: 200, body: { id: 'x' } };
    });

    const report = await provisionWhatsAppTemplates({ ...base, fetchImpl: impl });

    expect(report.existing).toEqual(['pedido_confirmado']);
    expect(report.failed).toEqual([
      { name: 'pago_pendiente', error: 'HTTP 400: Invalid parameter' },
    ]);
    expect(report.created).toHaveLength(8);
    expect(JSON.stringify(report)).not.toContain('secret-token');
  });

  it('still creates templates if listing fails (duplicates are caught on create)', async () => {
    const { impl } = fakeFetch((c) =>
      c.init?.method === 'POST'
        ? { status: 200, body: { id: 'x' } }
        : { status: 500, body: { error: { message: 'boom' } } },
    );

    const report = await provisionWhatsAppTemplates({ ...base, fetchImpl: impl });

    expect(report.created).toHaveLength(10);
  });
});
