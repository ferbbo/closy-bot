'use client';

/**
 * EmptyChannelsState — REQ-05 (PR-FE-03), AC-08
 * Mostrado cuando el merchant no tiene canales conectados.
 * S6.1: conecta WhatsApp con Embedded Signup v5 (SDK de JS de Facebook, coexistencia
 * desactivada) y cierra el alta con POST /onboarding/whatsapp/complete.
 */

import { useCallback, useState } from 'react';
import { MessageSquare, ExternalLink, Loader2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { useWhatsAppEmbeddedSignup } from '@/lib/use-whatsapp-embedded-signup';

export function EmptyChannelsState() {
  const [connected, setConnected] = useState(false);
  const queryClient = useQueryClient();

  const onConnected = useCallback(() => {
    // Invalidate channels list to trigger refetch and exit empty state
    void queryClient.invalidateQueries({ queryKey: ['channels'] });
    setConnected(true);
  }, [queryClient]);

  const { status, failure, connect, retryRegistration, canRetryRegistration } =
    useWhatsAppEmbeddedSignup({ onConnected });
  const busy = status === 'connecting' || status === 'completing';

  if (connected) {
    return (
      <div className="flex flex-col items-center justify-center py-16 px-4 text-center">
        <Alert variant="success" className="max-w-sm">
          <AlertTitle>✅ WhatsApp conectado</AlertTitle>
          <AlertDescription>
            Tu canal fue conectado correctamente. Cargando canales…
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center justify-center py-16 px-4 text-center space-y-4">
      {/* Icono ilustrativo */}
      <div className="rounded-full bg-gray-100 p-6">
        <MessageSquare className="h-12 w-12 text-gray-400" />
      </div>

      <h2 className="text-xl font-semibold text-gray-900">
        No tienes canales conectados
      </h2>
      <p className="text-sm text-gray-500 max-w-sm">
        Conecta tu WhatsApp Business para empezar a recibir pedidos y atender
        clientes desde el chat.
      </p>

      {busy && (
        <div className="flex items-center gap-2 text-sm text-blue-600">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>
            {status === 'completing'
              ? 'Conectando tu número…'
              : 'Esperando conexión… completa el proceso en la ventana de Meta.'}
          </span>
        </div>
      )}

      <Button onClick={connect} disabled={status !== 'ready'}>
        {status === 'loading' ? (
          <Loader2 className="h-4 w-4 mr-2 animate-spin" />
        ) : (
          <ExternalLink className="h-4 w-4 mr-2" />
        )}
        Conectar WhatsApp
      </Button>

      {failure && (
        <Alert variant="destructive" className="max-w-sm">
          <AlertTitle>No se pudo conectar WhatsApp</AlertTitle>
          <AlertDescription>
            {failure.message} <span className="text-xs text-gray-500">({failure.reason})</span>
            {canRetryRegistration && (
              <div className="mt-3">
                <Button size="sm" variant="outline" onClick={retryRegistration}>
                  Reintentar registro del número
                </Button>
              </div>
            )}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}
