export type DeliveryStatus =
  | 'simulated'
  | 'queued'
  | 'provider_accepted'
  | 'delivered'
  | 'failed'
  | 'unknown';

export type MailDeliveryEventName = 'crm_email_simulated' | 'crm_email_sent';

export interface MailDeliveryResultInput {
  provider?: string | null;
  simulated?: boolean;
  shadow?: boolean;
  delivery_status?: DeliveryStatus | string | null;
  messageId?: string | null;
}

export interface ClassifiedMailDelivery {
  simulated: boolean;
  delivery_status: DeliveryStatus;
  event_name: MailDeliveryEventName;
  provider: string;
}

const SIMULATED_MAIL_PROVIDERS = new Set(['sandbox', 'shadow', 'shadow_sink']);

export function isSimulatedMailDelivery(result: MailDeliveryResultInput): boolean {
  const provider = (result.provider ?? '').trim().toLowerCase();
  return (
    result.simulated === true ||
    result.shadow === true ||
    result.delivery_status === 'simulated' ||
    SIMULATED_MAIL_PROVIDERS.has(provider)
  );
}

export function classifyMailDeliveryResult(result: MailDeliveryResultInput): ClassifiedMailDelivery {
  const provider = (result.provider ?? '').trim() || 'unknown';
  if (isSimulatedMailDelivery(result)) {
    return {
      simulated: true,
      delivery_status: 'simulated',
      event_name: 'crm_email_simulated',
      provider,
    };
  }

  const explicit = result.delivery_status;
  if (
    explicit === 'queued' ||
    explicit === 'provider_accepted' ||
    explicit === 'delivered' ||
    explicit === 'failed' ||
    explicit === 'unknown'
  ) {
    return {
      simulated: false,
      delivery_status: explicit,
      event_name: 'crm_email_sent',
      provider,
    };
  }

  const hasReceipt = typeof result.messageId === 'string' && result.messageId.trim().length > 0;
  return {
    simulated: false,
    delivery_status: hasReceipt ? 'provider_accepted' : 'unknown',
    event_name: 'crm_email_sent',
    provider,
  };
}
