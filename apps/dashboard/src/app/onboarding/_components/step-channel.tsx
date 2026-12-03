'use client';

import { useCallback } from 'react';
import { ExternalLink, MessageCircle, Loader2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import type { OnboardingStepKey } from '@/lib/api';
import { useWhatsAppEmbeddedSignup } from '@/lib/use-whatsapp-embedded-signup';

interface StepChannelProps {
  completedSteps: OnboardingStepKey[];
  onNext: () => void;
  onBack: () => void;
}

/**
 * S6.1: conecta WhatsApp con Embedded Signup v5 (SDK de JS de Facebook, coexistencia
 * desactivada). Al terminar, POST /onboarding/whatsapp/complete crea el canal.
 */
export function StepChannel({ completedSteps, onNext, onBack }: StepChannelProps) {
  const isCompleted = completedSteps.includes('channel');
  const queryClient = useQueryClient();

  const onConnected = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['onboarding', 'progress'] });
    onNext();
  }, [queryClient, onNext]);

  const { status, failure, connect, retryRegistration, canRetryRegistration } =
    useWhatsAppEmbeddedSignup({ onConnected });
  const busy = status === 'connecting' || status === 'completing';

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-semibold text-gray-900">Conecta tu canal WhatsApp</h2>
        <p className="mt-1 text-sm text-gray-500">
          Vincula tu número de WhatsApp Business para empezar a recibir pedidos.
        </p>
      </div>

      {isCompleted ? (
        <Alert variant="success">
          <AlertTitle>✅ WhatsApp conectado</AlertTitle>
          <AlertDescription>
            Tu canal de WhatsApp Business ya está configurado correctamente.
          </AlertDescription>
        </Alert>
      ) : (
        <div className="rounded-lg border border-gray-200 bg-white p-6 space-y-5 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-green-100">
            <MessageCircle className="h-7 w-7 text-green-600" />
          </div>
          <div>
            <h3 className="text-base font-medium text-gray-900">
              Conexión vía Meta Embedded Signup
            </h3>
            <p className="mt-2 text-sm text-gray-500">
              Se abrirá una ventana de Meta para crear o elegir tu cuenta de WhatsApp Business y
              verificar tu número. El proceso toma menos de 2 minutos. Usa un número que no esté
              en la app WhatsApp Business.
            </p>
          </div>

          {busy && (
            <div className="flex items-center justify-center gap-2 text-sm text-blue-600">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>
                {status === 'completing'
                  ? 'Conectando tu número…'
                  : 'Esperando conexión con Meta… completa el proceso en la ventana de Meta.'}
              </span>
            </div>
          )}

          <Button
            onClick={connect}
            disabled={status !== 'ready'}
            size="lg"
            className="w-full sm:w-auto bg-green-600 hover:bg-green-700"
          >
            {status === 'loading' ? (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" />
            ) : (
              <ExternalLink className="h-4 w-4 mr-2" />
            )}
            Conectar WhatsApp
          </Button>
        </div>
      )}

      {failure && (
        <Alert variant="destructive">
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

      {!isCompleted && !failure && (
        <Alert variant="info">
          <AlertDescription>
            <span className="font-medium">Tip:</span> Si la ventana de Meta no abre, permite las
            ventanas emergentes para este sitio y desactiva bloqueadores para facebook.com.
          </AlertDescription>
        </Alert>
      )}

      <div className="flex justify-between gap-3">
        <Button type="button" variant="outline" onClick={onBack}>
          ← Anterior
        </Button>
        <Button type="button" onClick={onNext} disabled={!isCompleted}>
          Siguiente →
        </Button>
      </div>
    </div>
  );
}
