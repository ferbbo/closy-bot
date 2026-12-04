import {
  EMBEDDED_SIGNUP_EXTRAS,
  buildCompleteRequest,
  isFacebookOrigin,
  parseSessionInfoEvent,
} from './meta-embedded-signup';

const finishV5 = {
  data: {
    phone_number_id: '106540352242922',
    is_on_biz_app: false,
    messaging_account_ids: ['524126980791429'],
    primary_waac_ids: [],
    page_ids: [],
    catalog_ids: [],
    dataset_ids: [],
    business_id: '2729063490586005',
    instagram_account_ids: [],
  },
  type: 'WA_EMBEDDED_SIGNUP',
  event: 'FINISH',
};

describe('meta-embedded-signup (S6.1)', () => {
  it('launches v5 with WhatsApp Business app onboarding (coexistence) disabled', () => {
    expect(EMBEDDED_SIGNUP_EXTRAS).toEqual({
      setup: {},
      version: 'v5',
      features: [{ name: 'whatsapp_business_app_onboarding', enabled: false }],
    });
  });

  it('only trusts https facebook.com origins', () => {
    expect(isFacebookOrigin('https://www.facebook.com')).toBe(true);
    expect(isFacebookOrigin('https://web.facebook.com')).toBe(true);
    expect(isFacebookOrigin('https://facebook.com')).toBe(true);
    expect(isFacebookOrigin('https://evilfacebook.com')).toBe(false);
    expect(isFacebookOrigin('http://www.facebook.com')).toBe(false);
    expect(isFacebookOrigin('https://facebook.com.evil.io')).toBe(false);
  });

  it('parses a v5 FINISH event (string payload)', () => {
    expect(parseSessionInfoEvent(JSON.stringify(finishV5))).toEqual({
      kind: 'finish',
      phoneNumberId: '106540352242922',
      wabaId: '524126980791429',
      businessId: '2729063490586005',
      isOnBizApp: false,
    });
  });

  it('parses FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING as a coexistence finish', () => {
    const evt = {
      ...finishV5,
      event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      data: { ...finishV5.data, is_on_biz_app: true },
    };
    expect(parseSessionInfoEvent(JSON.stringify(evt))).toMatchObject({
      kind: 'finish',
      isOnBizApp: true,
    });
  });

  it('parses CANCEL and ERROR events', () => {
    expect(
      parseSessionInfoEvent(
        JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'CANCEL',
          data: { current_step: 'PHONE_NUMBER_SETUP' },
        }),
      ),
    ).toEqual({ kind: 'cancel', currentStep: 'PHONE_NUMBER_SETUP' });
    expect(
      parseSessionInfoEvent(
        JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'ERROR',
          data: {
            error_message: 'Número ya registrado',
            error_code: 524126,
            session_id: 'f34b51dab5e0498',
            timestamp: '1746041036000',
          },
        }),
      ),
    ).toEqual({
      kind: 'error',
      errorMessage: 'Número ya registrado',
      errorCode: 524126,
      sessionId: 'f34b51dab5e0498',
    });
  });

  it('ignores unrelated or malformed messages and FINISH without IDs', () => {
    expect(parseSessionInfoEvent('not json')).toBeNull();
    expect(parseSessionInfoEvent(JSON.stringify({ type: 'OTHER' }))).toBeNull();
    expect(parseSessionInfoEvent({ type: 'whatsapp-connected' })).toBeNull();
    expect(
      parseSessionInfoEvent(
        JSON.stringify({ ...finishV5, data: { ...finishV5.data, messaging_account_ids: [] } }),
      ),
    ).toBeNull();
  });

  it('builds the /complete body from the code, the FINISH event and the state', () => {
    const finish = parseSessionInfoEvent(JSON.stringify(finishV5));
    if (!finish || finish.kind !== 'finish') throw new Error('expected finish');
    expect(buildCompleteRequest('code-1', finish, 'state-1')).toEqual({
      code: 'code-1',
      phoneNumberId: '106540352242922',
      wabaId: '524126980791429',
      businessId: '2729063490586005',
      isOnBizApp: false,
      state: 'state-1',
    });
  });
});
