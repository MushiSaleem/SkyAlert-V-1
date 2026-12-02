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
    severity: z.enum(['CRITICAL', 'HIGH', 'MEDIUM']).optional(),
    impactedAirports: z
      .array(z.string().trim().regex(/^[A-Za-z]{3,4}$/, 'Airport code must be 3-4 letters'))
      .max(20)
      .optional(),
    recommendedAction: z.string().trim().max(500).optional(),
  })
  .strict();

export const UpdateIncidentSchema = z
  .object({
    headline: z.string().trim().min(5, 'Headline must be at least 5 characters').max(300).optional(),
    summary: z.string().trim().min(3, 'Summary must be at least 3 characters').max(2000).optional(),
    severity: z.enum(['CRITICAL', 'HIGH', 'MEDIUM']).optional(),
    impactedAirports: z
      .array(z.string().trim().regex(/^[A-Za-z]{3,4}$/, 'Airport code must be 3-4 letters'))
      .max(20)
      .optional(),
    recommendedAction: z.string().trim().max(500).optional(),
    status: z.enum(['ACTIVE', 'RESOLVED']).optional(),
    resolutionNote: z.string().trim().max(500).optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.headline !== undefined ||
      data.summary !== undefined ||
      data.severity !== undefined ||
      data.impactedAirports !== undefined ||
      data.recommendedAction !== undefined ||
      data.status !== undefined ||
      data.resolutionNote !== undefined,
    { message: 'At least one incident field must be provided.' }
  );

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

const WEAK_PIN_SEQUENCES = new Set([
  '000000',
  '111111',
  '123456',
  '654321',
  '012345',
  '543210',
  '1234567',
  '12345678',
  '87654321',
  '00000000',
]);

export function validatePinFormat(pin: string): string | null {
  if (pin.length < 6 || pin.length > 32) {
    return 'Individual PIN must be 6 to 32 characters long.';
  }
  if (/\s/.test(pin)) {
    return 'Individual PIN cannot contain spaces.';
  }
  if (new Set(pin).size < 3 || WEAK_PIN_SEQUENCES.has(pin)) {
    return 'Choose a stronger individual PIN (at least 3 unique characters; avoid sequential numbers).';
  }
  return null;
}

const PinFieldSchema = z
  .string()
  .min(6, 'PIN must be at least 6 characters')
  .max(32, 'PIN must be at most 32 characters')
  .superRefine((val, ctx) => {
    const err = validatePinFormat(val);
    if (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: err });
    }
  });

export const AuthLoginSchema = z
  .object({
    username: z.string().trim().min(1).max(64).optional(),
    passcode: z.string().min(1).max(128).optional(),
    pin: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine((data) => Boolean((data.pin ?? data.passcode)?.length), {
    message: 'PIN is required',
  });

export const AuthRoleCreateSchema = z
  .object({
    username: z.string().trim().min(2).max(64),
    role: z.enum(['OPERATOR', 'VIEWER']),
    passcode: z.string().min(10, 'Passcode must be at least 10 characters').max(128),
  })
  .strict();

export const CreateOpsUserSchema = z
  .object({
    userKey: z
      .string()
      .trim()
      .regex(
        /^[A-Za-z0-9._-]{2,48}$/,
        'User ID must be 2-48 letters, numbers, dots, underscores, or hyphens'
      ),
    displayName: z.string().trim().min(2, 'Display name must be at least 2 characters').max(80),
    role: z.enum(['ADMIN', 'OPERATOR', 'VIEWER']),
    pin: PinFieldSchema,
    isActive: z.boolean().optional(),
  })
  .strict();

export const UpdateOpsUserSchema = z
  .object({
    displayName: z.string().trim().min(2, 'Display name must be at least 2 characters').max(80).optional(),
    role: z.enum(['ADMIN', 'OPERATOR', 'VIEWER']).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) => data.displayName !== undefined || data.role !== undefined || data.isActive !== undefined,
    { message: 'At least one user field must be provided.' }
  );

export const ResetOpsUserPinSchema = z
  .object({
    pin: PinFieldSchema,
  })
  .strict();

export const CreateDepartmentSchema = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{2,32}$/, 'Department code must be 2-32 alphanumeric, hyphen, or underscore characters'),
    name: z.string().trim().min(2, 'Department name must be at least 2 characters').max(100),
    description: z.string().trim().max(300).optional(),
  })
  .strict();

export const UpdateDepartmentSchema = z
  .object({
    name: z.string().trim().min(2, 'Department name must be at least 2 characters').max(100).optional(),
    description: z.string().trim().max(300).optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) => data.name !== undefined || data.description !== undefined || data.isActive !== undefined,
    { message: 'At least one department field must be provided.' }
  );

export const CreateBroadcastSchema = z
  .object({
    linkedIncidentId: z.string().trim().min(1, 'Linked incident is required').max(120),
    title: z.string().trim().min(3, 'Instruction title must be at least 3 characters').max(180),
    message: z.string().trim().min(5, 'Instruction message must be at least 5 characters').max(4000),
    priority: z.enum(['CRITICAL', 'HIGH', 'NORMAL']),
    departmentIds: z
      .array(z.number().int().positive())
      .min(1, 'Select at least one target department')
      .max(50),
    publishImmediately: z.boolean().optional(),
  })
  .strict();

export const UpdateBroadcastDraftSchema = z
  .object({
    title: z.string().trim().min(3, 'Instruction title must be at least 3 characters').max(180).optional(),
    message: z.string().trim().min(5, 'Instruction message must be at least 5 characters').max(4000).optional(),
    priority: z.enum(['CRITICAL', 'HIGH', 'NORMAL']).optional(),
    departmentIds: z
      .array(z.number().int().positive())
      .min(1, 'Select at least one target department')
      .max(50)
      .optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.title !== undefined ||
      data.message !== undefined ||
      data.priority !== undefined ||
      data.departmentIds !== undefined,
    { message: 'At least one draft broadcast field must be provided.' }
  );

export const CancelBroadcastSchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

export const ViewBroadcastSchema = z
  .object({
    departmentId: z.number().int().positive(),
  })
  .strict();

export const AcknowledgeBroadcastSchema = z
  .object({
    departmentId: z.number().int().positive(),
    responseNote: z.string().trim().max(1000).optional(),
    markCompleted: z.boolean().optional(),
  })
  .strict();

