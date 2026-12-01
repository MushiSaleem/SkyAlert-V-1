import type {
  MaskedSecretInfo,
  PublicSystemDaemonConfig,
  SecretFieldKey,
  SystemDaemonConfig,
} from '../types/alert.ts';

export const SECRET_CONFIG_KEYS: SecretFieldKey[] = [
  'msTeamsWebhookUrl',
  'whatsAppPhone',
  'openWaServerUrl',
  'openWaApiKey',
  'whatsAppCallMeBotApiKey',
  'whatsAppCustomWebhookUrl',
  'emailRecipients',
  'emailSender',
  'emailSmtpHost',
];

export function maskSecret(rawValue?: string): MaskedSecretInfo {
  const trimmed = (rawValue || '').trim();
  if (!trimmed) {
    return { configured: false, masked: '' };
  }
  if (trimmed.length <= 4) {
    return { configured: true, masked: '****' };
  }
  return {
    configured: true,
    masked: `****${trimmed.slice(-4)}`,
  };
}

export function redactDaemonConfig(cfg: SystemDaemonConfig): PublicSystemDaemonConfig {
  return {
    teamsEnabled: cfg.teamsEnabled,
    autoDispatchTeams: cfg.autoDispatchTeams,

    whatsAppEnabled: cfg.whatsAppEnabled,
    whatsAppMethod: cfg.whatsAppMethod === 'CLICK_TO_CHAT' || cfg.whatsAppMethod === 'OPENWA' || cfg.whatsAppMethod === 'CALLMEBOT' || cfg.whatsAppMethod === 'WEBHOOK'
      ? cfg.whatsAppMethod
      : 'OPENWA',
    openWaSessionId: cfg.openWaSessionId,
    openWaChatId: cfg.openWaChatId ? maskSecret(cfg.openWaChatId).masked : '',
    autoDispatchWhatsApp: cfg.autoDispatchWhatsApp,

    emailEnabled: cfg.emailEnabled,
    autoDispatchEmail: cfg.autoDispatchEmail,

    systemArmed: cfg.systemArmed,
    pollingIntervalSeconds: cfg.pollingIntervalSeconds,
    minSeverity: cfg.minSeverity,
    minFlightImpact: cfg.minFlightImpact,
    soundAlertEnabled: cfg.soundAlertEnabled,
    dedupEnabled: cfg.dedupEnabled,

    secrets: {
      msTeamsWebhookUrl: maskSecret(cfg.msTeamsWebhookUrl),
      whatsAppPhone: maskSecret(cfg.whatsAppPhone),
      openWaServerUrl: maskSecret(cfg.openWaServerUrl),
      openWaApiKey: maskSecret(cfg.openWaApiKey),
      whatsAppCallMeBotApiKey: maskSecret(cfg.whatsAppCallMeBotApiKey),
      whatsAppCustomWebhookUrl: maskSecret(cfg.whatsAppCustomWebhookUrl),
      emailRecipients: maskSecret(cfg.emailRecipients),
      emailSender: maskSecret(cfg.emailSender),
      emailSmtpHost: maskSecret(cfg.emailSmtpHost),
    },
  };
}

export function stripSecretsForDisk(cfg: SystemDaemonConfig): Record<string, unknown> {
  return {
    teamsEnabled: cfg.teamsEnabled,
    autoDispatchTeams: cfg.autoDispatchTeams,
    whatsAppEnabled: cfg.whatsAppEnabled,
    whatsAppMethod: cfg.whatsAppMethod,
    openWaSessionId: cfg.openWaSessionId,
    autoDispatchWhatsApp: cfg.autoDispatchWhatsApp,
    emailEnabled: cfg.emailEnabled,
    autoDispatchEmail: cfg.autoDispatchEmail,
    systemArmed: cfg.systemArmed,
    pollingIntervalSeconds: cfg.pollingIntervalSeconds,
    minSeverity: cfg.minSeverity,
    minFlightImpact: cfg.minFlightImpact,
    soundAlertEnabled: cfg.soundAlertEnabled,
    dedupEnabled: cfg.dedupEnabled,
  };
}

export function sanitizeSecretText(text: string): string {
  if (!text) return '';
  return text
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[REDACTED_URL]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/apikey=[^&\s]+/gi, 'apikey=[REDACTED]')
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]');
}
