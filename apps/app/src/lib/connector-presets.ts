/** Mirrors `TRANSCRIPT_PROVIDERS` in packages/workers/src/transcript-connectors.ts, which is server-only. */
export type TranscriptProviderId = 'granola' | 'fireflies' | 'zoom' | 'google_meet' | 'recall_ai';

export interface TranscriptProviderPreset {
  id: TranscriptProviderId;
  label: string;
  webhookPath: string;
  /** Preferred header first. The API accepts either one. */
  signatureHeaders: readonly string[];
  setupSteps: readonly string[];
}

const SIGNATURE_HEADERS = ['x-archway-signature', 'x-hub-signature-256'] as const;

/** The endpoint needs a bearer token and a deal ID, which no provider sends by itself. */
const RELAY_STEP =
  'Forward it to the webhook URL with a CRM operator bearer token, and wrap it as { deal_id, payload }.';

const transcriptPreset = (id: TranscriptProviderId, label: string, steps: string[]): TranscriptProviderPreset => ({
  id,
  label,
  webhookPath: `/v1/webhooks/transcripts/${id}`,
  signatureHeaders: SIGNATURE_HEADERS,
  setupSteps: [...steps, RELAY_STEP],
});

export const TRANSCRIPT_PROVIDER_PRESETS: readonly TranscriptProviderPreset[] = [
  transcriptPreset('granola', 'Granola', [
    'Have your automation pick up each finished Granola note.',
    'Add the note transcript to the payload as transcript.',
  ]),
  transcriptPreset('fireflies', 'Fireflies', [
    'Subscribe your automation to the Fireflies transcription completed webhook.',
    'Fetch the sentences for that meetingId and add them to the payload.',
  ]),
  transcriptPreset('zoom', 'Zoom', [
    'Subscribe a Zoom app to the recording.transcript_completed event.',
    'Download the VTT file and add its text to the payload as transcript.',
  ]),
  transcriptPreset('google_meet', 'Google Meet', [
    'Turn on transcripts for your Google Meet calls.',
    'Read the transcript entries from the Meet API and add them to the payload as entries.',
  ]),
  transcriptPreset('recall_ai', 'Recall.ai', [
    'Subscribe your automation to the Recall.ai transcript.done event.',
    'Download the transcript and add it to the payload as transcript.',
  ]),
];

export const SAMPLE_B2B_CALL = [
  'Priya Shah: Our biggest problem is manual quoting, and reps lose 12 hours a week to it.',
  'Priya Shah: We want to cut quote turnaround by 40% this year.',
  'Jordan Kim: What does the evaluation look like on your side?',
  'Priya Shah: SOC 2 and a Salesforce import are must-haves for us.',
  'Priya Shah: Dana Lee, our CFO, has final sign-off on the budget.',
  'Priya Shah: After that it goes through legal review and procurement.',
  'Priya Shah: We are also evaluating HubSpot.',
  'Priya Shah: I will champion this internally with the revenue team.',
  'Priya Shah: The quote is a little high, so we may ask for a discount.',
  'Jordan Kim: I will send the security package and a revised quote on Friday.',
].join('\n');

/**
 * Wraps pasted text in the provider's envelope, using only fields the server-side reader understands.
 * The text stays one `Speaker: text` string so the server does the speaker parsing, and attendees are
 * left out because a paste does not name them.
 */
export function buildSampleTranscriptPayload(
  provider: TranscriptProviderId,
  transcriptText: string,
  now: Date = new Date(),
): Record<string, unknown> {
  const transcript = transcriptText.trim();
  const startedAt = now.toISOString();
  const id = `sample-${provider}-${now.getTime()}`;
  const title = 'Sample discovery call';

  switch (provider) {
    case 'granola':
      return { note: { id, title, created_at: startedAt }, transcript };
    case 'fireflies':
      return { meetingId: id, eventType: 'Transcription completed', title, date: now.getTime(), transcript };
    case 'zoom':
      return {
        event: 'recording.transcript_completed',
        payload: { object: { uuid: id, topic: title, start_time: startedAt } },
        transcript,
      };
    case 'google_meet':
      return { conferenceRecord: { name: `conferenceRecords/${id}`, startTime: startedAt }, title, transcript };
    case 'recall_ai':
      return {
        event: 'transcript.done',
        data: { bot: { id, metadata: { title } }, recording: { started_at: startedAt } },
        transcript,
      };
  }
}

export type ImapProviderId = 'fastmail' | 'zoho' | 'icloud' | 'custom';

export interface ImapProviderPreset {
  id: ImapProviderId;
  label: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  caldavUrl: string;
  passwordHint: string;
}

export const IMAP_PROVIDER_PRESETS: readonly ImapProviderPreset[] = [
  {
    id: 'fastmail',
    label: 'Fastmail',
    imapHost: 'imap.fastmail.com',
    imapPort: 993,
    smtpHost: 'smtp.fastmail.com',
    smtpPort: 465,
    caldavUrl: 'https://caldav.fastmail.com',
    passwordHint: 'Create an app password in your Fastmail privacy and security settings.',
  },
  {
    id: 'zoho',
    label: 'Zoho Mail',
    imapHost: 'imappro.zoho.com',
    imapPort: 993,
    smtpHost: 'smtppro.zoho.com',
    smtpPort: 465,
    caldavUrl: 'https://calendar.zoho.com/caldav/',
    passwordHint: 'Use a Zoho app password. Accounts outside the US data center need their regional hosts.',
  },
  {
    id: 'icloud',
    label: 'iCloud Mail',
    imapHost: 'imap.mail.me.com',
    imapPort: 993,
    smtpHost: 'smtp.mail.me.com',
    smtpPort: 587,
    caldavUrl: 'https://caldav.icloud.com',
    passwordHint: 'Create an app-specific password in your Apple Account settings.',
  },
  {
    id: 'custom',
    label: 'Custom Server',
    imapHost: '',
    imapPort: 993,
    smtpHost: '',
    smtpPort: 465,
    caldavUrl: '',
    passwordHint: 'Use an app password if your mail server offers one.',
  },
];

export type MailboxPrivacyTier = 'metadata_only' | 'subject_and_metadata' | 'full_content';

/** Form state. Ports and the cap may be raw input text. */
export interface ImapConnectorDraft {
  emailAddress: string;
  /** Blank means the email address. */
  username: string;
  password: string;
  imapHost: string;
  imapPort: number | string;
  smtpHost: string;
  smtpPort: number | string;
  caldavUrl: string;
  privacyTier: MailboxPrivacyTier;
  dailySendCap: number | string;
}

export interface ImapDraftValidation {
  valid: boolean;
  errors: Partial<Record<keyof ImapConnectorDraft, string>>;
}

/** Mirrors `DEFAULT_MAIL_PORTS` in packages/mail/src/imap-caldav.ts. */
export const ALLOWED_TLS_PORTS: readonly number[] = [993, 465, 587, 443, 8443];

const EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
const HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const LOCAL_NAME_RE = /(?:^|\.)(?:localhost|local|internal|localdomain|lan|home\.arpa)$/;
const PRIVATE_IPV4_RE =
  /^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./;

/** Catches obvious mistakes only. The API repeats the check and also vets the resolved addresses. */
function hostError(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return 'Enter a host name.';
  const isNumeric = /^[\d.]+$/.test(host);
  if (LOCAL_NAME_RE.test(host) || (isNumeric && PRIVATE_IPV4_RE.test(host))) {
    return 'Local and private network hosts are not allowed.';
  }
  if (!HOSTNAME_RE.test(host) || (isNumeric && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host))) {
    return 'Enter a public host name such as imap.example.com.';
  }
  return null;
}

function portError(port: number | string): string | null {
  return ALLOWED_TLS_PORTS.includes(Number(port)) ? null : `Use a TLS port: ${ALLOWED_TLS_PORTS.join(', ')}.`;
}

function caldavError(rawUrl: string): string | null {
  if (!rawUrl.trim()) return null;
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return 'Enter a full URL that starts with https://.';
  }
  if (url.protocol !== 'https:') return 'The CalDAV URL must start with https://.';
  if (url.username || url.password) return 'Remove the user name and password from the CalDAV URL.';
  return hostError(url.hostname) ?? portError(url.port || 443);
}

export function validateImapConnectorDraft(draft: ImapConnectorDraft): ImapDraftValidation {
  const cap = Number(draft.dailySendCap);
  const checks: Array<[keyof ImapConnectorDraft, string | null]> = [
    ['emailAddress', EMAIL_RE.test(draft.emailAddress.trim()) ? null : 'Enter a valid email address.'],
    ['password', draft.password ? null : 'Enter an app password.'],
    ['imapHost', hostError(draft.imapHost)],
    ['imapPort', portError(draft.imapPort)],
    ['smtpHost', hostError(draft.smtpHost)],
    ['smtpPort', portError(draft.smtpPort)],
    ['caldavUrl', caldavError(draft.caldavUrl)],
    ['dailySendCap', Number.isInteger(cap) && cap >= 1 && cap <= 500 ? null : 'Enter a daily cap from 1 to 500.'],
  ];
  const errors: ImapDraftValidation['errors'] = {};
  for (const [field, message] of checks) {
    if (message) errors[field] = message;
  }
  return { valid: Object.keys(errors).length === 0, errors };
}

/** Body for `POST /v1/mailboxes/imap`. Field names follow `createMailboxRequestSchema`. */
export function buildImapConnectRequest(draft: ImapConnectorDraft) {
  const email = draft.emailAddress.trim();
  const caldavUrl = draft.caldavUrl.trim();
  return {
    email_address: email,
    username: draft.username.trim() || email,
    password: draft.password,
    imap_host: draft.imapHost.trim(),
    imap_port: Number(draft.imapPort),
    smtp_host: draft.smtpHost.trim(),
    smtp_port: Number(draft.smtpPort),
    ...(caldavUrl ? { caldav_url: caldavUrl } : {}),
    privacy_tier: draft.privacyTier,
    daily_send_cap: Number(draft.dailySendCap),
  };
}

export interface OnboardingInput {
  mailboxCount: number;
  recordCount: number;
  agentCount: number;
  /** Pass the count of passing runs, since the step asks for a passed eval. */
  evalRunCount: number;
}

export interface OnboardingStep {
  id: 'mailbox' | 'records' | 'agent_eval';
  title: string;
  href: string;
  done: boolean;
}

export function computeOnboardingSteps(input: OnboardingInput) {
  const steps: OnboardingStep[] = [
    {
      id: 'mailbox',
      title: 'Connect your inbox or set up email forwarding',
      href: '/governance?section=mailboxes',
      done: input.mailboxCount > 0,
    },
    {
      id: 'records',
      title: 'Add or import your first accounts and deals',
      href: '/directory/deal',
      done: input.recordCount > 0,
    },
    {
      id: 'agent_eval',
      title: 'Set up an agent and run a practice review',
      href: '/governance',
      done: input.agentCount > 0 && input.evalRunCount > 0,
    },
  ];
  const completedCount = steps.filter((step) => step.done).length;
  return { steps, completedCount, totalCount: steps.length, allDone: completedCount === steps.length };
}
