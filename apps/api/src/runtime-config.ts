export { readCrmShadowEnv, resolveCrmMailTransportFromEnv } from '@archwayai/crm-mail';

export const DEV_REPLY_SIGNING_SECRET_FALLBACK = 'dev_reply_signing_secret_only';
export const MIN_PRODUCTION_SECRET_BYTES = 32;

export interface ResolvedApiSecrets {
  replySigningSecret: string;
  portalSigningSecret?: string;
  commerceWebhookSecret: string;
  webhookMasterSecret?: string;
  standaloneToken?: string;
  standaloneAuthSecret?: string;
  bccForwardSecret?: string;
}

function assertProductionSecret(name: string, value: string | undefined, opts: { required: boolean }): string | undefined {
  const trimmed = value?.trim() || undefined;
  if (!trimmed) {
    if (opts.required) {
      throw new Error(
        `${name} is required and must be at least ${MIN_PRODUCTION_SECRET_BYTES} bytes in production`,
      );
    }
    return undefined;
  }
  if (trimmed === DEV_REPLY_SIGNING_SECRET_FALLBACK || Buffer.byteLength(trimmed, 'utf8') < MIN_PRODUCTION_SECRET_BYTES) {
    throw new Error(
      `${name} must be at least ${MIN_PRODUCTION_SECRET_BYTES} bytes in production and cannot use the development fallback`,
    );
  }
  return trimmed;
}

export function resolveApiSecretsFromEnv(env: NodeJS.ProcessEnv = process.env): ResolvedApiSecrets {
  const isProduction = env.NODE_ENV === 'production';
  const rawBccForwardSecret = env.CRM_BCC_FORWARD_SECRET?.trim() || env.BCC_FORWARD_BEARER_TOKEN?.trim() || undefined;

  if (isProduction) {
    const replySigningSecret = assertProductionSecret('CRM_REPLY_SIGNING_SECRET', env.CRM_REPLY_SIGNING_SECRET, {
      required: true,
    })!;
    const portalSigningSecret = assertProductionSecret('CRM_PORTAL_SIGNING_SECRET', env.CRM_PORTAL_SIGNING_SECRET, {
      required: false,
    });
    const commerceWebhookSecret =
      assertProductionSecret('CRM_COMMERCE_WEBHOOK_SECRET', env.CRM_COMMERCE_WEBHOOK_SECRET, {
        required: false,
      }) ?? replySigningSecret;
    const webhookMasterSecret = assertProductionSecret('CRM_WEBHOOK_MASTER_SECRET', env.CRM_WEBHOOK_MASTER_SECRET, {
      required: false,
    });
    const standaloneToken = assertProductionSecret('ARCHWAY_CRM_TOKEN', env.ARCHWAY_CRM_TOKEN, {
      required: false,
    });
    const rawStandaloneAuthSecret =
      env.CRM_STANDALONE_AUTH_SECRET?.trim() || env.ARCHWAY_CRM_SESSION_SECRET?.trim() || undefined;
    const standaloneAuthSecret = assertProductionSecret(
      env.CRM_STANDALONE_AUTH_SECRET?.trim() ? 'CRM_STANDALONE_AUTH_SECRET' : 'ARCHWAY_CRM_SESSION_SECRET',
      rawStandaloneAuthSecret,
      {
        required: false,
      },
    );
    const bccForwardSecret = assertProductionSecret('CRM_BCC_FORWARD_SECRET', rawBccForwardSecret, {
      required: false,
    });

    return {
      replySigningSecret,
      portalSigningSecret,
      commerceWebhookSecret,
      webhookMasterSecret,
      standaloneToken,
      standaloneAuthSecret,
      bccForwardSecret,
    };
  }

  const replySigningSecret = env.CRM_REPLY_SIGNING_SECRET?.trim() || DEV_REPLY_SIGNING_SECRET_FALLBACK;
  const portalSigningSecret = env.CRM_PORTAL_SIGNING_SECRET?.trim() || undefined;
  const commerceWebhookSecret = env.CRM_COMMERCE_WEBHOOK_SECRET?.trim() || replySigningSecret;
  const webhookMasterSecret = env.CRM_WEBHOOK_MASTER_SECRET?.trim() || undefined;
  const standaloneToken = env.ARCHWAY_CRM_TOKEN?.trim() || undefined;
  const standaloneAuthSecret =
    env.CRM_STANDALONE_AUTH_SECRET?.trim() || env.ARCHWAY_CRM_SESSION_SECRET?.trim() || undefined;

  return {
    replySigningSecret,
    portalSigningSecret,
    commerceWebhookSecret,
    webhookMasterSecret,
    standaloneToken,
    standaloneAuthSecret,
    bccForwardSecret: rawBccForwardSecret,
  };
}
