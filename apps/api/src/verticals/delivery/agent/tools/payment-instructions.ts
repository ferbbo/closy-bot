/**
 * Instrucciones de un medio de pago, LITERALES de `MerchantConfig.paymentMethods` (RN-00):
 * `instructions`; si no hay, los campos de `bankInfo` unidos con " · "; si no, `paymentLinkUrl`.
 * Fuente única para `consultar_negocio` (business-info.tool) y `fijar_pago` (payment.tools).
 */
export function paymentInstructions(pm: Record<string, unknown>): string | null {
  const direct = str(pm.instructions);
  if (direct) return direct;
  const bank = asRecord(pm.bankInfo);
  if (bank) {
    const parts = ['bankName', 'accountType', 'accountNumber', 'accountHolder']
      .map((k) => str(bank[k]))
      .filter((v): v is string => v !== null);
    if (parts.length > 0) return parts.join(' · ');
  }
  return str(pm.paymentLinkUrl);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}
