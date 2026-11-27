import { z } from 'zod';

export const SecretKeyEnum = z.enum([
  'msTeamsWebhookUrl',
  'whatsAppPhone',
  'openWaServerUrl',
  'openWaApiKey',
  'whatsAppCallMeBotApiKey',
  'whatsAppCustomWebhookUrl',
  'emailRecipients',
  'emailSender',
  'emailSmtpHost',
]);

export const ConfigUpdateSchema = z
  .object({
    teamsEnabled: z.boolean().optional(),
    msTeamsWebhookUrl: z.string().max(2048).optional(),
    autoDispatchTeams: z.boolean().optional(),

    whatsAppEnabled: z.boolean().optional(),
    whatsAppPhone: z.string().max(120).optional(),
    openWaServerUrl: z.string().max(512).optional(),
    openWaSessionId: z.string().max(120).optional(),
    openWaApiKey: z.string().max(512).optional(),
    openWaChatId: z.string().max(160).optional(),
    whatsAppCallMeBotApiKey: z.string().max(512).optional(),
    whatsAppMethod: z.enum(['CLICK_TO_CHAT', 'OPENWA', 'CALLMEBOT', 'WEBHOOK']).optional(),
    whatsAppCustomWebhookUrl: z.string().max(2048).optional(),
    autoDispatchWhatsApp: z.boolean().optional(),

    emailEnabled: z.boolean().optional(),
    emailRecipients: z.string().max(500).optional(),
    emailSender: z.string().max(200).optional(),
    emailSmtpHost: z.string().max(255).optional(),
    autoDispatchEmail: z.boolean().optional(),

    systemArmed: z.boolean().optional(),
    pollingIntervalSeconds: z.number().int().min(10).max(3600).optional(),
    minSeverity: z.enum(['MEDIUM', 'HIGH', 'CRITICAL']).optional(),
    minFlightImpact: z.number().int().min(10).max(500).optional(),
    soundAlertEnabled: z.boolean().optional(),
    dedupEnabled: z.boolean().optional(),

    clearSecrets: z.array(SecretKeyEnum).max(12).optional(),
  })
  .strict();

export const TestTeamsWelcomeSchema = z
  .object({
    webhookUrl: z.string().max(2048).optional(),
  })
  .strict();

export const TestTeamsSchema = z
  .object({
    webhookUrl: z.string().max(2048).optional(),
  })
  .strict();

export const ManualIngestSchema = z
  .object({
    headline: z.string().trim().min(5, 'Headline must be at least 5 characters').max(300),
    summary: z.string().trim().max(2000).optional(),
    source: z.string().trim().max(120).optional(),
    category: z
      .enum([
        'NEWS_WIRE',
        'NOTAM',
        'VOLCANO_VAAC',
        'METEOROLOGY',
        'INFRASTRUCTURE',
        'EARTHQUAKE_SEISMIC',
        'IATA_AIRLINE_OPS',
      ])
      .optional(),
  })
  .strict();

export const DispatchItemSchema = z
  .object({
    itemId: z.string().trim().min(1, 'itemId is required').max(120),
  })
  .strict();

export const ResolveItemSchema = z
  .object({
    itemId: z.string().trim().min(1, 'itemId is required').max(120),
    resolutionNote: z.string().trim().max(500).optional(),
  })
  .strict();

export const TestWhatsAppSchema = z
  .object({
    phone: z.string().max(120).optional(),
    apiKey: z.string().max(512).optional(),
    webhookUrl: z.string().max(2048).optional(),
    method: z.enum(['CLICK_TO_CHAT', 'OPENWA', 'CALLMEBOT', 'WEBHOOK']).optional(),
    openWaServerUrl: z.string().max(512).optional(),
    openWaSessionId: z.string().max(120).optional(),
    openWaApiKey: z.string().max(512).optional(),
    openWaChatId: z.string().max(160).optional(),
  })
  .strict();

export const TestEmailSchema = z
  .object({
    emailRecipients: z.string().max(500).optional(),
    emailSender: z.string().max(200).optional(),
    emailSmtpHost: z.string().max(255).optional(),
  })
  .strict();

export const AuthBootstrapSchema = z
  .object({
    username: z.string().trim().min(2).max(64).optional(),
    passcode: z.string().min(10, 'Passcode must be at least 10 characters').max(128),
  })
  .strict();

export const AuthLoginSchema = z
  .object({
    username: z.string().trim().min(1).max(64).optional(),
    passcode: z.string().min(1, 'Passcode is required').max(128),
  })
  .strict();

export const AuthRoleCreateSchema = z
  .object({
    username: z.string().trim().min(2).max(64),
    role: z.enum(['OPERATOR', 'VIEWER']),
    passcode: z.string().min(10, 'Passcode must be at least 10 characters').max(128),
  })
  .strict();
