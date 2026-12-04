// Use empty string to make requests relative to the dashboard origin.
// Next.js rewrites (next.config.mjs) will proxy /auth/*, /onboarding/*, /channels/* to the backend.
const API_URL = process.env.NEXT_PUBLIC_API_URL || '';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** Código de error estable del backend (p. ej. `invalid_code`), si lo envía. */
    public reason?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export async function apiFetch<T>(
  path: string,
  options?: RequestInit,
): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const { message: rawMessage, reason } = body as { message?: unknown; reason?: string };
    const message = Array.isArray(rawMessage)
      ? rawMessage.join(', ')
      : typeof rawMessage === 'string'
        ? rawMessage
        : `API Error: ${res.status}`;
    throw new ApiError(res.status, message, reason);
  }

  return res.json();
}

// Backend /auth/me response structure
export interface AuthMeResponse {
  authenticated: boolean;
  merchant: {
    id: string;
    name: string;
    email: string;
    status: 'onboarding' | 'active' | 'suspended';
    industry?: 'ropa' | 'belleza' | 'minimarket' | null;
  };
}

// Onboarding API types
export type OnboardingStepKey =
  | 'channel'
  | 'catalog'
  | 'config'
  | 'test';

export interface OnboardingProgress {
  completedSteps: OnboardingStepKey[];
  pendingSteps: OnboardingStepKey[];
  percentage: number; // 0-100
  nextStep: OnboardingStepKey | null;
}

export interface ApplyPresetRequest {
  industry: 'ropa' | 'belleza' | 'minimarket';
}

export interface ApplyPresetResponse {
  success: true;
}

export interface ActivateResponse {
  activated: boolean;
  status: 'active';
}

export interface ActivateErrorResponse {
  error: string;
  details: string[];
}

export interface PaymentMethodsConfig {
  acceptsCash: boolean;
  acceptsTransfer: boolean;
  acceptsPaymentLink: boolean;
  bankName?: string;
  bankAccount?: string;
  bankHolder?: string;
}

// PR-FE-OB-2: Typed interfaces for step-customize
export interface PaymentMethodItem {
  type: 'cod' | 'transfer' | 'payment_link';
  label: string;
  instructions?: string;
  bankInfo?: {
    bankName: string;
    accountNumber: string;
    accountType: 'ahorros' | 'corriente';
    accountHolder: string;
  };
  paymentLinkUrl?: string;
}

export interface PoliciesConfig {
  shippingPolicy?: string;
  returnPolicy?: string;
  businessHours?: string;
}

export interface Faq {
  question: string;
  keywords: string[];
  answer: string;
}

export interface CustomizeConfigRequest {
  paymentMethods?: PaymentMethodItem[];
  shippingConfig?: {
    shippingPolicy?: string;
  };
  returnPolicy?: string;
  businessHours?: string;
}

export interface SaveFaqsRequest {
  faqs: Faq[];
}

// ─── Channel types (PR-FE-03) ─────────────────────────────────────────────

export interface Channel {
  id: string;
  type: 'whatsapp' | 'instagram';
  status: 'connected' | 'pending' | 'error';
  displayName: string;
  phoneNumber?: string;
  lastActivityAt: string | null;
  lastWebhookAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelHealth {
  channelId: string;
  isHealthy: boolean;
  webhookSubscribed: boolean;
  errorCount: number;
  lastCheckedAt: string;
  recentErrors: string[];
  recommendation?: string | null;
}

// ─── WhatsApp Embedded Signup v5 (S6.1) ───────────────────────────────────

export interface EmbeddedSignupConfig {
  appId: string;
  configId: string;
  graphApiVersion: string;
  /** state CSRF; se devuelve tal cual en `completeWhatsAppSignup`. */
  state: string;
}

export interface CompleteWhatsAppSignupRequest {
  code: string;
  phoneNumberId: string;
  wabaId: string;
  businessId?: string;
  state: string;
  isOnBizApp?: boolean;
}

export interface CompleteWhatsAppSignupResponse {
  channelId: string;
  displayName: string;
  status: 'pending' | 'connected' | 'error';
  statusReason: string | null;
  webhookSubscribed: boolean;
}

export interface RetryWebhookResponse {
  success: boolean;
  message?: string;
}

// ─── Catalog types (PR-FE-04) ─────────────────────────────────────────────

export interface ProductVariant {
  id: string;
  productId: string;
  sku: string;
  name: string;
  price: number;
  stock: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Product {
  id: string;
  name: string;
  description?: string;
  brand?: string;
  imageUrls: string[];
  imageKey?: string;
  imageUrl?: string;
  categoryId: string;
  category: {
    id: string;
    name: string;
  };
  isActive: boolean;
  variants: ProductVariant[];
  createdAt: string;
  updatedAt: string;
}

// PR-FE-04.2: Image upload response
export interface UploadImageResponse {
  imageKey: string;
  imageUrl: string;
}

export interface ImportError {
  row: number;
  field?: string;
  message: string;
}

export interface ImportStats {
  success: boolean;
  created: number;
  updated: number;
  errors: ImportError[];
}

// ─────────────────────────────────────────────────────────────────────────

// PR-FE-05: Merchant Settings — types
export interface MerchantProfileResponse {
  id: string;
  name: string;
  industry: 'ropa' | 'belleza' | 'minimarket' | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  playbookConfig: Record<string, any> | null;
}

// ─── PR-FE-06: Orders types ──────────────────────────────────────────────────

export type OrderStatus =
  | 'pending_payment'
  | 'confirmed'
  | 'paid'
  | 'shipped'
  | 'delivered'
  | 'cancelled';

export interface OrderFilters {
  status?: OrderStatus[];
  dateFrom?: string;
  dateTo?: string;
  orderCode?: string;
  limit?: number;
  offset?: number;
}

export interface OrderSummary {
  id: string;
  orderCode: string;
  customerName: string;
  customerPhone: string;
  status: OrderStatus;
  totalAmount: string;
  shippingAddress: string;
  paymentMethod: string;
  createdAt: string;
  updatedAt: string;
  itemCount: number;
}

export interface OrderItem {
  id: string;
  variantId: string;
  quantity: number;
  unitPrice: string;
  snapshotName: string;
}

export interface OrderDetail extends OrderSummary {
  merchantId: string;
  customerId: string;
  shippingCost: string;
  notes?: string;
  items: OrderItem[];
}

export interface OrderListResponse {
  orders: OrderSummary[];
  total: number;
  limit: number;
  offset: number;
}

export interface UpdateOrderStatusResponse {
  id: string;
  orderCode: string;
  status: OrderStatus;
  updatedAt: string;
}

async function apiFetchVoid(
  path: string,
  options?: RequestInit,
): Promise<void> {
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    credentials: 'include',
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(
      res.status,
      (body as { message?: string }).message ?? `API Error: ${res.status}`,
    );
  }
}

async function apiFetchMultipart<T>(
  path: string,
  formData: FormData,
): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    credentials: 'include',
    body: formData,
    // Do NOT set Content-Type — browser sets it with boundary automatically
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(
      res.status,
      (body as { message?: string }).message ?? `API Error: ${res.status}`,
    );
  }

  return res.json();
}

export const api = {
  getMe: () => apiFetch<AuthMeResponse>('/auth/me'),
  getGoogleAuthUrl: () => `${API_URL}/auth/login/google`,
  getMicrosoftAuthUrl: () => `${API_URL}/auth/login/microsoft`,
  postLogout:() => apiFetch<Promise<void>>('/auth/logout', {
    method: 'POST',
  }),

  // Onboarding endpoints
  getOnboardingProgress: () =>
    apiFetch<OnboardingProgress>('/onboarding/progress'),
  applyPreset: (body: ApplyPresetRequest) =>
    apiFetch<ApplyPresetResponse>('/onboarding/apply-preset', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  activateMerchant: () =>
    apiFetch<ActivateResponse>('/onboarding/activate', {
      method: 'POST',
    }),

  // WhatsApp Embedded Signup v5 (S6.1)
  getEmbeddedSignupConfig: () =>
    apiFetch<EmbeddedSignupConfig>('/onboarding/whatsapp/embedded-signup/config'),
  completeWhatsAppSignup: (body: CompleteWhatsAppSignupRequest) =>
    apiFetch<CompleteWhatsAppSignupResponse>('/onboarding/whatsapp/complete', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  retryPhoneRegistration: (channelId: string) =>
    apiFetch<RetryWebhookResponse>(`/onboarding/whatsapp/${channelId}/register-phone`, {
      method: 'POST',
    }),

  // Catalog import (CSV file upload — PR-17)
  importCatalogFile: (formData: FormData) =>
    apiFetchMultipart<ImportStats>('/api/catalog/import-file', formData),

  // Catalog — list products (PR-FE-04)
  getProducts: () =>
    apiFetch<{ data: Product[]; total: number }>('/api/products'),

  // Catalog — update product name/description/isActive (PR-FE-04.1)
  updateProduct: (id: string, data: Partial<Pick<Product, 'name' | 'description' | 'isActive'>>) =>
    apiFetch<Product>(`/api/products/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  // Catalog — update product variant price/stock/isActive (PR-FE-04.1)
  updateVariant: (
    id: string,
    data: Partial<Pick<ProductVariant, 'price' | 'stock' | 'isActive'>>,
  ) =>
    apiFetch<ProductVariant>(`/api/product-variants/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  // Product image upload / delete (PR-FE-04.2)
  uploadProductImage: (productId: string, file: File) => {
    const formData = new FormData();
    formData.append('image', file);
    return apiFetchMultipart<UploadImageResponse>(`/api/products/${productId}/image`, formData);
  },
  deleteProductImage: (productId: string) =>
    apiFetchVoid(`/api/products/${productId}/image`, { method: 'DELETE' }),

  // Payment methods config (PR-04.5)
  savePaymentConfig: (body: PaymentMethodsConfig) =>
    apiFetch<{ success: true }>('/merchants/me/config', {
      method: 'PATCH',
      body: JSON.stringify({ paymentMethods: body }),
    }),

  // PR-FE-OB-2: Customize step — pagos + políticas + businessHours
  saveCustomizeConfig: (body: CustomizeConfigRequest) =>
    apiFetch<{ success: true }>('/merchants/me/config', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  // PR-FE-OB-2: Save FAQs via PATCH /merchants/me/playbook
  saveFaqs: (body: SaveFaqsRequest) =>
    apiFetch<{ id: string }>('/merchants/me/playbook', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  // PR-FE-05: Merchant Settings — read profile + playbook
  getMerchantProfile: () =>
    apiFetch<MerchantProfileResponse>('/merchants/me'),

  // PR-FE-05: Update merchant name
  updateMerchantName: (body: { name: string }) =>
    apiFetch<MerchantProfileResponse>('/merchants/me', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  // PR-FE-05: Update playbook config (deep merge, partial)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  patchPlaybookConfig: (updates: Record<string, any>) =>
    apiFetch<MerchantProfileResponse>('/merchants/me/playbook', {
      method: 'PATCH',
      body: JSON.stringify(updates),
    }),
  // PR-FE-06: Orders API
  listOrders: (filters?: OrderFilters) => {
    const params = new URLSearchParams();
    if (filters?.status?.length) params.set('status', filters.status.join(','));
    if (filters?.dateFrom) params.set('dateFrom', filters.dateFrom);
    if (filters?.dateTo) params.set('dateTo', filters.dateTo);
    if (filters?.orderCode) params.set('orderCode', filters.orderCode);
    if (filters?.limit != null) params.set('limit', String(filters.limit));
    if (filters?.offset != null) params.set('offset', String(filters.offset));
    const qs = params.toString();
    return apiFetch<OrderListResponse>(`/orders${qs ? `?${qs}` : ''}`);
  },

  getOrder: (id: string) => apiFetch<OrderDetail>(`/orders/${id}`),

  updateOrderStatus: (id: string, status: OrderStatus) =>
    apiFetch<UpdateOrderStatusResponse>(`/orders/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

  getPendingOrdersCount: () =>
    apiFetch<{ count: number }>('/orders/pending-count'),

  // Channels (PR-FE-03)
  getChannels: () => apiFetch<Channel[]>('/channels'),
  getChannelHealth: (channelId: string) =>
    apiFetch<ChannelHealth>(`/channels/${channelId}/health`),
  retryWebhook: (channelId: string) =>
    apiFetch<RetryWebhookResponse>(`/channels/${channelId}/retry-webhook`, {
      method: 'POST',
    }),
};
