export type AlertSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export type DisasterCategory =
  | 'VOLCANIC_ASH'
  | 'GEOPOLITICAL_AIRSPACE'
  | 'EXTREME_WEATHER'
  | 'INFRASTRUCTURE_OUTAGE'
  | 'SPACE_WEATHER'
  | 'SEISMIC_TSUNAMI'
  | 'ROUTINE_NOISE';

export type DispatchStatus =
  | 'PROVIDER_ACCEPTED'
  | 'PROVIDER_CONFIRMED'
  | 'LINK_GENERATED'
  | 'REQUEST_FAILED'
  | 'NOT_CONFIGURED';

export interface TeamsDispatchReceipt {
  dispatched: boolean;
  delivered?: boolean;
  status?: DispatchStatus;
  timestamp?: string;
  httpStatus?: number;
  responseDetail?: string;
  payloadSize?: number;
}

export interface WhatsAppDispatchReceipt {
  dispatched: boolean;
  delivered?: boolean;
  status?: DispatchStatus;
  requiresUserAction?: boolean;
  timestamp?: string;
  method?: 'CLICK_TO_CHAT' | 'OPENWA' | 'CALLMEBOT' | 'WEBHOOK';
  targetPhone?: string;
  responseDetail?: string;
  clickToChatUrl?: string;
}

export interface EmailDispatchReceipt {
  dispatched: boolean;
  delivered?: boolean;
  status?: DispatchStatus;
  timestamp?: string;
  recipientCount?: number;
  recipients?: string[];
  responseDetail?: string;
  subject?: string;
}

export interface IngestedNewsItem {
  id: string;
  headline: string;
  summary: string;
  source: string;
  sourceCategory:
    | 'NEWS_WIRE'
    | 'NOTAM'
    | 'VOLCANO_VAAC'
    | 'METEOROLOGY'
    | 'INFRASTRUCTURE'
    | 'EARTHQUAKE_SEISMIC'
    | 'IATA_AIRLINE_OPS';
  publishedAt: string;
  ingestedAt: string;
  // Alert Tracking & Deduplication
  incidentFingerprint: string;
  severity: AlertSeverity;
  previousSeverity?: AlertSeverity;
  hasSeverityChanged: boolean;
  isDuplicateDropped: boolean;
  // Filter evaluation results
  evaluated: boolean;
  priorityScore: number; // 0 - 100
  isFilteredOut: boolean; // true if LOW severity / rejected as noise
  filterReason: string;
  // Aviation disruption metadata (computed by filter)
  estimatedDelayedFlights: number;
  estimatedCancelledFlights: number;
  avgDelayMinutes: number;
  impactedAirports: string[];
  impactedFIRs: string[];
  primaryCorridors: string[];
  recommendedAction?: string;
  notamCode?: string;
  // Resolution state & silent notification tracking
  status?: 'ACTIVE' | 'RESOLVED';
  resolvedAt?: string;
  resolutionNote?: string;
  sourceFeedKey?: string;
  autoResolved?: boolean;
  isManualEntry?: boolean;
  // Cross-verification & live telemetry provenance
  verificationStatus?:
    | 'CROSS_VERIFIED'
    | 'OFFICIAL_PRIMARY'
    | 'MULTI_WIRE_CONFIRMED'
    | 'MANUAL_UNVERIFIED';
  verifiedBy?: string[];
  telemetrySource?:
    | 'FLIGHTAWARE_LIVE'
    | 'HEADLINE_REPORTED'
    | 'ESTIMATED'
    | 'MANUAL_UNVERIFIED';
  // 3 Company Data-Protected Lines:
  teamsDispatch: TeamsDispatchReceipt;
  whatsAppDispatch?: WhatsAppDispatchReceipt;
  emailDispatch?: EmailDispatchReceipt;
}

export interface MaskedSecretInfo {
  configured: boolean;
  masked: string;
}

export type SecretFieldKey =
  | 'msTeamsWebhookUrl'
  | 'whatsAppPhone'
  | 'openWaServerUrl'
  | 'openWaApiKey'
  | 'whatsAppCallMeBotApiKey'
  | 'whatsAppCustomWebhookUrl'
  | 'emailRecipients'
  | 'emailSender'
  | 'emailSmtpHost';

export interface SystemDaemonConfig {
  // Line 1: Microsoft Teams Protected Line
  teamsEnabled: boolean;
  msTeamsWebhookUrl: string;

  // Line 2: WhatsApp Protected Line
  whatsAppEnabled: boolean;
  whatsAppPhone: string;
  openWaServerUrl: string;
  openWaSessionId: string;
  openWaApiKey: string;
  openWaChatId: string;
  whatsAppCallMeBotApiKey: string;
  whatsAppMethod?: 'CLICK_TO_CHAT' | 'OPENWA' | 'CALLMEBOT' | 'WEBHOOK';
  whatsAppCustomWebhookUrl?: string;
  autoDispatchWhatsApp: boolean;

  // Line 3: Email Protected Line
  emailEnabled: boolean;
  emailRecipients: string;
  emailSender: string;
  emailSmtpHost: string;
  autoDispatchEmail: boolean;

  // Global Pipeline & Deduplication Controls
  systemArmed: boolean;
  pollingIntervalSeconds: number;
  minSeverity: 'MEDIUM' | 'HIGH' | 'CRITICAL';
  minFlightImpact: number;
  soundAlertEnabled: boolean;
  autoDispatchTeams: boolean;
  dedupEnabled: boolean;
}

export interface PublicSystemDaemonConfig {
  teamsEnabled: boolean;
  autoDispatchTeams: boolean;

  whatsAppEnabled: boolean;
  whatsAppMethod?: 'CLICK_TO_CHAT' | 'OPENWA' | 'CALLMEBOT' | 'WEBHOOK';
  openWaSessionId: string;
  openWaChatId: string;
  autoDispatchWhatsApp: boolean;

  emailEnabled: boolean;
  autoDispatchEmail: boolean;

  systemArmed: boolean;
  pollingIntervalSeconds: number;
  minSeverity: 'MEDIUM' | 'HIGH' | 'CRITICAL';
  minFlightImpact: number;
  soundAlertEnabled: boolean;
  dedupEnabled: boolean;

  secrets: Record<SecretFieldKey, MaskedSecretInfo>;
}

export interface ConfigUpdatePayload {
  teamsEnabled?: boolean;
  msTeamsWebhookUrl?: string;
  autoDispatchTeams?: boolean;

  whatsAppEnabled?: boolean;
  whatsAppPhone?: string;
  openWaServerUrl?: string;
  openWaSessionId?: string;
  openWaApiKey?: string;
  openWaChatId?: string;
  whatsAppCallMeBotApiKey?: string;
  whatsAppMethod?: 'CLICK_TO_CHAT' | 'OPENWA' | 'CALLMEBOT' | 'WEBHOOK';
  whatsAppCustomWebhookUrl?: string;
  autoDispatchWhatsApp?: boolean;

  emailEnabled?: boolean;
  emailRecipients?: string;
  emailSender?: string;
  emailSmtpHost?: string;
  autoDispatchEmail?: boolean;

  systemArmed?: boolean;
  pollingIntervalSeconds?: number;
  minSeverity?: 'MEDIUM' | 'HIGH' | 'CRITICAL';
  minFlightImpact?: number;
  soundAlertEnabled?: boolean;
  dedupEnabled?: boolean;

  clearSecrets?: SecretFieldKey[];
}

export type UserRole = 'ADMIN' | 'OPERATOR' | 'VIEWER';

export interface AuthSessionUser {
  username: string;
  role: UserRole;
  expiresAt: string;
}

export interface SystemDaemonStats {
  daemonStatus: 'RUNNING' | 'IDLE' | 'PAUSED';
  uptimeSeconds: number;
  totalNewsIngested: number;
  passedToTeamsCount: number;
  droppedNoiseCount: number;
  droppedDuplicateCount: number;
  criticalPushed: number;
  highPushed: number;
  mediumPushed: number;
  teamsDispatches: number;
  whatsAppDispatches: number;
  emailDispatches: number;
  lastIngestedTimestamp?: string;
  lastTeamsDispatchTimestamp?: string;
  lastTeamsDispatchStatus?: string;
  lastWhatsAppDispatchTimestamp?: string;
  lastWhatsAppDispatchStatus?: string;
  lastEmailDispatchTimestamp?: string;
  lastEmailDispatchStatus?: string;
  autoClearedNormalCount?: number;
}
