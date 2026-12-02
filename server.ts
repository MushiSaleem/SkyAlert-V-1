import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';
import { ZodError } from 'zod';
import {
  createOriginAndCsrfValidator,
  parseTrustProxySetting,
  SkyAlertAuthManager,
  type TrustProxyConfig,
} from './src/server/auth.ts';
import {
  maskSecret,
  redactDaemonConfig,
  sanitizeSecretText,
  SECRET_CONFIG_KEYS,
  stripSecretsForDisk,
} from './src/server/redaction.ts';
import {
  AcknowledgeBroadcastSchema,
  AuthLoginSchema,
  AuthRoleCreateSchema,
  CancelBroadcastSchema,
  ConfigUpdateSchema,
  CreateBroadcastSchema,
  CreateDepartmentSchema,
  CreateOpsUserSchema,
  DispatchItemSchema,
  ManualIngestSchema,
  ResetOpsUserPinSchema,
  ResolveItemSchema,
  TestEmailSchema,
  TestTeamsSchema,
  TestTeamsWelcomeSchema,
  TestWhatsAppSchema,
  UpdateBroadcastDraftSchema,
  UpdateDepartmentSchema,
  UpdateIncidentSchema,
  UpdateOpsUserSchema,
  ViewBroadcastSchema,
} from './src/server/schemas.ts';
import { safeOutboundHttpsRequest, validateOutboundUrl } from './src/server/ssrf.ts';
import { db, isSqlConfigured } from './src/db/index.ts';
import {
  BroadcastStoreError,
  createPgBroadcastStore,
  type BroadcastStore,
} from './src/db/broadcastStore.ts';
import {
  UserStoreError,
  createPgUserStore,
  type UserStore,
} from './src/db/userStore.ts';
import { isWallboardDataStale, projectWallboardIncident } from './src/utils/wallboardUtils.ts';
import type {
  AlertSeverity,
  EmailDispatchReceipt,
  IngestedNewsItem,
  SystemDaemonConfig,
  SystemDaemonStats,
  TeamsDispatchReceipt,
  UserRole,
  WallboardBroadcastSummary,
  WallboardPayload,
  WhatsAppDispatchReceipt,
} from './src/types/alert.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_STORAGE_PATH = path.join(__dirname, '.skyalert-config.json');

process.on('uncaughtException', (err) => {
  console.error('[SkyAlert Server] Handled uncaughtException:', sanitizeSecretText(err.message));
});
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.error('[SkyAlert Server] Handled unhandledRejection:', sanitizeSecretText(msg));
});

// --------------------------------------------------------------------------
// DEDUPLICATION & ERROR RATE-LIMITING
// --------------------------------------------------------------------------

const reportedErrorMessages = new Set<string>();

function logErrorOnce(errorKey: string, message: string) {
  if (reportedErrorMessages.has(errorKey)) return;
  reportedErrorMessages.add(errorKey);
  console.warn(`[SkyAlert] ${message}`);
}

interface TrackedIncidentState {
  fingerprint: string;
  lastSeverity: AlertSeverity;
  lastNotifiedAt: string;
  count: number;
}
const trackedIncidents = new Map<string, TrackedIncidentState>();

function getIncidentFingerprint(headline: string, category: string, sourceFeedKey?: string): string {
  if (sourceFeedKey) {
    return `FEED_${sourceFeedKey.replace(/[^a-zA-Z0-9_:-]/g, '_').toUpperCase()}`;
  }
  const norm = headline.toLowerCase();
  const clean = norm
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !['the', 'and', 'for', 'with', 'from', 'into', 'near', 'alert', 'advisory', 'update', 'bulletin'].includes(w))
    .slice(0, 6)
    .join('_');
  return `INCIDENT_${category}_${clean || 'ALERT'}`.toUpperCase();
}

// --------------------------------------------------------------------------
// TEAMS FORMATTERS
// --------------------------------------------------------------------------

function getServerHonestTelemetry(item: Partial<IngestedNewsItem>): {
  delayedLabel: string;
  cancelledLabel: string;
  avgDelayLabel: string;
} {
  const delayed = item.estimatedDelayedFlights || 0;
  const cancelled = item.estimatedCancelledFlights || 0;
  const avg = item.avgDelayMinutes || 0;
  const isVerifiedSource =
    item.telemetrySource === 'FLIGHTAWARE_LIVE' ||
    item.telemetrySource === 'HEADLINE_REPORTED' ||
    (item.telemetrySource === undefined && (delayed > 0 || cancelled > 0));

  if (!isVerifiedSource) {
    return {
      delayedLabel: 'Not yet verified',
      cancelledLabel: 'Not yet verified',
      avgDelayLabel: avg > 0 ? `+${avg} mins` : 'Not yet verified',
    };
  }

  return {
    delayedLabel: delayed > 0 ? `${delayed.toLocaleString()} flights` : 'Not yet verified',
    cancelledLabel: cancelled > 0 ? `${cancelled.toLocaleString()} flights` : 'Not yet verified',
    avgDelayLabel: avg > 0 ? `+${avg} mins (~${(avg / 60).toFixed(1)} hrs)` : 'Not yet verified',
  };
}

function buildTeamsMessageCard(item: IngestedNewsItem) {
  const isCritical = item.severity === 'CRITICAL';
  const isHigh = item.severity === 'HIGH';
  const themeColor = isCritical ? 'D83B01' : isHigh ? 'FF8C00' : '0078D4';
  const statusEmoji = isCritical ? '🚨' : isHigh ? '⚠️' : '⚡';
  const telemetry = getServerHonestTelemetry(item);

  return {
    '@type': 'MessageCard',
    '@context': 'http://schema.org/extensions',
    themeColor: themeColor,
    summary: `${statusEmoji} [${item.severity}] Flight Disruption: ${item.headline}`,
    sections: [
      {
        activityTitle: `${statusEmoji} [${item.severity} DISRUPTION] ${item.headline}`,
        activitySubtitle: `Source: ${item.source} (${item.sourceCategory}) • Priority Score: ${item.priorityScore}/100 • ${new Date(item.ingestedAt).toUTCString()}`,
        text: item.summary,
        facts: [
          { name: 'Disaster Category', value: item.sourceCategory.replace(/_/g, ' ') },
          { name: 'Delayed Flights', value: telemetry.delayedLabel },
          { name: 'Cancellations', value: telemetry.cancelledLabel },
          { name: 'Average Delay Ripple', value: telemetry.avgDelayLabel },
          { name: 'Impacted Hubs', value: item.impactedAirports.join(', ') || 'Global routing' },
          { name: 'Impacted FIRs / Corridors', value: item.impactedFIRs.concat(item.primaryCorridors).join(' | ') || 'Transcontinental' },
          { name: 'NOTAM / Bulletin Ref', value: item.notamCode || 'URGENT-NOTAM-ADVISORY' },
          { name: 'Command Directive', value: item.recommendedAction || 'Monitor ATC flow restrictions and notify dispatch desk.' },
        ],
        markdown: true,
      },
    ],
  };
}

// --------------------------------------------------------------------------
// NOISE FILTER SCORING ENGINE (Evidence-based, zero fabricated impact scores)
// --------------------------------------------------------------------------

function evaluateNewsNoiseFilter(
  item: Partial<IngestedNewsItem>,
  config?: Partial<SystemDaemonConfig>
) {
  const minSeverity = config?.minSeverity || 'HIGH';
  const minFlightImpact = config?.minFlightImpact ?? 40;

  // If deterministic classifier already tagged this as LOW (e.g. PR award, routine curfew, or noise), preserve LOW
  if (item.severity === 'LOW' || (item.priorityScore !== undefined && item.priorityScore <= 25)) {
    const lowScore = Math.min(25, Math.max(5, item.priorityScore ?? 12));
    return {
      allowBroadcast: false,
      severity: 'LOW' as AlertSeverity,
      priorityScore: lowScore,
      reason: `DROPPED AS NON-DISRUPTION / LOW NOISE: Priority score ${lowScore}/100. Routine bulletin, non-operational press item, or negligible impact quarantined automatically.`,
    };
  }

  let score = 0;

  switch (item.sourceCategory) {
    case 'VOLCANO_VAAC':
      score += 44;
      break;
    case 'EARTHQUAKE_SEISMIC':
      score += 40;
      break;
    case 'INFRASTRUCTURE':
      score += 36;
      break;
    case 'NOTAM':
      score += 34;
      break;
    case 'METEOROLOGY':
      score += 30;
      break;
    case 'IATA_AIRLINE_OPS':
      score += 28;
      break;
    case 'NEWS_WIRE':
    default:
      score += 20;
      break;
  }

  const totalFlightsImpacted = (item.estimatedDelayedFlights || 0) + (item.estimatedCancelledFlights || 0);
  const avgDelay = item.avgDelayMinutes || 0;

  if (totalFlightsImpacted >= 1000) {
    score += 36;
  } else if (totalFlightsImpacted >= 350) {
    score += 28;
  } else if (totalFlightsImpacted >= 120) {
    score += 20;
  } else if (totalFlightsImpacted >= 40) {
    score += 12;
  } else if (totalFlightsImpacted > 0) {
    score += 4;
  } else {
    // When live flight count telemetry is not yet available, score from verified operational significance rather than inventing flight numbers
    if (item.severity === 'CRITICAL') {
      score += 32;
    } else if (item.severity === 'HIGH') {
      score += 22;
    } else if (item.severity === 'MEDIUM') {
      score += 10;
    }
    if (avgDelay >= 120) {
      score += 10;
    } else if (avgDelay >= 45) {
      score += 5;
    }
  }

  const firCount = item.impactedFIRs?.length || 0;
  if (firCount >= 3) {
    score += 12;
  } else if (firCount >= 1) {
    score += 6;
  }

  const megaHubs = [
    'HND', 'NRT', 'KIX', 'LHR', 'JFK', 'EWR', 'DXB', 'SIN',
    'FRA', 'CDG', 'HKG', 'LAX', 'AMS', 'ORD', 'DOH', 'ATL',
    'DFW', 'SFO', 'MIA', 'ICN', 'IST', 'SYD', 'PEK', 'PVG',
    'SEA', 'DEN', 'MSP', 'IAH', 'MCO', 'BOS', 'ZRH', 'MAD',
    'TPE', 'BKK', 'DEL', 'BOM', 'YYZ', 'GRU', 'POM'
  ];
  const airportCount = item.impactedAirports?.length || 0;
  const hasMegaHub = item.impactedAirports?.some((hub) => megaHubs.includes(hub.toUpperCase()));
  if (hasMegaHub) {
    score += 12;
  }
  if (airportCount >= 4) {
    score += 8;
  } else if (airportCount >= 2) {
    score += 4;
  }

  // Verification confidence weighting
  const corroboratingSources = item.verifiedBy?.length || 0;
  if (item.verificationStatus === 'CROSS_VERIFIED' || corroboratingSources >= 2) {
    score += 6;
  } else if (
    item.verificationStatus === 'OFFICIAL_PRIMARY' ||
    item.verificationStatus === 'MULTI_WIRE_CONFIRMED'
  ) {
    score += 4;
  }

  const finalScore = Math.min(100, Math.max(5, score));

  let calculatedSeverity: AlertSeverity = 'LOW';
  if (finalScore >= 82) {
    calculatedSeverity = 'CRITICAL';
  } else if (finalScore >= 64) {
    calculatedSeverity = 'HIGH';
  } else if (finalScore >= 45) {
    calculatedSeverity = 'MEDIUM';
  } else {
    calculatedSeverity = 'LOW';
  }

  const severityRank: Record<AlertSeverity, number> = {
    LOW: 1,
    MEDIUM: 2,
    HIGH: 3,
    CRITICAL: 4,
  };

  const minSeverityRank = severityRank[minSeverity];
  const currentSeverityRank = severityRank[calculatedSeverity];

  const isCriticalHazardOverride =
    (item.sourceCategory === 'VOLCANO_VAAC' && calculatedSeverity !== 'LOW') ||
    (item.sourceCategory === 'EARTHQUAKE_SEISMIC' && (calculatedSeverity === 'CRITICAL' || calculatedSeverity === 'HIGH'));
  const isOperationalImpactWithoutCounts =
    totalFlightsImpacted === 0 &&
    (calculatedSeverity === 'CRITICAL' || calculatedSeverity === 'HIGH') &&
    (airportCount > 0 ||
      firCount > 0 ||
      item.verificationStatus === 'OFFICIAL_PRIMARY' ||
      item.verificationStatus === 'CROSS_VERIFIED' ||
      item.verificationStatus === 'MULTI_WIRE_CONFIRMED' ||
      isCriticalHazardOverride);
  const passesFlightThreshold =
    totalFlightsImpacted >= minFlightImpact ||
    isCriticalHazardOverride ||
    isOperationalImpactWithoutCounts;
  const passesSeverityThreshold = currentSeverityRank >= minSeverityRank && calculatedSeverity !== 'LOW';

  if (!passesSeverityThreshold || !passesFlightThreshold) {
    let reason = '';
    if (calculatedSeverity === 'LOW') {
      reason = `DROPPED AS LOW NOISE: Priority score ${finalScore}/100. Routine local delay or isolated ground friction does not qualify for broadcast.`;
    } else if (!passesFlightThreshold) {
      reason = `DROPPED AS LOW NOISE: Reported/verified flight impact (${totalFlightsImpacted} flights) is below minimum threshold (${minFlightImpact} flights).`;
    } else {
      reason = `SUPPRESSED: Severity ${calculatedSeverity} is below configured minimum (${minSeverity}).`;
    }

    return {
      allowBroadcast: false,
      severity: calculatedSeverity,
      priorityScore: finalScore,
      reason,
    };
  }

  const volumeDesc =
    totalFlightsImpacted > 0
      ? `${totalFlightsImpacted.toLocaleString()} flights affected across ${item.impactedAirports?.join(', ') || 'affected hubs'}.`
      : `Operational hub/airspace scope: ${item.impactedAirports?.join(', ') || item.impactedFIRs?.join(', ') || 'affected region'} (flight count telemetry pending verification).`;

  return {
    allowBroadcast: true,
    severity: calculatedSeverity,
    priorityScore: finalScore,
    reason: `QUALIFIED FOR OPERATIONS: ${calculatedSeverity} priority with disruption score ${finalScore}/100. ${volumeDesc}`,
  };
}

// --------------------------------------------------------------------------
// LIVE NEWS STREAM & CONFIG PERSISTENCE (ZERO MOCK DATA)
// --------------------------------------------------------------------------

const INITIAL_NEWS_ITEMS: IngestedNewsItem[] = [];

let newsItems: IngestedNewsItem[] = [];
let autoClearedNormalCount = 0;
const clearedIncidentHistory = new Map<string, { resolvedAtMs: number; publishedAt?: string }>();

const DEFAULT_DAEMON_CONFIG: SystemDaemonConfig = {
  // Line 1: MS Teams Protected Line
  teamsEnabled: true,
  msTeamsWebhookUrl: '',
  autoDispatchTeams: true,

  // Line 2: WhatsApp Protected Line (OpenWA HTTPS, CallMeBot, Webhook, Click-to-Chat)
  whatsAppEnabled: true,
  whatsAppMethod: 'OPENWA',
  whatsAppPhone: '',
  whatsAppCallMeBotApiKey: '',
  whatsAppCustomWebhookUrl: '',
  openWaServerUrl: '',
  openWaSessionId: 'default',
  openWaApiKey: '',
  openWaChatId: '',
  autoDispatchWhatsApp: true,

  // Line 3: Email Protected Line (unconfigured until real transport is added)
  emailEnabled: false,
  emailRecipients: '',
  emailSender: '',
  emailSmtpHost: '',
  autoDispatchEmail: false,

  // Pipeline & Anti-Duplicate Controls
  systemArmed: true,
  pollingIntervalSeconds: 20,
  minSeverity: 'HIGH',
  minFlightImpact: 40,
  soundAlertEnabled: false,
  dedupEnabled: true,
};

function loadSavedConfig(skipDisk = false): SystemDaemonConfig {
  if (skipDisk) return { ...DEFAULT_DAEMON_CONFIG };
  try {
    if (fs.existsSync(CONFIG_STORAGE_PATH)) {
      const raw = fs.readFileSync(CONFIG_STORAGE_PATH, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const merged: SystemDaemonConfig = { ...DEFAULT_DAEMON_CONFIG };

      if (typeof parsed.teamsEnabled === 'boolean') merged.teamsEnabled = parsed.teamsEnabled;
      if (typeof parsed.autoDispatchTeams === 'boolean') merged.autoDispatchTeams = parsed.autoDispatchTeams;
      if (typeof parsed.whatsAppEnabled === 'boolean') merged.whatsAppEnabled = parsed.whatsAppEnabled;
      if (
        parsed.whatsAppMethod === 'CLICK_TO_CHAT' ||
        parsed.whatsAppMethod === 'OPENWA' ||
        parsed.whatsAppMethod === 'CALLMEBOT' ||
        parsed.whatsAppMethod === 'WEBHOOK'
      ) {
        merged.whatsAppMethod = parsed.whatsAppMethod;
      }
      if (typeof parsed.openWaSessionId === 'string') merged.openWaSessionId = parsed.openWaSessionId;
      if (typeof parsed.autoDispatchWhatsApp === 'boolean') merged.autoDispatchWhatsApp = parsed.autoDispatchWhatsApp;
      if (typeof parsed.emailEnabled === 'boolean') merged.emailEnabled = parsed.emailEnabled;
      if (typeof parsed.autoDispatchEmail === 'boolean') merged.autoDispatchEmail = parsed.autoDispatchEmail;
      if (typeof parsed.systemArmed === 'boolean') merged.systemArmed = parsed.systemArmed;
      if (typeof parsed.pollingIntervalSeconds === 'number' && parsed.pollingIntervalSeconds >= 10) {
        merged.pollingIntervalSeconds = parsed.pollingIntervalSeconds;
      }
      if (parsed.minSeverity === 'MEDIUM' || parsed.minSeverity === 'HIGH' || parsed.minSeverity === 'CRITICAL') {
        merged.minSeverity = parsed.minSeverity;
      }
      if (typeof parsed.minFlightImpact === 'number' && parsed.minFlightImpact >= 10) {
        merged.minFlightImpact = parsed.minFlightImpact;
      }
      if (typeof parsed.soundAlertEnabled === 'boolean') merged.soundAlertEnabled = parsed.soundAlertEnabled;
      if (typeof parsed.dedupEnabled === 'boolean') merged.dedupEnabled = parsed.dedupEnabled;

      // Scrub any legacy plaintext secrets from disk immediately
      persistDaemonConfig(merged);
      return merged;
    }
  } catch (err) {
    console.warn('[SkyAlert] Could not load saved config, using defaults:', sanitizeSecretText(err instanceof Error ? err.message : String(err)));
  }
  return { ...DEFAULT_DAEMON_CONFIG };
}

function persistDaemonConfig(cfg: SystemDaemonConfig) {
  try {
    const safeDiskPayload = stripSecretsForDisk(cfg);
    fs.writeFileSync(CONFIG_STORAGE_PATH, JSON.stringify(safeDiskPayload, null, 2), 'utf-8');
  } catch (err) {
    logErrorOnce('CONFIG_SAVE_ERR', `Unable to persist config file: ${sanitizeSecretText(err instanceof Error ? err.message : String(err))}`);
  }
}

let daemonConfig: SystemDaemonConfig = loadSavedConfig();

const startTime = Date.now();
interface SseClientEntry {
  res: Response;
  jti: string;
  expiresAtMs: number;
  cleanup: () => void;
}
const sseClients = new Map<Response, SseClientEntry>();
let activeAuthManager: SkyAlertAuthManager | null = null;

function closeSseClient(entry: SseClientEntry) {
  try {
    entry.cleanup();
  } catch {
    sseClients.delete(entry.res);
  }
  try {
    if (!entry.res.writableEnded && !entry.res.destroyed) {
      entry.res.end();
    }
  } catch {
    // Ignore close errors on already-torn sockets
  }
}

function closeSseSessionsForJti(jti: string) {
  for (const entry of Array.from(sseClients.values())) {
    if (entry.jti === jti) {
      closeSseClient(entry);
    }
  }
}

function closeSseSessionsForJtis(jtis: string[]) {
  if (jtis.length === 0) return;
  const set = new Set(jtis);
  for (const entry of Array.from(sseClients.values())) {
    if (set.has(entry.jti)) {
      closeSseClient(entry);
    }
  }
}

function pruneExpiredSseClients() {
  const nowMs = Date.now();
  for (const entry of Array.from(sseClients.values())) {
    const sessionValid = activeAuthManager ? activeAuthManager.isSessionActive(entry.jti) : true;
    if (nowMs >= entry.expiresAtMs || !sessionValid || entry.res.writableEnded || entry.res.destroyed) {
      closeSseClient(entry);
    }
  }
}

function calculateDaemonStats(): SystemDaemonStats {
  const criticalPushed = newsItems.filter((i) => !i.isFilteredOut && !i.isDuplicateDropped && i.severity === 'CRITICAL').length;
  const highPushed = newsItems.filter((i) => !i.isFilteredOut && !i.isDuplicateDropped && i.severity === 'HIGH').length;
  const mediumPushed = newsItems.filter((i) => !i.isFilteredOut && !i.isDuplicateDropped && i.severity === 'MEDIUM').length;
  const passedToTeamsCount = newsItems.filter((i) => !i.isFilteredOut && !i.isDuplicateDropped).length;
  const droppedNoiseCount = newsItems.filter((i) => i.isFilteredOut).length;
  const droppedDuplicateCount = newsItems.filter((i) => i.isDuplicateDropped).length;

  let lastTeamsDispatchTimestamp: string | undefined;
  let lastTeamsDispatchStatus: string | undefined;
  let lastWhatsAppDispatchTimestamp: string | undefined;
  let lastWhatsAppDispatchStatus: string | undefined;
  let lastEmailDispatchTimestamp: string | undefined;
  let lastEmailDispatchStatus: string | undefined;

  let teamsDispatches = 0;
  let whatsAppDispatches = 0;
  let emailDispatches = 0;

  for (const item of newsItems) {
    if (item.teamsDispatch?.dispatched) {
      teamsDispatches++;
      if (item.teamsDispatch.timestamp) {
        if (!lastTeamsDispatchTimestamp || item.teamsDispatch.timestamp > lastTeamsDispatchTimestamp) {
          lastTeamsDispatchTimestamp = item.teamsDispatch.timestamp;
          lastTeamsDispatchStatus = item.teamsDispatch.responseDetail;
        }
      }
    }
    if (item.whatsAppDispatch?.dispatched) {
      whatsAppDispatches++;
      if (item.whatsAppDispatch.timestamp) {
        if (!lastWhatsAppDispatchTimestamp || item.whatsAppDispatch.timestamp > lastWhatsAppDispatchTimestamp) {
          lastWhatsAppDispatchTimestamp = item.whatsAppDispatch.timestamp;
          lastWhatsAppDispatchStatus = item.whatsAppDispatch.responseDetail;
        }
      }
    }
    if (item.emailDispatch?.dispatched) {
      emailDispatches++;
      if (item.emailDispatch.timestamp) {
        if (!lastEmailDispatchTimestamp || item.emailDispatch.timestamp > lastEmailDispatchTimestamp) {
          lastEmailDispatchTimestamp = item.emailDispatch.timestamp;
          lastEmailDispatchStatus = item.emailDispatch.responseDetail;
        }
      }
    }
  }

  return {
    daemonStatus: daemonConfig.systemArmed ? 'RUNNING' : 'PAUSED',
    uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
    totalNewsIngested: newsItems.length,
    passedToTeamsCount,
    droppedNoiseCount,
    droppedDuplicateCount,
    criticalPushed,
    highPushed,
    mediumPushed,
    teamsDispatches,
    whatsAppDispatches,
    emailDispatches,
    lastIngestedTimestamp: newsItems[0]?.ingestedAt,
    lastTeamsDispatchTimestamp,
    lastTeamsDispatchStatus,
    lastWhatsAppDispatchTimestamp,
    lastWhatsAppDispatchStatus,
    lastEmailDispatchTimestamp,
    lastEmailDispatchStatus,
    autoClearedNormalCount,
    ...(lastDegradedFeeds.length > 0 ? { degradedFeeds: [...lastDegradedFeeds] } : {}),
  };
}

function formatWhatsAppNotification(item: IngestedNewsItem): string {
  const emoji = item.severity === 'CRITICAL' ? '🚨🚨 *CRITICAL FLIGHT DISASTER*' : item.severity === 'HIGH' ? '⚠️ *HIGH FLIGHT DELAY ALERT*' : '⚡ *MEDIUM DISRUPTION*';
  const telemetry = getServerHonestTelemetry(item);

  return (
`${emoji}
*GLOBAL FLIGHT DELAY NOTIFICATION*
Priority Disruption Score: ${item.priorityScore}/100

📍 *Incident:* ${item.headline}
🌐 *Source:* ${item.source} (${item.sourceCategory.replace(/_/g, ' ')})
🕒 *Time (UTC):* ${new Date(item.ingestedAt).toUTCString()}

*FLIGHT IMPACT:*
• ✈️ Delayed Flights: *${telemetry.delayedLabel}*
• ❌ Cancellations: *${telemetry.cancelledLabel}*
• ⏳ Average Delay: *${telemetry.avgDelayLabel}*

*AFFECTED AIRSPACE & HUBS:*
• Airports: ${item.impactedAirports.join(', ')}
• FIRs: ${item.impactedFIRs.join(', ')}
• Corridors: ${item.primaryCorridors.join(' | ')}

📋 *OPERATIONAL DIRECTIVE:*
${item.recommendedAction || 'Monitor ATC flow restrictions and notify station dispatch desks.'}

🔖 *NOTAM:* ${item.notamCode || 'URGENT-FLIGHT-DISRUPTION'}
_SkyAlert Company Protected Line_`
  );
}

export class PollTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Live feed scan exceeded watchdog timeout (${timeoutMs}ms).`);
    this.name = 'PollTimeoutError';
  }
}

export class ScanCancelledError extends Error {
  constructor(message = 'Live feed scan cancelled.') {
    super(message);
    this.name = 'ScanCancelledError';
  }
}

let scanGeneration = 0;
let isPollingInProgress = false;
let activePollAbortController: AbortController | null = null;
let activePollPromise: Promise<unknown> | null = null;
let lastSuccessfulPollAt: string | null = null;
let lastScanAttemptAt: string | null = null;
let lastPollError: string | null = null;
let lastDegradedFeeds: string[] = [];

function isScanCancelled(signal?: AbortSignal, expectedGeneration?: number): boolean {
  if (signal?.aborted) return true;
  if (expectedGeneration !== undefined && expectedGeneration !== scanGeneration) return true;
  return false;
}

function throwIfScanCancelled(signal?: AbortSignal, expectedGeneration?: number, context?: string): void {
  if (signal?.aborted) {
    if (signal.reason instanceof Error) {
      throw signal.reason;
    }
    throw new ScanCancelledError(context ? `Live feed scan cancelled (${context}).` : 'Live feed scan aborted.');
  }
  if (expectedGeneration !== undefined && expectedGeneration !== scanGeneration) {
    throw new ScanCancelledError(
      context
        ? `Scan generation ${expectedGeneration} invalidated by reset at ${context}.`
        : `Scan generation ${expectedGeneration} invalidated by system reset.`
    );
  }
}

async function dispatchToWhatsAppChannel(
  config: SystemDaemonConfig,
  item: IngestedNewsItem,
  requestFn: typeof safeOutboundHttpsRequest = safeOutboundHttpsRequest,
  dispatchControl?: { signal?: AbortSignal; generation?: number }
): Promise<WhatsAppDispatchReceipt> {
  throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'whatsapp dispatch entry');

  const targetPhone = (config.whatsAppPhone || '').trim();
  const rawText = formatWhatsAppNotification(item);
  const now = new Date().toISOString();
  const method = config.whatsAppMethod || 'OPENWA';

  if (!targetPhone) {
    return {
      dispatched: false,
      delivered: false,
      status: 'NOT_CONFIGURED',
      method,
      responseDetail: 'WhatsApp company phone number or Group JID is not configured.',
    };
  }

  const cleanPhone = targetPhone.replace(/[^0-9+@.a-zA-Z_-]/g, '');
  const maskedPhone = maskSecret(cleanPhone).masked;

  // 1. Click-to-Chat link generation (truthful: requires manual user send; standardized https://wa.me/)
  if (method === 'CLICK_TO_CHAT') {
    const waDigits = cleanPhone.replace(/[^0-9]/g, '');
    if (cleanPhone.includes('@') || waDigits.length < 7 || waDigits.length > 15) {
      return {
        dispatched: false,
        delivered: false,
        status: 'NOT_CONFIGURED',
        timestamp: now,
        method: 'CLICK_TO_CHAT',
        targetPhone: maskedPhone,
        responseDetail:
          'Click-to-Chat requires a valid international phone number (7–15 digits); Group JIDs are only supported by OpenWA or custom webhooks.',
      };
    }

    const directLink = `https://wa.me/${waDigits}?text=${encodeURIComponent(rawText)}`;
    return {
      dispatched: false,
      delivered: false,
      status: 'LINK_GENERATED',
      requiresUserAction: true,
      timestamp: now,
      method: 'CLICK_TO_CHAT',
      targetPhone: maskedPhone,
      responseDetail: `Manual WhatsApp Web/App link generated for ${maskedPhone}. Operator confirmation required to send.`,
      clickToChatUrl: directLink,
    };
  }

  // 2. OpenWA remote HTTPS API
  if (method === 'OPENWA') {
    const openWaBase = (config.openWaServerUrl || '').trim().replace(/\/+$/, '');
    if (!openWaBase) {
      return {
        dispatched: false,
        delivered: false,
        status: 'NOT_CONFIGURED',
        timestamp: now,
        method: 'OPENWA',
        targetPhone: maskedPhone,
        responseDetail: 'OpenWA HTTPS server endpoint is not configured.',
      };
    }

    const chatId = config.openWaChatId || (cleanPhone.includes('@') ? cleanPhone : `${cleanPhone.replace('+', '')}@c.us`);
    const openWaEndpoint = `${openWaBase}/api/sendText`;

    try {
      throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'openwa pre-request');
      const response = await requestFn(openWaEndpoint, {
        method: 'POST',
        purpose: 'OPENWA',
        headers: {
          'Content-Type': 'application/json',
          ...(config.openWaApiKey ? { Authorization: `Bearer ${config.openWaApiKey.trim()}` } : {}),
        },
        body: JSON.stringify({
          chatId,
          text: rawText,
          session: config.openWaSessionId || 'default',
        }),
        timeoutMs: 5000,
        signal: dispatchControl?.signal,
      });
      throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'openwa post-request');

      return {
        dispatched: response.ok,
        delivered: response.ok,
        status: response.ok ? 'PROVIDER_ACCEPTED' : 'REQUEST_FAILED',
        timestamp: now,
        method: 'OPENWA',
        targetPhone: maskedPhone,
        responseDetail: response.ok
          ? `OpenWA API accepted message for ${maskedPhone}.`
          : `OpenWA API rejected request (HTTP ${response.status}).`,
      };
    } catch (err: unknown) {
      if (
        err instanceof ScanCancelledError ||
        err instanceof PollTimeoutError ||
        isScanCancelled(dispatchControl?.signal, dispatchControl?.generation)
      ) {
        throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'openwa catch');
        throw err;
      }
      const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err));
      logErrorOnce('openwa_err', `OpenWA dispatch failed: ${msg}`);
      return {
        dispatched: false,
        delivered: false,
        status: 'REQUEST_FAILED',
        timestamp: now,
        method: 'OPENWA',
        targetPhone: maskedPhone,
        responseDetail: `OpenWA delivery failed: ${msg}`,
      };
    }
  }

  // 3. CallMeBot HTTPS API
  if (method === 'CALLMEBOT') {
    const apiKey = (config.whatsAppCallMeBotApiKey || '').trim();
    if (!apiKey) {
      return {
        dispatched: false,
        delivered: false,
        status: 'NOT_CONFIGURED',
        timestamp: now,
        method: 'CALLMEBOT',
        targetPhone: maskedPhone,
        responseDetail: 'CallMeBot API key is not configured.',
      };
    }

    try {
      throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'callmebot pre-request');
      const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(
        cleanPhone
      )}&text=${encodeURIComponent(rawText)}&apikey=${encodeURIComponent(apiKey)}`;

      const response = await requestFn(url, {
        method: 'GET',
        purpose: 'WHATSAPP_WEBHOOK',
        timeoutMs: 6000,
        signal: dispatchControl?.signal,
      });
      throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'callmebot post-request');

      return {
        dispatched: response.ok,
        delivered: response.ok,
        status: response.ok ? 'PROVIDER_ACCEPTED' : 'REQUEST_FAILED',
        timestamp: now,
        method: 'CALLMEBOT',
        targetPhone: maskedPhone,
        responseDetail: response.ok
          ? `CallMeBot accepted message for ${maskedPhone}.`
          : `CallMeBot HTTP ${response.status}: ${sanitizeSecretText(response.bodyText.slice(0, 100))}`,
      };
    } catch (err: unknown) {
      if (
        err instanceof ScanCancelledError ||
        err instanceof PollTimeoutError ||
        isScanCancelled(dispatchControl?.signal, dispatchControl?.generation)
      ) {
        throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'callmebot catch');
        throw err;
      }
      const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err));
      logErrorOnce('callmebot_err', `CallMeBot network error: ${msg}`);
      return {
        dispatched: false,
        delivered: false,
        status: 'REQUEST_FAILED',
        timestamp: now,
        method: 'CALLMEBOT',
        targetPhone: maskedPhone,
        responseDetail: `CallMeBot request failed: ${msg}`,
      };
    }
  }

  // 4. Custom HTTPS Webhook
  if (method === 'WEBHOOK') {
    const customWebhook = (config.whatsAppCustomWebhookUrl || '').trim();
    if (!customWebhook) {
      return {
        dispatched: false,
        delivered: false,
        status: 'NOT_CONFIGURED',
        timestamp: now,
        method: 'WEBHOOK',
        targetPhone: maskedPhone,
        responseDetail: 'Custom WhatsApp HTTPS webhook URL is not configured.',
      };
    }

    try {
      throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'wa webhook pre-request');
      const response = await requestFn(customWebhook, {
        method: 'POST',
        purpose: 'WHATSAPP_WEBHOOK',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipient: cleanPhone,
          message: rawText,
          itemId: item.id,
          severity: item.severity,
          timestamp: now,
        }),
        timeoutMs: 6000,
        signal: dispatchControl?.signal,
      });
      throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'wa webhook post-request');

      return {
        dispatched: response.ok,
        delivered: response.ok,
        status: response.ok ? 'PROVIDER_ACCEPTED' : 'REQUEST_FAILED',
        timestamp: now,
        method: 'WEBHOOK',
        targetPhone: maskedPhone,
        responseDetail: response.ok
          ? `Webhook HTTP ${response.status} accepted for ${maskedPhone}.`
          : `Webhook rejected payload (HTTP ${response.status}).`,
      };
    } catch (err: unknown) {
      if (
        err instanceof ScanCancelledError ||
        err instanceof PollTimeoutError ||
        isScanCancelled(dispatchControl?.signal, dispatchControl?.generation)
      ) {
        throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'wa webhook catch');
        throw err;
      }
      const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err));
      logErrorOnce('wa_webhook_err', `WhatsApp Webhook error: ${msg}`);
      return {
        dispatched: false,
        delivered: false,
        status: 'REQUEST_FAILED',
        timestamp: now,
        method: 'WEBHOOK',
        targetPhone: maskedPhone,
        responseDetail: `WhatsApp Webhook failed: ${msg}`,
      };
    }
  }

  return {
    dispatched: false,
    delivered: false,
    status: 'NOT_CONFIGURED',
    timestamp: now,
    method: 'OPENWA',
    targetPhone: maskedPhone,
    responseDetail: 'No automated WhatsApp transport configured.',
  };
}

async function dispatchToEmailChannel(
  config: SystemDaemonConfig,
  item: IngestedNewsItem
): Promise<EmailDispatchReceipt> {
  const recipients = config.emailRecipients
    ? config.emailRecipients.split(/[,;\s]+/).filter(Boolean)
    : [];
  const now = new Date().toISOString();
  const emailSubject = `[SkyAlert ${item.severity}] ${item.headline} (~${(item.estimatedDelayedFlights || 0).toLocaleString()} flights)`;

  if (recipients.length === 0) {
    return {
      dispatched: false,
      delivered: false,
      status: 'NOT_CONFIGURED',
      timestamp: now,
      responseDetail: 'Email channel is not configured: no company email recipients or SMTP transport configured.',
      subject: emailSubject,
    };
  }

  // Truthful Stage 1 behavior: no SMTP / email relay transport is wired in this stage.
  return {
    dispatched: false,
    delivered: false,
    status: 'NOT_CONFIGURED',
    timestamp: now,
    recipientCount: recipients.length,
    responseDetail: 'Email transport (SMTP/relay provider) is not configured on the server; message was not sent.',
    subject: emailSubject,
  };
}

function broadcastSSE(eventType: string, data: unknown) {
  try {
    pruneExpiredSseClients();
    const rawJson = JSON.stringify(data);
    const sseDataBlock = rawJson
      .split('\n')
      .map((line) => `data: ${line}`)
      .join('\n');
    const payload = `event: ${eventType}\n${sseDataBlock}\n\n`;

    for (const entry of Array.from(sseClients.values())) {
      try {
        if (entry.res.writableEnded || entry.res.destroyed) {
          closeSseClient(entry);
        } else {
          entry.res.write(payload, (err) => {
            if (err) closeSseClient(entry);
          });
        }
      } catch {
        closeSseClient(entry);
      }
    }
  } catch (err) {
    console.error('broadcastSSE error:', sanitizeSecretText(err instanceof Error ? err.message : String(err)));
  }
}

// Initialize Gemini SDK with User-Agent header
let ai: GoogleGenAI | null = null;
if (process.env.GEMINI_API_KEY) {
  ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function dispatchToMSTeamsChannel(
  webhookUrl: string,
  item: IngestedNewsItem,
  requestFn: typeof safeOutboundHttpsRequest = safeOutboundHttpsRequest,
  dispatchControl?: { signal?: AbortSignal; generation?: number }
): Promise<TeamsDispatchReceipt> {
  throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'teams dispatch entry');

  if (!webhookUrl || !webhookUrl.trim()) {
    return {
      dispatched: false,
      delivered: false,
      status: 'NOT_CONFIGURED',
      responseDetail: 'No MS Teams Webhook URL configured in system settings.',
    };
  }

  try {
    const cardPayload = buildTeamsMessageCard(item);
    const bodyStr = JSON.stringify(cardPayload);

    const response = await requestFn(webhookUrl.trim(), {
      method: 'POST',
      purpose: 'TEAMS_WEBHOOK',
      headers: { 'Content-Type': 'application/json' },
      body: bodyStr,
      timeoutMs: 8000,
      signal: dispatchControl?.signal,
    });
    throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'teams dispatch post-request');

    const success = response.ok || response.status === 200 || response.status === 202;

    return {
      dispatched: success,
      delivered: success,
      status: success ? 'PROVIDER_ACCEPTED' : 'REQUEST_FAILED',
      timestamp: new Date().toISOString(),
      httpStatus: response.status,
      responseDetail: success
        ? `Delivered HTTP ${response.status} to MS Teams Channel.`
        : `Teams Webhook Error HTTP ${response.status}: ${sanitizeSecretText(response.bodyText.slice(0, 150))}`,
      payloadSize: bodyStr.length,
    };
  } catch (err: unknown) {
    if (
      err instanceof ScanCancelledError ||
      err instanceof PollTimeoutError ||
      isScanCancelled(dispatchControl?.signal, dispatchControl?.generation)
    ) {
      throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'teams dispatch catch');
      throw err;
    }
    const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err));
    return {
      dispatched: false,
      delivered: false,
      status: 'REQUEST_FAILED',
      timestamp: new Date().toISOString(),
      responseDetail: `Teams dispatch blocked or failed: ${msg}`,
    };
  }
}

let geminiQuotaExhaustedUntil = 0;

interface NewsEvaluationResult {
  priorityScore: number;
  severity: IngestedNewsItem['severity'];
  estimatedDelayedFlights: number;
  estimatedCancelledFlights: number;
  avgDelayMinutes: number;
  impactedAirports: string[];
  impactedFIRs: string[];
  primaryCorridors: string[];
  recommendedAction: string;
  notamCode: string;
}

const MAJOR_AIRPORT_CODES = new Set([
  'HND', 'NRT', 'KIX', 'ITM', 'NGO', 'FUK', 'CTS', 'SDJ', 'KIJ', 'OKA',
  'ORD', 'ATL', 'DFW', 'DEN', 'LAX', 'SFO', 'SEA', 'JFK', 'EWR', 'LGA',
  'BOS', 'MIA', 'MCO', 'IAD', 'IAH', 'MSP', 'DTW', 'PHX', 'LAS', 'CLT',
  'PHL', 'BWI', 'DCA', 'SAN', 'SLC', 'PDX', 'HNL', 'ANC', 'SNA', 'TPA',
  'LHR', 'LGW', 'STN', 'EDI', 'GLA', 'CDG', 'ORY', 'NCE', 'AMS', 'BRU', 'CRL', 'LGG',
  'FRA', 'MUC', 'BER', 'DUS', 'HAM', 'IST', 'MAD', 'BCN', 'LIS',
  'FCO', 'MXP', 'LIN', 'ZRH', 'GVA', 'VIE', 'DUB', 'MAN', 'KEF', 'CPH', 'OSL', 'ARN', 'HEL', 'WAW', 'PRG', 'ATH',
  'DXB', 'DOH', 'AUH', 'RUH', 'JED', 'TLV', 'AMM', 'CAI',
  'SIN', 'HKG', 'TPE', 'KHH', 'ICN', 'GMP', 'PVG', 'PEK', 'PKX', 'CAN',
  'BKK', 'KUL', 'MNL', 'CGK', 'DPS', 'SGN', 'HAN', 'DEL', 'BOM', 'BLR',
  'SYD', 'MEL', 'BNE', 'PER', 'AKL', 'POM', 'HIR', 'NAN',
  'YYZ', 'YVR', 'YUL', 'YYC', 'MEX', 'GRU', 'GIG', 'BOG', 'SCL', 'LIM', 'EZE', 'JNB', 'CPT'
]);

function extractIataCodesFromText(text: string): string[] {
  const matches = text.match(/\b[A-Z]{3}\b/g) || [];
  const found: string[] = [];
  for (const code of matches) {
    if (MAJOR_AIRPORT_CODES.has(code) && !found.includes(code)) {
      found.push(code);
    }
  }
  const lower = text.toLowerCase();
  const airportNameHints: Array<[string, string]> = [
    ['montreal', 'YUL'],
    ['trudeau', 'YUL'],
    ['toronto', 'YYZ'],
    ['pearson', 'YYZ'],
    ["o'hare", 'ORD'],
    ['ohare', 'ORD'],
    ['chicago', 'ORD'],
    ['atlanta', 'ATL'],
    ['newark', 'EWR'],
    ['laguardia', 'LGA'],
    ['kennedy', 'JFK'],
    ['heathrow', 'LHR'],
    ['gatwick', 'LGW'],
    ['frankfurt', 'FRA'],
    ['schiphol', 'AMS'],
    ['haneda', 'HND'],
    ['narita', 'NRT'],
    ['kansai', 'KIX'],
    ['hong kong', 'HKG'],
    ['changi', 'SIN'],
    ['dubai', 'DXB'],
    ['doha', 'DOH'],
    ['midwest', 'MSP'],
    ['minnesota', 'MSP'],
    ['minneapolis', 'MSP'],
    ['detroit', 'DTW'],
    ['dallas', 'DFW'],
    ['houston', 'IAH'],
    ['denver', 'DEN'],
    ['san francisco', 'SFO'],
    ['los angeles', 'LAX'],
    ['seattle', 'SEA'],
    ['miami', 'MIA'],
    ['orlando', 'MCO'],
    ['boston', 'BOS'],
    ['phoenix', 'PHX'],
    ['charlotte', 'CLT'],
    ['philadelphia', 'PHL'],
    ['las vegas', 'LAS'],
    ['brussels', 'BRU'],
    ['zaventem', 'BRU'],
    ['belgium', 'BRU'],
    ['belgian', 'BRU'],
    ['skeyes', 'BRU'],
    ['charleroi', 'CRL'],
    ['paris', 'CDG'],
    ['orly', 'ORY'],
    ['munich', 'MUC'],
    ['berlin', 'BER'],
    ['amsterdam', 'AMS'],
    ['rome', 'FCO'],
    ['fiumicino', 'FCO'],
    ['milan', 'MXP'],
    ['madrid', 'MAD'],
    ['barcelona', 'BCN'],
    ['lisbon', 'LIS'],
    ['athens', 'ATH'],
    ['dublin', 'DUB'],
    ['zurich', 'ZRH'],
    ['vienna', 'VIE'],
    ['london', 'LHR'],
    ['stansted', 'STN'],
    ['edinburgh', 'EDI'],
    ['glasgow', 'GLA'],
  ];
  for (const [kw, code] of airportNameHints) {
    if (lower.includes(kw) && !found.includes(code)) {
      found.push(code);
    }
  }
  if (lower.includes('midwest')) {
    for (const hub of ['MSP', 'ORD', 'MDW', 'DTW']) {
      if (!found.includes(hub)) found.push(hub);
    }
  }
  if (lower.includes('belgium') || lower.includes('belgian') || lower.includes('skeyes')) {
    for (const hub of ['BRU', 'CRL']) {
      if (!found.includes(hub)) found.push(hub);
    }
  }
  if (
    lower.includes('japan') ||
    lower.includes('honshu') ||
    lower.includes('tokyo') ||
    lower.includes('kyushu') ||
    lower.includes('hokkaido')
  ) {
    for (const hub of ['HND', 'NRT', 'SDJ']) {
      if (!found.includes(hub)) found.push(hub);
    }
  }
  return found.slice(0, 6);
}

function isNonDisruptionArticle(text: string): boolean {
  const lower = text.toLowerCase();

  // Explicitly detect active severe aviation disruptions first — if none present and PR/climate noise is present, reject
  const hasHardOperationalClosure =
    lower.includes('ground stop') ||
    lower.includes('ground delay program') ||
    lower.includes('national stop') ||
    lower.includes('flights halted') ||
    lower.includes('flights grounded') ||
    lower.includes('air traffic control') ||
    lower.includes('telecommunications outage') ||
    lower.includes('runway closed') ||
    lower.includes('airport closure') ||
    lower.includes('airport closed') ||
    lower.includes('airspace closed') ||
    lower.includes('airspace closure') ||
    lower.includes('flights suspended') ||
    lower.includes('operations suspended') ||
    lower.includes('volcanic ash advisory') ||
    lower.includes('ash plume') ||
    lower.includes('hurricane warning') ||
    lower.includes('typhoon warning') ||
    lower.includes('tornado warning') ||
    lower.includes('system outage') ||
    lower.includes('it outage') ||
    lower.includes('it woes') ||
    lower.includes('manual check-in') ||
    lower.includes('process passengers manually') ||
    lower.includes('national strike') ||
    lower.includes('airport strike') ||
    lower.includes('airline strike') ||
    lower.includes('atc strike') ||
    lower.includes('air traffic control strike') ||
    lower.includes('pilot strike') ||
    lower.includes('halt commercial flights') ||
    lower.includes('halt flights') ||
    lower.includes('halt operations') ||
    lower.includes('flight shutdown') ||
    lower.includes('air traffic shutdown') ||
    lower.includes('all flights canceled') ||
    lower.includes('all flights cancelled') ||
    lower.includes('most flights canceled') ||
    lower.includes('most flights cancelled');

  if (hasHardOperationalClosure) return false;

  const nonDisruptionMarkers = [
    'named no. 1',
    'no. 1 for business travelers',
    'sweet sixteen',
    'consecutive year',
    'award',
    'ranked best',
    'tops list',
    'best airline',
    'honored',
    'celebrates',
    'anniversary',
    'warmest ',
    'coolest ',
    'hottest ',
    'coldest ',
    'climate summary',
    'weather of ',
    'monthly weather',
    'seasonal outlook',
    'cool met stuff',
    'observatory open day',
    'veterans day',
    'new route',
    'launches route',
    'inaugural flight',
    'skymiles',
    'frequent flyer',
    'loyalty program',
    'delta lounge',
    'sky club',
    'quarterly earnings',
    'financial results',
    'sponsorship',
    'sustainability report',
    'podcast',
    'press release',
    'drought',
    'agricultural',
    'freeze watch',
    'freeze warning',
    'frost advisory',
    'coastal waters',
    'small craft advisory',
    'beach hazards',
    '定時',
    '降灰予報（定時）',
    'there is no warning in force',
    'there are no tropical cyclones',
  ];

  return nonDisruptionMarkers.some((marker) => lower.includes(marker));
}

function isRecoveryOrNormalBulletin(text: string): boolean {
  const lower = text.toLowerCase();
  const recoveryPhrases = [
    'resumes service',
    'flights resume',
    'flights have resumed',
    'service restored',
    'operations restored',
    'operations to resume',
    'resuming service',
    'resumed normal',
    'normal operations',
    'ground stop lifted',
    'ground delay lifted',
    'all clear',
    'no warning in force',
    'there are no tropical cyclones',
    'reopened',
    'warning cancelled',
    'cancelled warning',
    'waiver expired',
    'strike is over',
    'strike ended',
    'strike averted',
    'strike called off',
    'strike postponed',
    'maintain normal schedule',
  ];
  return recoveryPhrases.some((p) => lower.includes(p));
}

function mapSeismicRegionToHubs(
  place: string,
  lat?: number,
  lon?: number
): { airports: string[]; firs: string[]; corridors: string[] } {
  const lower = place.toLowerCase();
  const isJapan =
    lower.includes('japan') ||
    lower.includes('honshu') ||
    lower.includes('hokkaido') ||
    lower.includes('kyushu') ||
    lower.includes('shikoku') ||
    lower.includes('ryukyu') ||
    lower.includes('bonin') ||
    lower.includes('izu') ||
    lower.includes('tokyo') ||
    lower.includes('sendai') ||
    lower.includes('noto') ||
    lower.includes('miyako') ||
    lower.includes('fukushima') ||
    (lat !== undefined && lon !== undefined && lat >= 24 && lat <= 46 && lon >= 122 && lon <= 150);

  if (isJapan) {
    return {
      airports: ['HND', 'NRT', 'SDJ', 'KIX'],
      firs: ['RJTD Tokyo FIR', 'RJJJ Fukuoka FIR'],
      corridors: ['Transpacific (PACOTS)', 'East Asia Trunk'],
    };
  }
  if (lower.includes('papua new guinea') || lower.includes('new britain') || lower.includes('bougainville')) {
    return {
      airports: ['POM', 'BNE', 'CNS'],
      firs: ['AYPY Port Moresby FIR', 'YBBB Brisbane FIR'],
      corridors: ['Australia - Southwest Pacific'],
    };
  }
  if (lower.includes('solomon') || lower.includes('vanuatu') || lower.includes('fiji') || lower.includes('tonga') || lower.includes('kermadec')) {
    return {
      airports: ['HIR', 'NAN', 'AKL', 'BNE'],
      firs: ['AGGG Honiara FIR', 'NFFF Nadi FIR'],
      corridors: ['South Pacific Oceanic'],
    };
  }
  if (lower.includes('indonesia') || lower.includes('java') || lower.includes('sumatra') || lower.includes('sulawesi') || lower.includes('molucca') || lower.includes('banda sea')) {
    return {
      airports: ['CGK', 'DPS', 'SIN'],
      firs: ['WIIF Jakarta FIR', 'WAAF Ujung Pandang FIR'],
      corridors: ['Southeast Asia - Australia'],
    };
  }
  if (lower.includes('philippines') || lower.includes('mindanao') || lower.includes('luzon')) {
    return {
      airports: ['MNL', 'CEB', 'HKG'],
      firs: ['RPHI Manila FIR'],
      corridors: ['Western Pacific / South China Sea'],
    };
  }
  if (lower.includes('taiwan') || lower.includes('hualien') || lower.includes('taitung')) {
    return {
      airports: ['TPE', 'KHH', 'HKG'],
      firs: ['RCAA Taipei FIR'],
      corridors: ['East Asia Trunk'],
    };
  }
  if (lower.includes('alaska') || lower.includes('aleutian')) {
    return {
      airports: ['ANC', 'FAI', 'SEA'],
      firs: ['PAZA Anchorage FIR'],
      corridors: ['North Pacific Polar Routes'],
    };
  }
  if (lower.includes('california') || lower.includes('nevada') || lower.includes('oregon') || lower.includes('washington')) {
    return {
      airports: ['LAX', 'SFO', 'SAN', 'SEA'],
      firs: ['KZLA Los Angeles ARTCC', 'KZOA Oakland ARTCC'],
      corridors: ['US West Coast Trunk'],
    };
  }
  if (lower.includes('chile') || lower.includes('peru') || lower.includes('ecuador') || lower.includes('colombia')) {
    return {
      airports: ['SCL', 'LIM', 'BOG'],
      firs: ['SCEZ Santiago FIR', 'SPIM Lima FIR'],
      corridors: ['Andean South America Trunk'],
    };
  }
  if (lower.includes('turkey') || lower.includes('türkiye') || lower.includes('greece') || lower.includes('aegean') || lower.includes('italy')) {
    return {
      airports: ['IST', 'ATH', 'FCO'],
      firs: ['LTBB Istanbul FIR', 'LGGG Athens FIR'],
      corridors: ['Eastern Mediterranean - Europe'],
    };
  }
  if (lower.includes('new zealand')) {
    return {
      airports: ['AKL', 'SYD'],
      firs: ['NZZC New Zealand FIR'],
      corridors: ['Tasman Corridor'],
    };
  }
  if (lower.includes('iceland') || lower.includes('reykjanes')) {
    return {
      airports: ['KEF', 'LHR'],
      firs: ['BIRD Reykjavik FIR'],
      corridors: ['North Atlantic Tracks (NAT)'],
    };
  }
  if (lower.includes('mariana') || lower.includes('guam') || lower.includes('saipan')) {
    return {
      airports: ['HNL', 'NRT', 'MNL'],
      firs: ['KZAK Oakland Oceanic FIR'],
      corridors: ['Central Pacific Oceanic'],
    };
  }

  return {
    airports: [],
    firs: ['Regional Oceanic / En-Route FIR'],
    corridors: ['Regional Transit Tracks'],
  };
}

function evaluateWithHeuristics(
  headline: string,
  rawSummary: string,
  sourceCategory: IngestedNewsItem['sourceCategory']
): NewsEvaluationResult {
  const combined = `${headline} — ${rawSummary}`;
  const fullText = combined.toLowerCase();

  // 1. Reject non-disruption articles (awards, climate summaries, scheduled admin notices, cold/drought notices)
  if (isNonDisruptionArticle(combined)) {
    return {
      priorityScore: 12,
      severity: 'LOW',
      estimatedDelayedFlights: 0,
      estimatedCancelledFlights: 0,
      avgDelayMinutes: 0,
      impactedAirports: [],
      impactedFIRs: ['None — Non-Disruption Bulletin'],
      primaryCorridors: ['None'],
      recommendedAction: 'Non-operational press release, climate recap, or scheduled administrative item. Filtered automatically.',
      notamCode: 'FILTERED-NON-OPS',
    };
  }

  // 2. Quarantined low-level ramp/local maintenance noise
  const isNoise =
    fullText.includes('baggage') ||
    fullText.includes('conveyor') ||
    fullText.includes('luggage') ||
    fullText.includes('catering') ||
    fullText.includes('flat tire') ||
    fullText.includes('pushback tug') ||
    fullText.includes('hydraulic oil leak') ||
    fullText.includes('routine maintenance') ||
    fullText.includes('single turnaround') ||
    fullText.includes('isolated gate') ||
    fullText.includes('light rain') ||
    fullText.includes('drizzle') ||
    fullText.includes('minor delay') ||
    fullText.includes('cleaning crew') ||
    fullText.includes('restroom service');

  if (
    isNoise &&
    !fullText.includes('volcano') &&
    !fullText.includes('eruption') &&
    !fullText.includes('ground stop') &&
    !fullText.includes('outage') &&
    !fullText.includes('hurricane') &&
    !fullText.includes('typhoon')
  ) {
    return {
      priorityScore: 16,
      severity: 'LOW',
      estimatedDelayedFlights: 0,
      estimatedCancelledFlights: 0,
      avgDelayMinutes: 0,
      impactedAirports: extractIataCodesFromText(combined).slice(0, 1),
      impactedFIRs: ['Local Station Ramp'],
      primaryCorridors: ['Local Ramp Feeder'],
      recommendedAction: 'Routine local ramp maintenance. No broad air traffic restriction warranted.',
      notamCode: `LOCAL-RAMP-${Math.floor(100 + Math.random() * 900)}`,
    };
  }

  const extractedHubs = extractIataCodesFromText(combined);
  const reportedCounts = extractReportedFlightCounts(combined);
  const reportedDelayed = reportedCounts.delayed ?? 0;
  const reportedCancelled = reportedCounts.cancelled ?? 0;

  // 3. Earthquakes / Tsunamis (strictly mapped to actual region)
  if (
    sourceCategory === 'EARTHQUAKE_SEISMIC' ||
    fullText.includes('earthquake') ||
    fullText.includes('tsunami') ||
    fullText.includes('seismic')
  ) {
    const magMatch = combined.match(/M(\d+(?:\.\d+)?)/i);
    const mag = magMatch ? parseFloat(magMatch[1]) : 5.5;
    const region = mapSeismicRegionToHubs(combined);
    const airports = extractedHubs.length > 0 ? extractedHubs : region.airports;

    // Below 5.0 outside major hubs or unmapped open ocean: keep LOW/MEDIUM
    if (mag < 5.0 && airports.length === 0) {
      return {
        priorityScore: 22,
        severity: 'LOW',
        estimatedDelayedFlights: reportedDelayed,
        estimatedCancelledFlights: reportedCancelled,
        avgDelayMinutes: 0,
        impactedAirports: [],
        impactedFIRs: region.firs,
        primaryCorridors: region.corridors,
        recommendedAction: 'Remote low-magnitude tremor with no major hub proximity.',
        notamCode: 'SEISMIC-MINOR',
      };
    }

    const isMajor = mag >= 6.5 || fullText.includes('tsunami');
    const isStrong = mag >= 5.7;
    return {
      priorityScore: isMajor ? 92 : isStrong ? 76 : 56,
      severity: isMajor ? 'CRITICAL' : isStrong ? 'HIGH' : 'MEDIUM',
      estimatedDelayedFlights: reportedDelayed,
      estimatedCancelledFlights: reportedCancelled,
      avgDelayMinutes: 0,
      impactedAirports: airports,
      impactedFIRs: region.firs,
      primaryCorridors: region.corridors,
      recommendedAction: isMajor
        ? 'Execute urgent seismic airport safety protocol. Inspect runways/ILS and hold arrivals pending structural clearance.'
        : 'Monitor local civil aviation runway inspection advisories and verify alternate fuel reserves.',
      notamCode: `SEISMIC-M${mag.toFixed(1)}-${Math.floor(1000 + Math.random() * 9000)}`,
    };
  }

  // 4. Volcanic Ash / VAAC
  if (
    sourceCategory === 'VOLCANO_VAAC' ||
    fullText.includes('volcan') ||
    fullText.includes('ash plume') ||
    fullText.includes('eruption')
  ) {
    const airports = extractedHubs.length > 0 ? extractedHubs : ['KEF', 'ANC', 'TYO'].filter((c) => MAJOR_AIRPORT_CODES.has(c));
    return {
      priorityScore: 90,
      severity: 'CRITICAL',
      estimatedDelayedFlights: reportedDelayed,
      estimatedCancelledFlights: reportedCancelled,
      avgDelayMinutes: 0,
      impactedAirports: airports.length > 0 ? airports : ['KEF', 'LHR', 'AMS'],
      impactedFIRs: ['VAAC Advisory Airspace', 'Oceanic Tracks'],
      primaryCorridors: ['Affected Volcanic Ash Avoidance Corridors'],
      recommendedAction: 'Execute volcanic ash avoidance protocol. Re-file tracks around FL300+ ash cloud boundaries.',
      notamCode: `VAAC-ASH-${Math.floor(1000 + Math.random() * 9000)}`,
    };
  }

  // 5. Nationwide Ground Stop / Conflict Zone / Airspace Closure / IT & ATC Communications Outage
  const isNationwideGroundStop =
    fullText.includes('nationwide ground stop') ||
    fullText.includes('national ground stop') ||
    fullText.includes('national stop') ||
    fullText.includes('all departing flights') ||
    fullText.includes('all u.s. airports') ||
    fullText.includes('all us airports') ||
    fullText.includes('flights halted') ||
    fullText.includes('flights grounded') ||
    fullText.includes('across us') ||
    fullText.includes('across u.s.') ||
    fullText.includes('across the u.s.');

  const isAtcCommsOrItOutage =
    fullText.includes('air traffic control') ||
    fullText.includes('air traffic communications') ||
    fullText.includes('communications problems') ||
    fullText.includes('communication issue') ||
    fullText.includes('communication system outage') ||
    fullText.includes('telecommunications outage') ||
    fullText.includes('air route traffic control') ||
    fullText.includes('sita') ||
    fullText.includes('dcs outage') ||
    fullText.includes('global it outage') ||
    fullText.includes('radar blackout') ||
    fullText.includes('atc outage');

  const isAllFlightsSuspended =
    (fullText.includes('all flights') && (fullText.includes('suspended') || fullText.includes('halted') || fullText.includes('grounded') || fullText.includes('canceled') || fullText.includes('cancelled')));

  if (
    isNationwideGroundStop ||
    isAtcCommsOrItOutage ||
    isAllFlightsSuspended ||
    fullText.includes('airspace closure') ||
    fullText.includes('airspace closed') ||
    fullText.includes('missile') ||
    fullText.includes('conflict zone') ||
    fullText.includes('no-fly zone')
  ) {
    const isUsNational = isNationwideGroundStop || fullText.includes('faa') || (fullText.includes('u.s.') && !isAllFlightsSuspended);
    const airports =
      isNationwideGroundStop && isUsNational
        ? ['ATL', 'ORD', 'JFK', 'EWR', 'LAX', 'DFW', 'DEN', 'SFO', 'MIA', 'BOS']
        : extractedHubs.length > 0
        ? extractedHubs
        : isAtcCommsOrItOutage
        ? ['ORD', 'ATL', 'LHR', 'FRA', 'DXB']
        : ['DXB', 'DOH', 'IST', 'TLV'];
    return {
      priorityScore: isNationwideGroundStop ? 98 : 90,
      severity: 'CRITICAL',
      estimatedDelayedFlights: reportedDelayed,
      estimatedCancelledFlights: reportedCancelled,
      avgDelayMinutes: 0,
      impactedAirports: airports,
      impactedFIRs: isNationwideGroundStop
        ? ['FAA National Airspace System (All CONUS ARTCCs)']
        : isAtcCommsOrItOutage
        ? ['Multi-FIR ATC / Communications Systems']
        : ['Regional Conflict FIR Buffer'],
      primaryCorridors: isNationwideGroundStop
        ? ['US Domestic Trunk Network', 'North Atlantic Tracks (NAT)', 'Transpacific (PACOTS)']
        : isAtcCommsOrItOutage
        ? ['Global Trunk Networks']
        : ['Europe - Middle East - Asia Corridor'],
      recommendedAction: isNationwideGroundStop
        ? 'CRITICAL NATIONAL STOP: Hold all affected departures, monitor FAA ATCSCC EDCT recovery bulletins, and protect international diversions.'
        : isAtcCommsOrItOutage
        ? 'Switch to manual dispatch loadsheets and backup VHF/HF ATC relays.'
        : 'Enforce mandatory FIR avoidance routing and carry extra diversion fuel.',
      notamCode: isNationwideGroundStop
        ? 'FAA-NATL-STOP-CRIT'
        : `NOTAM-CRIT-${Math.floor(1000 + Math.random() * 9000)}`,
    };
  }

  // 6. FAA Ground Stop / Ground Delay / Airport Closure
  if (
    fullText.includes('ground stop') ||
    fullText.includes('ground delay') ||
    fullText.includes('faa command center') ||
    fullText.includes('atcscc')
  ) {
    const avgMatch = combined.match(/avg[:\s]+(\d+)\s*min/i);
    const avgMin = avgMatch ? parseInt(avgMatch[1], 10) : 0;
    const airports = extractedHubs.length > 0 ? extractedHubs : ['ORD'];
    const isStop = fullText.includes('ground stop');
    const isHigh = isStop || avgMin >= 45;
    return {
      priorityScore: isStop ? 78 : avgMin >= 45 ? 68 : 54,
      severity: isHigh ? 'HIGH' : 'MEDIUM',
      estimatedDelayedFlights: reportedDelayed,
      estimatedCancelledFlights: reportedCancelled,
      avgDelayMinutes: avgMin,
      impactedAirports: airports,
      impactedFIRs: ['FAA ATCSCC National Airspace'],
      primaryCorridors: ['North America Trunk Network'],
      recommendedAction: isStop
        ? 'Execute departure holding for affected FAA hub and monitor EDCT release times.'
        : 'Monitor FAA EDCT slot allocations and adjust turnaround buffers.',
      notamCode: `FAA-${airports[0] || 'NAS'}-${isStop ? 'GS' : 'GDP'}`,
    };
  }

  // 7. Severe Weather / Tropical Cyclones / Typhoons
  if (
    fullText.includes('typhoon') ||
    fullText.includes('hurricane') ||
    fullText.includes('cyclone') ||
    fullText.includes('blizzard') ||
    fullText.includes('tornado warning') ||
    fullText.includes('severe thunderstorm warning') ||
    fullText.includes('ice storm')
  ) {
    const isExtreme =
      fullText.includes('category 4') ||
      fullText.includes('category 5') ||
      fullText.includes('super typhoon') ||
      fullText.includes('signal no. 8') ||
      fullText.includes('signal no. 9') ||
      fullText.includes('signal no. 10') ||
      fullText.includes('black rainstorm');
    const airports = extractedHubs.length > 0 ? extractedHubs : ['MIA', 'MCO'];
    return {
      priorityScore: isExtreme ? 86 : 70,
      severity: isExtreme ? 'CRITICAL' : 'HIGH',
      estimatedDelayedFlights: reportedDelayed,
      estimatedCancelledFlights: reportedCancelled,
      avgDelayMinutes: 0,
      impactedAirports: airports,
      impactedFIRs: ['Affected Regional Weather FIR'],
      primaryCorridors: ['Affected Regional Trunk Routes'],
      recommendedAction: 'Activate severe weather contingency. Carry extra holding fuel and verify alternate airports.',
      notamCode: `MET-WARN-${Math.floor(1000 + Math.random() * 9000)}`,
    };
  }

  // 8. Verified Airline Weather / Operational Waiver or Fleet Grounding
  if (
    fullText.includes('weather waiver') ||
    fullText.includes('travel waiver') ||
    fullText.includes('airworthiness directive') ||
    fullText.includes('fleet ground') ||
    fullText.includes('operations suspended') ||
    fullText.includes('flights suspended')
  ) {
    const airports = extractedHubs.length > 0 ? extractedHubs : ['ATL', 'MSP'];
    const isFleet = fullText.includes('airworthiness directive') || fullText.includes('fleet ground');
    return {
      priorityScore: isFleet ? 78 : 66,
      severity: 'HIGH',
      estimatedDelayedFlights: reportedDelayed,
      estimatedCancelledFlights: reportedCancelled,
      avgDelayMinutes: 0,
      impactedAirports: airports,
      impactedFIRs: ['Airline Operations Control'],
      primaryCorridors: ['Impacted Carrier Network'],
      recommendedAction: isFleet
        ? 'Pull affected aircraft tails for mandatory airworthiness inspection and swap reserve capacity.'
        : 'Activate flexible rebooking waiver protocols and protect connecting bank integrity.',
      notamCode: `OPS-WAIVER-${Math.floor(1000 + Math.random() * 9000)}`,
    };
  }

  // 9. General flow / mild operational bulletin
  return {
    priorityScore: 32,
    severity: 'LOW',
    estimatedDelayedFlights: reportedDelayed,
    estimatedCancelledFlights: reportedCancelled,
    avgDelayMinutes: 0,
    impactedAirports: extractedHubs,
    impactedFIRs: ['Regional Advisory'],
    primaryCorridors: ['Regional Corridor'],
    recommendedAction: 'Monitor situational bulletin. Impact remains below hub-disruption threshold.',
    notamCode: `ADV-${Math.floor(1000 + Math.random() * 9000)}`,
  };
}

export type GeminiGenerateContentFn = (params: {
  model: string;
  contents: string;
  config?: { responseMimeType?: string };
}) => Promise<{ text?: string }>;

/**
 * Commit point for trackedIncidents deduplication state.
 * Must ONLY be invoked synchronously alongside committing `item` to `newsItems`
 * after all awaited operations and `throwIfScanCancelled` checks have succeeded.
 */
function commitTrackedIncident(item: IngestedNewsItem): void {
  const fingerprint = item.incidentFingerprint;
  if (!fingerprint) return;
  const existingIncident = trackedIncidents.get(fingerprint);
  const isSeverityChanged = !existingIncident || existingIncident.lastSeverity !== item.severity;

  if (!item.isFilteredOut && isSeverityChanged) {
    trackedIncidents.set(fingerprint, {
      fingerprint,
      lastSeverity: item.severity,
      lastNotifiedAt: new Date().toISOString(),
      count: (existingIncident?.count || 0) + 1,
    });
  } else if (existingIncident) {
    existingIncident.count++;
  }
}

async function evaluateIncomingNews(
  headline: string,
  rawSummary: string,
  source: string,
  sourceCategory: IngestedNewsItem['sourceCategory'],
  options?: {
    sourceFeedKey?: string;
    overrideEval?: Partial<NewsEvaluationResult>;
    skipGemini?: boolean;
    publishedAt?: string;
    verificationStatus?: IngestedNewsItem['verificationStatus'];
    verifiedBy?: string[];
    telemetrySource?: IngestedNewsItem['telemetrySource'];
    isManualEntry?: boolean;
    signal?: AbortSignal;
    generation?: number;
    outboundRequestFn?: typeof safeOutboundHttpsRequest;
    geminiGenerateContentFn?: GeminiGenerateContentFn;
  }
): Promise<IngestedNewsItem> {
  throwIfScanCancelled(options?.signal, options?.generation, 'evaluateIncomingNews entry');

  // 1. Deterministic heuristic evaluation + optional explicit feed overrides
  const heuristicEval = evaluateWithHeuristics(headline, rawSummary, sourceCategory);
  const evaluation: NewsEvaluationResult = {
    ...heuristicEval,
    ...(options?.overrideEval || {}),
  };

  const nonDisruption = isNonDisruptionArticle(`${headline} — ${rawSummary}`);

  const generateContentFn: GeminiGenerateContentFn | null =
    options?.geminiGenerateContentFn ??
    (ai
      ? (params) => ai!.models.generateContent(params)
      : null);

  // 2. Optional Gemini enrichment only for real unstructured disruption articles (never on PR noise or structured FAA/USGS/NHC feeds)
  if (!nonDisruption && !options?.skipGemini && generateContentFn && Date.now() > geminiQuotaExhaustedUntil) {
    throwIfScanCancelled(options?.signal, options?.generation, 'pre-gemini');
    try {
      const prompt = `You are an automated aviation intelligence filter system.
Analyze this incoming global news/disaster update to determine if it causes genuine airport or airspace delays.
CRITICAL RULES:
- PR awards, "named No. 1", airline rankings, monthly climate recaps ("warmest October"), routine curfews, and marketing news MUST be rated severity: "LOW", priorityScore <= 15, estimatedDelayedFlights: 0.
- Assign severity: 'CRITICAL', 'HIGH', 'MEDIUM', or 'LOW'.
- Only list ACTUAL IATA airport codes directly impacted by the event's geography. NEVER invent unrelated global hubs.

News Headline: "${headline}"
Full Details: "${rawSummary}"
Source: "${source}"

Respond ONLY with valid JSON:
{
  "severity": "CRITICAL" | "HIGH" | "MEDIUM" | "LOW",
  "priorityScore": number between 1 and 100,
  "estimatedDelayedFlights": number,
  "estimatedCancelledFlights": number,
  "avgDelayMinutes": number,
  "impactedAirports": ["IATA codes"],
  "impactedFIRs": ["FIR names"],
  "primaryCorridors": ["Corridor names"],
  "recommendedAction": "Directive for airline operations",
  "notamCode": "NOTAM code"
}`;

      const geminiTimeoutMs = 12_000;
      let geminiTimer: NodeJS.Timeout | null = null;
      const aiRes = await new Promise<{ text?: string }>((resolve, reject) => {
        let settled = false;
        let onAbort: (() => void) | null = null;
        const cleanup = () => {
          if (geminiTimer) {
            clearTimeout(geminiTimer);
            geminiTimer = null;
          }
          if (onAbort && options?.signal) {
            options.signal.removeEventListener('abort', onAbort);
          }
        };
        const settleResolve = (val: { text?: string }) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(val);
        };
        const settleReject = (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };
        onAbort = () =>
          settleReject(
            options?.signal?.reason instanceof Error
              ? options.signal.reason
              : new ScanCancelledError('Gemini evaluation aborted by scan watchdog or reset.')
          );

        if (isScanCancelled(options?.signal, options?.generation)) {
          onAbort();
          return;
        }
        options?.signal?.addEventListener('abort', onAbort, { once: true });

        geminiTimer = setTimeout(() => {
          settleReject(new Error(`Gemini evaluation timed out after ${geminiTimeoutMs}ms.`));
        }, geminiTimeoutMs);

        generateContentFn({
          model: 'gemini-2.5-flash',
          contents: prompt,
          config: { responseMimeType: 'application/json' },
        }).then(settleResolve, settleReject);
      });

      throwIfScanCancelled(options?.signal, options?.generation, 'post-gemini');

      const parsed = JSON.parse(aiRes.text || '{}');
      if (parsed.priorityScore !== undefined) evaluation.priorityScore = parsed.priorityScore;
      if (parsed.severity) evaluation.severity = parsed.severity;
      if (parsed.estimatedDelayedFlights !== undefined) evaluation.estimatedDelayedFlights = parsed.estimatedDelayedFlights;
      if (parsed.estimatedCancelledFlights !== undefined) evaluation.estimatedCancelledFlights = parsed.estimatedCancelledFlights;
      if (parsed.avgDelayMinutes !== undefined) evaluation.avgDelayMinutes = parsed.avgDelayMinutes;
      if (Array.isArray(parsed.impactedAirports) && parsed.impactedAirports.length > 0) evaluation.impactedAirports = parsed.impactedAirports;
      if (Array.isArray(parsed.impactedFIRs) && parsed.impactedFIRs.length > 0) evaluation.impactedFIRs = parsed.impactedFIRs;
      if (Array.isArray(parsed.primaryCorridors) && parsed.primaryCorridors.length > 0) evaluation.primaryCorridors = parsed.primaryCorridors;
      if (parsed.recommendedAction) evaluation.recommendedAction = parsed.recommendedAction;
      if (parsed.notamCode) evaluation.notamCode = parsed.notamCode;
    } catch (e: unknown) {
      if (
        e instanceof ScanCancelledError ||
        e instanceof PollTimeoutError ||
        isScanCancelled(options?.signal, options?.generation)
      ) {
        throwIfScanCancelled(options?.signal, options?.generation, 'gemini catch');
        throw e;
      }
      const errStr = String(e);
      if (errStr.includes('429') || errStr.includes('RESOURCE_EXHAUSTED') || errStr.includes('quota') || errStr.includes('Quota exceeded')) {
        geminiQuotaExhaustedUntil = Date.now() + 30 * 60 * 1000;
        logErrorOnce('GEMINI_429', 'Gemini quota reached limit (429), operating on deterministic heuristic filter engine.');
      }
    }
  }

  throwIfScanCancelled(options?.signal, options?.generation, 'pre-filter evaluation');

  // Hard guard: Non-disruption articles never escalate regardless of AI response
  if (nonDisruption) {
    evaluation.severity = 'LOW';
    evaluation.priorityScore = 12;
    evaluation.estimatedDelayedFlights = 0;
    evaluation.estimatedCancelledFlights = 0;
  }

  const filterDecision = evaluateNewsNoiseFilter(
    {
      sourceCategory,
      priorityScore: evaluation.priorityScore,
      severity: evaluation.severity,
      estimatedDelayedFlights: evaluation.estimatedDelayedFlights,
      estimatedCancelledFlights: evaluation.estimatedCancelledFlights,
      avgDelayMinutes: evaluation.avgDelayMinutes,
      impactedAirports: evaluation.impactedAirports,
      impactedFIRs: evaluation.impactedFIRs,
      verificationStatus: options?.verificationStatus,
      verifiedBy: options?.verifiedBy,
    },
    daemonConfig
  );

  // If explicit override specified a severity (e.g. FAA Delay = MEDIUM/HIGH), honor override while still enforcing configured minSeverity threshold
  const minSevRank: Record<AlertSeverity, number> = { LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
  const configuredMinRank = minSevRank[daemonConfig.minSeverity || 'HIGH'];
  const effectiveSeverity =
    options?.overrideEval?.severity && filterDecision.allowBroadcast
      ? options.overrideEval.severity
      : filterDecision.severity;

  const isSingleSourceUnverifiedRumor =
    sourceCategory === 'NEWS_WIRE' &&
    !options?.isManualEntry &&
    (!options?.verificationStatus || options.verificationStatus === 'MANUAL_UNVERIFIED') &&
    (!options?.verifiedBy || options.verifiedBy.length < 2);

  const passesEffectiveMinSeverity =
    minSevRank[effectiveSeverity] >= configuredMinRank && effectiveSeverity !== 'LOW';

  const allowBroadcast =
    filterDecision.allowBroadcast && !isSingleSourceUnverifiedRumor && passesEffectiveMinSeverity;
  const finalBaseReason = isSingleSourceUnverifiedRumor
    ? 'HELD FOR VERIFICATION: Single-source unverified news report cannot publish to the operations wallboard without multi-source or official confirmation.'
    : !passesEffectiveMinSeverity && filterDecision.allowBroadcast
    ? `SUPPRESSED: Effective severity ${effectiveSeverity} is below configured minimum (${daemonConfig.minSeverity || 'HIGH'}).`
    : filterDecision.reason;

  const itemId = `WIRE-2026-${effectiveSeverity.slice(0, 4)}-${Math.floor(1000 + Math.random() * 9000)}`;

  // Stateful incident fingerprinting & deduplication check (read-only; committed only at final commit point)
  const fingerprint = getIncidentFingerprint(headline, sourceCategory, options?.sourceFeedKey);
  const existingIncident = trackedIncidents.get(fingerprint);
  const isSeverityChanged = !existingIncident || existingIncident.lastSeverity !== effectiveSeverity;
  const isDuplicateDropped = daemonConfig.dedupEnabled && !isSeverityChanged && allowBroadcast;

  const finalFilterReason = isDuplicateDropped
    ? `SUPPRESSED (DEDUPLICATED): Incident "${fingerprint}" already tracked at ${effectiveSeverity} severity with no change.`
    : finalBaseReason;

  const inferredTelemetrySource: IngestedNewsItem['telemetrySource'] =
    options?.telemetrySource ||
    ((evaluation.estimatedDelayedFlights > 0 || evaluation.estimatedCancelledFlights > 0) &&
    !options?.isManualEntry
      ? 'HEADLINE_REPORTED'
      : options?.isManualEntry
      ? 'MANUAL_UNVERIFIED'
      : 'ESTIMATED');

  const nowIso = new Date().toISOString();
  const item: IngestedNewsItem = {
    id: itemId,
    headline,
    summary: rawSummary,
    source,
    sourceCategory,
    sourceFeedKey: options?.sourceFeedKey,
    corroboratingFeedKeys: options?.sourceFeedKey ? [options.sourceFeedKey] : undefined,
    consecutiveMissedPolls: 0,
    lastVerifiedAt:
      options?.verificationStatus === 'OFFICIAL_PRIMARY' ||
      options?.verificationStatus === 'CROSS_VERIFIED' ||
      options?.verificationStatus === 'MULTI_WIRE_CONFIRMED'
        ? nowIso
        : undefined,
    publishedAt: options?.publishedAt || nowIso,
    ingestedAt: nowIso,
    evaluated: true,
    priorityScore: filterDecision.priorityScore,
    severity: effectiveSeverity,
    isFilteredOut: !allowBroadcast,
    filterReason: finalFilterReason,
    estimatedDelayedFlights: evaluation.estimatedDelayedFlights,
    estimatedCancelledFlights: evaluation.estimatedCancelledFlights,
    avgDelayMinutes: evaluation.avgDelayMinutes,
    impactedAirports: evaluation.impactedAirports,
    impactedFIRs: evaluation.impactedFIRs,
    primaryCorridors: evaluation.primaryCorridors,
    recommendedAction: evaluation.recommendedAction,
    notamCode: evaluation.notamCode,
    incidentFingerprint: fingerprint,
    previousSeverity: existingIncident?.lastSeverity,
    hasSeverityChanged: isSeverityChanged,
    isDuplicateDropped,
    status: 'ACTIVE',
    autoResolved: false,
    isManualEntry: options?.isManualEntry ?? false,
    verificationStatus: options?.verificationStatus,
    verifiedBy: options?.verifiedBy,
    telemetrySource: inferredTelemetrySource,
    teamsDispatch: { dispatched: false, delivered: false, status: 'NOT_CONFIGURED' },
    whatsAppDispatch: { dispatched: false, delivered: false, status: 'NOT_CONFIGURED' },
    emailDispatch: { dispatched: false, delivered: false, status: 'NOT_CONFIGURED' },
  };

  throwIfScanCancelled(options?.signal, options?.generation, 'before autoDispatchItemChannels');

  if (!item.isFilteredOut && !item.isDuplicateDropped) {
    await autoDispatchItemChannels(item, {
      signal: options?.signal,
      generation: options?.generation,
      outboundRequestFn: options?.outboundRequestFn,
    });
    throwIfScanCancelled(options?.signal, options?.generation, 'after autoDispatchItemChannels');
  } else if (item.isDuplicateDropped) {
    item.teamsDispatch = { dispatched: false, delivered: false, responseDetail: 'SUPPRESSED: Duplicate incident with unchanged severity.' };
    item.whatsAppDispatch = { dispatched: false, delivered: false, responseDetail: 'SUPPRESSED: Duplicate incident with unchanged severity.' };
    item.emailDispatch = { dispatched: false, delivered: false, responseDetail: 'SUPPRESSED: Duplicate incident with unchanged severity.' };
  } else {
    item.teamsDispatch = { dispatched: false, delivered: false, responseDetail: 'DROPPED: Low-level noise filtered out before MS Teams dispatch.' };
    item.whatsAppDispatch = { dispatched: false, delivered: false, responseDetail: 'DROPPED: Low-level noise filtered out before WhatsApp dispatch.' };
    item.emailDispatch = { dispatched: false, delivered: false, responseDetail: 'DROPPED: Low-level noise filtered out before Email dispatch.' };
  }

  return item;
}

/**
 * Sequential channel dispatch helper.
 * External notifications accepted by an earlier channel cannot be rolled back over HTTP.
 * - Ordinary channel request failures are recorded on the item's receipt and still reach the commit point.
 * - Scan cancellation (PollTimeoutError / ScanCancelledError) aborts remaining channels and propagates
 *   before the commit point so `newsItems` and `trackedIncidents` remain consistent (no uncommitted
 *   deduplication state suppresses future recovery scans for incomplete dispatches).
 */
async function autoDispatchItemChannels(
  item: IngestedNewsItem,
  dispatchControl?: {
    signal?: AbortSignal;
    generation?: number;
    outboundRequestFn?: typeof safeOutboundHttpsRequest;
  }
) {
  const requestFn = dispatchControl?.outboundRequestFn ?? safeOutboundHttpsRequest;
  throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'autoDispatch entry');
  if (daemonConfig.autoDispatchTeams && daemonConfig.teamsEnabled && daemonConfig.msTeamsWebhookUrl) {
    item.teamsDispatch = await dispatchToMSTeamsChannel(daemonConfig.msTeamsWebhookUrl, item, requestFn, dispatchControl);
  }
  throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'autoDispatch before WhatsApp');
  if (daemonConfig.autoDispatchWhatsApp && daemonConfig.whatsAppEnabled && daemonConfig.whatsAppPhone) {
    item.whatsAppDispatch = await dispatchToWhatsAppChannel(daemonConfig, item, requestFn, dispatchControl);
  }
  throwIfScanCancelled(dispatchControl?.signal, dispatchControl?.generation, 'autoDispatch before Email');
  if (daemonConfig.autoDispatchEmail && daemonConfig.emailEnabled && daemonConfig.emailRecipients) {
    item.emailDispatch = await dispatchToEmailChannel(daemonConfig, item);
  }
}

interface LiveFeedCandidate {
  sourceFeedKey: string;
  headline: string;
  summary: string;
  source: string;
  sourceCategory: IngestedNewsItem['sourceCategory'];
  overrideEval?: Partial<NewsEvaluationResult>;
  skipGemini?: boolean;
  publishedAt?: string;
  verificationStatus?: IngestedNewsItem['verificationStatus'];
  verifiedBy?: string[];
  telemetrySource?: IngestedNewsItem['telemetrySource'];
  corroboratingKeys?: string[];
  requiresLiveVerification?: boolean;
}

interface RecoverySignal {
  feedPrefix: string;
  headline: string;
  source: string;
}

interface LiveFeedScanResult {
  polledSources: Set<string>;
  failedSources: Set<string>;
  activeFeedKeys: Set<string>;
  recoverySignals: RecoverySignal[];
  candidates: LiveFeedCandidate[];
}

const IATA_TO_ICAO: Record<string, string> = {
  ATL: 'KATL', ORD: 'KORD', DFW: 'KDFW', DEN: 'KDEN', LAX: 'KLAX', JFK: 'KJFK',
  EWR: 'KEWR', LGA: 'KLGA', SFO: 'KSFO', SEA: 'KSEA', BOS: 'KBOS', MIA: 'KMIA',
  MCO: 'KMCO', IAD: 'KIAD', IAH: 'KIAH', MSP: 'KMSP', DTW: 'KDTW', PHX: 'KPHX',
  LAS: 'KLAS', CLT: 'KCLT', PHL: 'KPHL', BWI: 'KBWI', DCA: 'KDCA', SAN: 'KSAN',
  SLC: 'KSLC', PDX: 'KPDX', HNL: 'PHNL', ANC: 'PANC', SNA: 'KSNA', TPA: 'KTPA',
  DAL: 'KDAL', MDW: 'KMDW', FLL: 'KFLL', BDL: 'KBDL',
  LHR: 'EGLL', LGW: 'EGKK', STN: 'EGSS', EDI: 'EGPH', GLA: 'EGPF',
  CDG: 'LFPG', ORY: 'LFPO', NCE: 'LFMN', AMS: 'EHAM', BRU: 'EBBR', CRL: 'EBCI', LGG: 'EBLG',
  FRA: 'EDDF', MUC: 'EDDM', BER: 'EDDB', DUS: 'EDDL', HAM: 'EDDH',
  IST: 'LTFM', MAD: 'LEMD', BCN: 'LEBL', LIS: 'LPPT',
  FCO: 'LIRF', MXP: 'LIMC', LIN: 'LIML', ZRH: 'LSZH', GVA: 'LSGG', VIE: 'LOWW',
  DUB: 'EIDW', MAN: 'EGCC', KEF: 'BIKF', CPH: 'EKCH', OSL: 'ENGM', ARN: 'ESSA',
  HEL: 'EFHK', WAW: 'EPWA', PRG: 'LKPR', ATH: 'LGAV',
  DXB: 'OMDB', DOH: 'OTHH', AUH: 'OMAA', RUH: 'OERK', JED: 'OEJN', TLV: 'LLBG',
  AMM: 'OJAI', CAI: 'HECA',
  HND: 'RJTT', NRT: 'RJAA', KIX: 'RJBB', ITM: 'RJOO', NGO: 'RJGG', FUK: 'RJFF',
  CTS: 'RJCC', SDJ: 'RJSS', OKA: 'ROAH',
  SIN: 'WSSS', HKG: 'VHHH', TPE: 'RCTP', KHH: 'RCKH', ICN: 'RKSI', GMP: 'RKSS',
  PVG: 'ZSPD', PEK: 'ZBAA', PKX: 'ZBAD', CAN: 'ZGGG', BKK: 'VTBS', KUL: 'WMKK',
  MNL: 'RPLL', CGK: 'WIII', DPS: 'WADD', SGN: 'VVTS', HAN: 'VVNB', DEL: 'VIDP',
  BOM: 'VABB', BLR: 'VOBL',
  SYD: 'YSSY', MEL: 'YMML', BNE: 'YBBN', PER: 'YPPH', AKL: 'NZAA', POM: 'AYPY',
  HIR: 'AGGH', NAN: 'NFFN',
  YYZ: 'CYYZ', YVR: 'CYVR', YUL: 'CYUL', YYC: 'CYYC', MEX: 'MMMX', GRU: 'SBGR',
  GIG: 'SBGL', BOG: 'SKBO', SCL: 'SCEL', LIM: 'SPJC', EZE: 'SAEZ', JNB: 'FAOR',
  CPT: 'FACT',
};

interface FlightAwareStats {
  delayed: number;
  cancelled: number;
  usDelayed?: number;
  usCancelled?: number;
  fetchedAt: number;
}

const flightAwareCache = new Map<string, FlightAwareStats>();
const FLIGHTAWARE_CACHE_TTL_MS = 120_000;

function composeAbortSignal(timeoutMs: number, parentSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return parentSignal ? AbortSignal.any([timeoutSignal, parentSignal]) : timeoutSignal;
}

async function fetchFlightAwareStats(
  target: 'GLOBAL' | string,
  parentSignal?: AbortSignal,
  generation?: number
): Promise<FlightAwareStats | null> {
  throwIfScanCancelled(parentSignal, generation, 'fetchFlightAwareStats entry');
  const cacheKey = target.toUpperCase();
  const cached = flightAwareCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < FLIGHTAWARE_CACHE_TTL_MS) {
    return cached;
  }

  const icao = cacheKey === 'GLOBAL' || cacheKey === 'US' ? null : IATA_TO_ICAO[cacheKey] || (cacheKey.length === 4 ? cacheKey : null);
  if (cacheKey !== 'GLOBAL' && cacheKey !== 'US' && !icao) return null;

  const url = icao
    ? `https://www.flightaware.com/live/cancelled/today/${icao}`
    : 'https://www.flightaware.com/live/cancelled/';

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      signal: composeAbortSignal(4500, parentSignal),
    });
    throwIfScanCancelled(parentSignal, generation, 'fetchFlightAwareStats post-fetch');
    if (!res.ok) return null;
    const html = await res.text();
    throwIfScanCancelled(parentSignal, generation, 'fetchFlightAwareStats post-text');

    const delayAllMatch = html.match(/Total delays today[^:]*:(?:&nbsp;|\s)*([\d,]+)/i);
    const cancelAllMatch = html.match(/Total cancellations today[^:]*:(?:&nbsp;|\s)*([\d,]+)/i);
    const delayUsMatch = html.match(/Total delays within, into, or out of the United States today[^:]*:(?:&nbsp;|\s)*([\d,]+)/i);
    const cancelUsMatch = html.match(/Total cancellations within, into, or out of the United States today[^:]*:(?:&nbsp;|\s)*([\d,]+)/i);

    const parseNum = (m: RegExpMatchArray | null) => (m ? parseInt(m[1].replace(/,/g, ''), 10) : 0);

    const stats: FlightAwareStats = {
      delayed: parseNum(delayAllMatch),
      cancelled: parseNum(cancelAllMatch),
      usDelayed: delayUsMatch ? parseNum(delayUsMatch) : undefined,
      usCancelled: cancelUsMatch ? parseNum(cancelUsMatch) : undefined,
      fetchedAt: Date.now(),
    };

    flightAwareCache.set(cacheKey, stats);
    if (cacheKey === 'GLOBAL' || cacheKey === 'US') {
      flightAwareCache.set('GLOBAL', stats);
      flightAwareCache.set('US', stats);
    }
    return stats;
  } catch (err: unknown) {
    if (
      err instanceof ScanCancelledError ||
      err instanceof PollTimeoutError ||
      isScanCancelled(parentSignal, generation)
    ) {
      throwIfScanCancelled(parentSignal, generation, 'fetchFlightAwareStats catch');
      throw err;
    }
    return null;
  }
}

function extractReportedFlightCounts(text: string): { delayed?: number; cancelled?: number } {
  const delayMatch =
    text.match(/(?:more than|over|nearly|about|~)?\s*([\d,]{2,6})\s+(?:flights?\s+)?delay(?:ed|s)/i) ||
    text.match(/delay(?:ed|ing)?\s+(?:more than|over|nearly|about)?\s*([\d,]{2,6})\s+flights?/i);
  const cancelMatch =
    text.match(/(?:more than|over|nearly|about|~)?\s*([\d,]{2,6})\s+(?:flights?\s+)?cancel(?:led|ed|lations)/i) ||
    text.match(/cancel(?:led|ed|ing)?\s+(?:more than|over|nearly|about)?\s*([\d,]{2,6})\s+flights?/i);

  return {
    delayed: delayMatch ? parseInt(delayMatch[1].replace(/,/g, ''), 10) : undefined,
    cancelled: cancelMatch ? parseInt(cancelMatch[1].replace(/,/g, ''), 10) : undefined,
  };
}

function stripHtmlChrome(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseFaaDurationMinutes(durationStr: string): number {
  if (!durationStr) return 0;
  const hoursMatch = durationStr.match(/(\d+)\s*hour/i);
  const minsMatch = durationStr.match(/(\d+)\s*min/i);
  const hours = hoursMatch ? parseInt(hoursMatch[1], 10) : 0;
  const mins = minsMatch ? parseInt(minsMatch[1], 10) : 0;
  if (hours > 0 || mins > 0) {
    return hours * 60 + mins;
  }
  const fallback = durationStr.match(/\d+/);
  return fallback ? parseInt(fallback[0], 10) : 30;
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

async function pollLiveAviationFeeds(parentSignal?: AbortSignal, generation?: number): Promise<LiveFeedScanResult> {
  throwIfScanCancelled(parentSignal, generation, 'pollLiveAviationFeeds entry');
  const polledSources = new Set<string>();
  const failedSources = new Set<string>();
  const activeFeedKeys = new Set<string>();
  const recoverySignals: RecoverySignal[] = [];
  const candidates: LiveFeedCandidate[] = [];

  const browserUA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 SkyAlert/2.0';
  const apiUA = '(SkyAlertAviationMonitor, ops@company-lines.aero)';

  // ------------------------------------------------------------------------
  // 1. FAA NAS Status API (Ground Stops, Ground Delays, National Stops, Closures)
  // ------------------------------------------------------------------------
  try {
    const faaRes = await fetch('https://nasstatus.faa.gov/api/airport-status-information', {
      headers: { 'User-Agent': browserUA },
      signal: composeAbortSignal(7000, parentSignal),
    });
    if (faaRes.ok) {
      polledSources.add('FAA_NAS');
      const faaXml = await faaRes.text();

      // 1a. Ground Stops (<Ground_Stop_List><Program>...)
      const gsBlocks = [...faaXml.matchAll(/<Program>([\s\S]*?)<\/Program>/g)];
      for (const block of gsBlocks) {
        const inner = block[1];
        const arpt = inner.match(/<ARPT>(.*?)<\/ARPT>/i)?.[1]?.trim();
        const reason = inner.match(/<Reason>(.*?)<\/Reason>/i)?.[1]?.trim() || 'Traffic Management Ground Stop';
        const endTime = inner.match(/<End_Time>(.*?)<\/End_Time>/i)?.[1]?.trim() || '';
        if (arpt) {
          const isNational =
            /national\s*stop|nationwide|all\s*conus|notam\s+system|faa\s+system\s+outage|telecom(?:munications)?\s+outage/i.test(
              reason
            );
          const key = isNational ? 'FAA_NAS:NATIONAL_STOP' : `FAA_NAS:GS:${arpt}`;
          activeFeedKeys.add(key);
          candidates.push({
            sourceFeedKey: key,
            headline: isNational
              ? `FAA Nationwide Ground Stop / National Stop (${arpt}: ${reason})`
              : `FAA Ground Stop Active at ${arpt} Airport (${reason})`,
            summary: `FAA Air Traffic Control System Command Center (ATCSCC) enacted a Ground Stop at ${arpt} due to ${reason}.${endTime ? ` Estimated duration until ${endTime}.` : ''} Inbound departures held at origin airports.`,
            source: 'FAA ATCSCC National Airspace Status',
            sourceCategory: 'INFRASTRUCTURE',
            skipGemini: true,
            overrideEval: {
              severity: isNational ? 'CRITICAL' : 'HIGH',
              priorityScore: isNational ? 96 : 78,
              estimatedDelayedFlights: 0,
              estimatedCancelledFlights: 0,
              avgDelayMinutes: 0,
              impactedAirports: isNational
                ? ['ATL', 'ORD', 'JFK', 'EWR', 'LAX', 'DFW', 'DEN', 'SFO', 'MIA', 'BOS']
                : [arpt],
              impactedFIRs: [isNational ? 'FAA National Airspace System (All ARTCCs)' : 'FAA ATCSCC National Airspace'],
              primaryCorridors: ['North America Trunk Network'],
              recommendedAction: `Hold departures bound for ${arpt} per FAA ATCSCC Ground Stop advisory. Monitor release updates.`,
              notamCode: isNational ? 'FAA-NATL-GS' : `FAA-${arpt}-GS`,
            },
          });
        }
      }

      // 1b. Ground Delay Programs (<Ground_Delay_List><Ground_Delay>...)
      const gdpBlocks = [...faaXml.matchAll(/<Ground_Delay>([\s\S]*?)<\/Ground_Delay>/g)];
      for (const block of gdpBlocks) {
        const inner = block[1];
        const arpt = inner.match(/<ARPT>(.*?)<\/ARPT>/i)?.[1]?.trim();
        const reason = inner.match(/<Reason>(.*?)<\/Reason>/i)?.[1]?.trim() || 'Volume / Weather Flow';
        const avgStr = inner.match(/<Avg>(.*?)<\/Avg>/i)?.[1]?.trim() || '30 minutes';
        const maxStr = inner.match(/<Max>(.*?)<\/Max>/i)?.[1]?.trim() || '';
        const avgMins = parseFaaDurationMinutes(avgStr);

        if (arpt && avgMins >= 20) {
          const key = `FAA_NAS:GDP:${arpt}`;
          activeFeedKeys.add(key);
          const isCritical = avgMins >= 120;
          const isHigh = avgMins >= 45;
          candidates.push({
            sourceFeedKey: key,
            headline: `FAA Ground Delay Program at ${arpt}: Avg +${avgMins} mins (${reason})`,
            summary: `FAA ATCSCC issued a Ground Delay Program for ${arpt} (${reason}). Average delay: ${avgStr}${maxStr ? `, Max delay: ${maxStr}` : ''}.`,
            source: 'FAA ATCSCC National Airspace Status',
            sourceCategory: 'INFRASTRUCTURE',
            skipGemini: true,
            overrideEval: {
              severity: isCritical ? 'CRITICAL' : isHigh ? 'HIGH' : 'MEDIUM',
              priorityScore: isCritical ? 84 : isHigh ? 68 : 54,
              estimatedDelayedFlights: 0,
              estimatedCancelledFlights: 0,
              avgDelayMinutes: avgMins,
              impactedAirports: [arpt],
              impactedFIRs: ['FAA ATCSCC National Airspace'],
              primaryCorridors: ['North America Trunk Network'],
              recommendedAction: `Adjust EDCT gate release times and connecting buffers for ${arpt} (${avgStr} average delay).`,
              notamCode: `FAA-${arpt}-GDP`,
            },
          });
        }
      }

      // 1c. General Arrival/Departure Delay Info (<Arrival_Departure_Delay_List><Delay>...)
      // Captures critical national advisories such as "OTHER: NATIONAL STOP" with multi-hour departure holds!
      const adDelayBlocks = [...faaXml.matchAll(/<Delay>([\s\S]*?)<\/Delay>/g)];
      for (const block of adDelayBlocks) {
        const inner = block[1];
        const arpt = inner.match(/<ARPT>(.*?)<\/ARPT>/i)?.[1]?.trim();
        const reason = inner.match(/<Reason>(.*?)<\/Reason>/i)?.[1]?.trim() || 'Flow Delay';
        const minStr = inner.match(/<Min>(.*?)<\/Min>/i)?.[1]?.trim() || '';
        const maxStr = inner.match(/<Max>(.*?)<\/Max>/i)?.[1]?.trim() || '';
        const trend = inner.match(/<Trend>(.*?)<\/Trend>/i)?.[1]?.trim() || '';
        const delayType = inner.match(/<Arrival_Departure[^>]*Type="([^"]+)"/i)?.[1]?.trim() || 'Departure';
        const maxMins = parseFaaDurationMinutes(maxStr || minStr);
        const minMins = parseFaaDurationMinutes(minStr || maxStr);
        const avgMins = Math.round((maxMins + minMins) / 2) || maxMins;

        if (!arpt) continue;
        const isNationalStop = /national\s*stop|nationwide|communication|telecom|atc\s*outage|system\s*outage/i.test(reason);

        if (isNationalStop || avgMins >= 45) {
          const key = isNationalStop ? `FAA_NAS:NATIONAL_STOP:${arpt}` : `FAA_NAS:AD_DELAY:${arpt}`;
          activeFeedKeys.add(key);
          const isCritical = isNationalStop || avgMins >= 120;
          candidates.push({
            sourceFeedKey: key,
            headline: isNationalStop
              ? `FAA NATIONAL STOP Active — ${arpt} ${delayType} Delays ${maxStr || `${avgMins}m`} (${reason})`
              : `FAA Major ${delayType} Delay at ${arpt}: ${minStr}–${maxStr} (${reason})`,
            summary: `FAA NAS reports ${delayType.toLowerCase()} delays at ${arpt} due to "${reason}". Delay window: ${minStr} to ${maxStr}${trend ? ` (${trend})` : ''}.`,
            source: 'FAA ATCSCC National Airspace Status',
            sourceCategory: 'INFRASTRUCTURE',
            skipGemini: true,
            overrideEval: {
              severity: isCritical ? 'CRITICAL' : 'HIGH',
              priorityScore: isNationalStop ? 97 : isCritical ? 86 : 70,
              estimatedDelayedFlights: 0,
              estimatedCancelledFlights: 0,
              avgDelayMinutes: avgMins,
              impactedAirports: isNationalStop
                ? Array.from(new Set([arpt, 'ATL', 'ORD', 'JFK', 'EWR', 'LAX', 'DFW', 'DEN', 'SFO', 'MIA']))
                : [arpt],
              impactedFIRs: [
                isNationalStop
                  ? 'FAA National Airspace System (All CONUS ARTCCs)'
                  : 'FAA ATCSCC National Airspace',
              ],
              primaryCorridors: isNationalStop
                ? ['US Domestic Trunk Network', 'North Atlantic Tracks (NAT)', 'Transpacific (PACOTS)']
                : ['North America Trunk Network'],
              recommendedAction: isNationalStop
                ? `CRITICAL FAA NATIONAL STOP: Monitor nationwide EDCT release bulletins and ATC communications recovery at ${arpt} & US hubs.`
                : `Adjust crew legality, fuel uplift, and slot coordination for ${arpt} (${maxStr} max delay).`,
              notamCode: isNationalStop ? `FAA-NATL-STOP-${arpt}` : `FAA-${arpt}-DLY`,
            },
          });
        }
      }

      // 1d. Airport Closures (Strictly genuine commercial closures — ignore routine GA/PPR/curfew NOTAMs)
      const closureListMatch = faaXml.match(/<Airport_Closure_List>([\s\S]*?)<\/Airport_Closure_List>/i);
      if (closureListMatch) {
        const arptMatches = [...closureListMatch[1].matchAll(/<Airport><ARPT>(.*?)<\/ARPT><Reason>(.*?)<\/Reason>/g)];
        for (const match of arptMatches) {
          const arpt = match[1].trim();
          const reason = match[2].replace(/!/g, '').trim();
          const upperReason = reason.toUpperCase();

          // Filter routine General Aviation (GA), Non-Scheduled, PPR, and nightly noise-abatement curfews
          const isRoutineOrGaOnly =
            upperReason.includes('CLSD DLY') ||
            upperReason.includes('NON SKED') ||
            upperReason.includes('TRANSIENT GA') ||
            upperReason.includes('GA ACFT') ||
            upperReason.includes('PPR') ||
            !MAJOR_AIRPORT_CODES.has(arpt);

          if (isRoutineOrGaOnly) continue;

          // Diversion closures indicate hub saturation during major disruptions (NOT full runway shutdown)
          const isDiversionCap = upperReason.includes('CLSD TO DIVERSION');
          const key = isDiversionCap ? `FAA_NAS:DIVCAP:${arpt}` : `FAA_NAS:CLSD:${arpt}`;
          activeFeedKeys.add(key);

          candidates.push({
            sourceFeedKey: key,
            headline: isDiversionCap
              ? `FAA Diversion Capacity Closure at ${arpt} Airport`
              : `FAA Emergency Airport Closure at ${arpt}`,
            summary: isDiversionCap
              ? `FAA ATCSCC reports ${arpt} is closed to diversion aircraft due to apron/airspace saturation ("${reason}"). Alternate hubs required.`
              : `FAA ATCSCC reports unscheduled commercial airport closure at major hub ${arpt}. Notice: "${reason}". Inbound flights holding or diverting.`,
            source: 'FAA ATCSCC National Airspace Status',
            sourceCategory: 'INFRASTRUCTURE',
            skipGemini: true,
            overrideEval: {
              severity: isDiversionCap ? 'HIGH' : 'CRITICAL',
              priorityScore: isDiversionCap ? 72 : 88,
              estimatedDelayedFlights: 0,
              estimatedCancelledFlights: 0,
              avgDelayMinutes: 0,
              impactedAirports: [arpt],
              impactedFIRs: ['FAA ATCSCC National Airspace'],
              primaryCorridors: ['North America Trunk Network'],
              recommendedAction: isDiversionCap
                ? `Do NOT file ${arpt} as a diversion alternate while capacity NOTAM remains in effect.`
                : `Divert inbound aircraft and suspend departures to ${arpt} until NOTAM closure is lifted.`,
              notamCode: `FAA-${arpt}-${isDiversionCap ? 'DIVCAP' : 'CLSD'}`,
            },
          });
        }
      }
    } else if (faaRes.status >= 500) {
      failedSources.add('FAA_NAS');
    }
  } catch (err: unknown) {
    if (isScanCancelled(parentSignal, generation)) throwIfScanCancelled(parentSignal, generation, 'FAA feed');
    failedSources.add('FAA_NAS');
    logErrorOnce('FAA_FEED_ERROR', `FAA feed fetch notice: ${err instanceof Error ? err.message : String(err)}`);
  }
  throwIfScanCancelled(parentSignal, generation, 'post-FAA feed');

  // ------------------------------------------------------------------------
  // 2. Hong Kong Observatory Active Weather Warnings (NOT whatsnew PR blog)
  // ------------------------------------------------------------------------
  try {
    const hkoRes = await fetch('https://rss.weather.gov.hk/rss/WeatherWarningSummaryv2.xml', {
      headers: { 'User-Agent': browserUA },
      signal: composeAbortSignal(5000, parentSignal),
    });
    if (hkoRes.ok) {
      polledSources.add('HKO_WARNINGS');
      const xml = await hkoRes.text();
      const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];
      for (const item of items) {
        const title = item[1].match(/<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/i)?.[1]?.trim() || '';
        const desc = item[1].match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
        const lowerTitle = title.toLowerCase();

        // Only emit alert on severe aviation warnings (Typhoon/Tropical Cyclone Signal, Black/Red Rainstorm, Gale/Storm)
        const isActiveSevereWarning =
          !lowerTitle.includes('no warning in force') &&
          (lowerTitle.includes('typhoon') ||
            lowerTitle.includes('tropical cyclone') ||
            lowerTitle.includes('signal no. 8') ||
            lowerTitle.includes('signal no. 9') ||
            lowerTitle.includes('signal no. 10') ||
            lowerTitle.includes('gale') ||
            lowerTitle.includes('storm') ||
            lowerTitle.includes('black rainstorm') ||
            lowerTitle.includes('red rainstorm'));

        if (isActiveSevereWarning) {
          const isExtreme =
            lowerTitle.includes('signal no. 8') ||
            lowerTitle.includes('signal no. 9') ||
            lowerTitle.includes('signal no. 10') ||
            lowerTitle.includes('black rainstorm') ||
            lowerTitle.includes('typhoon');
          const key = `HKO_WARNINGS:${title.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 40)}`;
          activeFeedKeys.add(key);
          candidates.push({
            sourceFeedKey: key,
            headline: `Hong Kong Observatory Severe Warning: ${title}`,
            summary: `${desc.slice(0, 300)} — Chek Lap Kok (HKG) airport operations and Pearl River Delta air corridors affected.`,
            source: 'Hong Kong Observatory (HKO Warnings)',
            sourceCategory: 'METEOROLOGY',
            skipGemini: true,
            overrideEval: {
              severity: isExtreme ? 'CRITICAL' : 'HIGH',
              priorityScore: isExtreme ? 86 : 68,
              estimatedDelayedFlights: 0,
              estimatedCancelledFlights: 0,
              avgDelayMinutes: 0,
              impactedAirports: ['HKG'],
              impactedFIRs: ['VHHK Hong Kong FIR'],
              primaryCorridors: ['Pearl River Delta / South China Sea'],
              recommendedAction: 'Monitor HKG runway crosswinds, windshear alerts, and holding fuel requirements.',
              notamCode: 'HKO-WARN-HKG',
            },
          });
        }
      }
    } else if (hkoRes.status >= 500) {
      failedSources.add('HKO_WARNINGS');
    }
  } catch (err: unknown) {
    if (isScanCancelled(parentSignal, generation)) throwIfScanCancelled(parentSignal, generation, 'HKO feed');
    failedSources.add('HKO_WARNINGS');
    logErrorOnce('HKO_FEED_ERROR', `HKO feed fetch notice: ${err instanceof Error ? err.message : String(err)}`);
  }
  throwIfScanCancelled(parentSignal, generation, 'post-HKO feed');

  // ------------------------------------------------------------------------
  // 3. NOAA National Hurricane Center (Atlantic, East Pacific, Central Pacific)
  // ------------------------------------------------------------------------
  const nhcUrls = [
    { url: 'https://www.nhc.noaa.gov/index-at.xml', basin: 'Atlantic', keyPrefix: 'NOAA_NHC_AT' },
    { url: 'https://www.nhc.noaa.gov/index-ep.xml', basin: 'Eastern Pacific', keyPrefix: 'NOAA_NHC_EP' },
    { url: 'https://www.nhc.noaa.gov/index-cp.xml', basin: 'Central Pacific', keyPrefix: 'NOAA_NHC_CP' },
  ];

  for (const nhc of nhcUrls) {
    throwIfScanCancelled(parentSignal, generation, 'NHC loop');
    try {
      const nhcRes = await fetch(nhc.url, {
        headers: { 'User-Agent': browserUA },
        signal: composeAbortSignal(5000, parentSignal),
      });
      if (nhcRes.ok) {
        polledSources.add(nhc.keyPrefix);
        const xml = await nhcRes.text();
        const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];
        let basinCount = 0;
        for (const item of items) {
          const title = item[1].match(/<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/i)?.[1]?.trim() || '';
          const desc = item[1].match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';
          const lower = title.toLowerCase();

          if (
            title &&
            !lower.includes('there are no tropical cyclones') &&
            (lower.includes('hurricane') ||
              lower.includes('tropical storm') ||
              lower.includes('typhoon') ||
              lower.includes('tropical depression'))
          ) {
            const key = `${nhc.keyPrefix}:${title.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 40)}`;
            activeFeedKeys.add(key);
            candidates.push({
              sourceFeedKey: key,
              headline: `NOAA National Hurricane Center (${nhc.basin}): ${title}`,
              summary: `${desc.slice(0, 320)} — Oceanic tracks and coastal hubs monitoring storm surge and convective closures.`,
              source: `NOAA NHC (${nhc.basin})`,
              sourceCategory: 'METEOROLOGY',
              skipGemini: true,
            });
            basinCount++;
            if (basinCount >= 5) break;
          }
        }
      } else if (nhcRes.status >= 500) {
        failedSources.add(nhc.keyPrefix);
      }
    } catch (err: unknown) {
      if (isScanCancelled(parentSignal, generation)) throwIfScanCancelled(parentSignal, generation, 'NHC feed');
      failedSources.add(nhc.keyPrefix);
      logErrorOnce('NOAA_NHC_FEED_ERROR', `NOAA NHC feed fetch notice: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throwIfScanCancelled(parentSignal, generation, 'post-NHC feeds');

  // ------------------------------------------------------------------------
  // 4. GDACS (UN/EC Global Disasters - Strictly EQ/TC/VO/TS Orange/Red or EQ >=5.5 within 72h)
  // ------------------------------------------------------------------------
  try {
    const gdacsRes = await fetch('https://www.gdacs.org/xml/rss.xml', {
      headers: { 'User-Agent': browserUA },
      signal: composeAbortSignal(6000, parentSignal),
    });
    if (gdacsRes.ok) {
      polledSources.add('GDACS');
      const xml = await gdacsRes.text();
      const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];
      const nowMs = Date.now();
      const maxAgeMs = 72 * 60 * 60 * 1000;

      for (const it of items) {
        const block = it[1];
        const eventType = (block.match(/<gdacs:eventtype>(.*?)<\/gdacs:eventtype>/i)?.[1] || '').trim().toUpperCase();
        const alertLevel = (block.match(/<gdacs:alertlevel>(.*?)<\/gdacs:alertlevel>/i)?.[1] || '').trim();
        const eventId = (block.match(/<gdacs:eventid>(.*?)<\/gdacs:eventid>/i)?.[1] || '').trim();
        const pubDateStr = block.match(/<pubDate>(.*?)<\/pubDate>/i)?.[1]?.trim() || '';
        const pubMs = pubDateStr ? Date.parse(pubDateStr) : nowMs;
        const title = block.match(/<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/i)?.[1]?.trim() || '';
        const desc = block.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || '';

        // Strictly aviation-relevant event types: EQ (Earthquake), TC (Tropical Cyclone), VO (Volcano), TS (Tsunami). Skip DR (Drought) & WF (routine).
        if (!['EQ', 'TC', 'VO', 'TS'].includes(eventType)) continue;
        if (!Number.isNaN(pubMs) && nowMs - pubMs > maxAgeMs) continue;

        const magMatch = title.match(/M\s*(\d+(?:\.\d+)?)/i);
        const mag = magMatch ? parseFloat(magMatch[1]) : 0;
        const isOrangeOrRed = alertLevel === 'Orange' || alertLevel === 'Red';
        const isSignificant = isOrangeOrRed || (eventType === 'EQ' && mag >= 5.5) || eventType === 'VO' || eventType === 'TS';

        if (!isSignificant || title.length < 10) continue;

        const key = `GDACS:${eventType}:${eventId || title.slice(0, 30).replace(/\W+/g, '_')}`;
        activeFeedKeys.add(key);

        const category: IngestedNewsItem['sourceCategory'] =
          eventType === 'VO' ? 'VOLCANO_VAAC' : eventType === 'EQ' || eventType === 'TS' ? 'EARTHQUAKE_SEISMIC' : 'METEOROLOGY';

        const gdacsSeismicRegion =
          category === 'EARTHQUAKE_SEISMIC'
            ? mapSeismicRegionToHubs(`${title} ${desc}`)
            : null;

        candidates.push({
          sourceFeedKey: key,
          headline: `GDACS ${alertLevel} Alert: ${title}`,
          summary: `${desc} (UN / European Commission GDACS Coordination Bulletin).`,
          source: 'GDACS Disaster Alert & Coordination System (UN/EC)',
          sourceCategory: category,
          skipGemini: true,
          publishedAt: !Number.isNaN(pubMs) ? new Date(pubMs).toISOString() : undefined,
          ...(gdacsSeismicRegion && gdacsSeismicRegion.airports.length > 0
            ? {
                overrideEval: {
                  impactedAirports: gdacsSeismicRegion.airports,
                  impactedFIRs: gdacsSeismicRegion.firs,
                  primaryCorridors: gdacsSeismicRegion.corridors,
                },
              }
            : {}),
        });

        if (candidates.filter((c) => c.sourceFeedKey.startsWith('GDACS:')).length >= 3) break;
      }
    } else if (gdacsRes.status >= 500) {
      failedSources.add('GDACS');
    }
  } catch (err: unknown) {
    if (isScanCancelled(parentSignal, generation)) throwIfScanCancelled(parentSignal, generation, 'GDACS feed');
    failedSources.add('GDACS');
    logErrorOnce('GDACS_FEED_ERROR', `GDACS live feed fetch notice: ${err instanceof Error ? err.message : String(err)}`);
  }
  throwIfScanCancelled(parentSignal, generation, 'post-GDACS feed');

  // ------------------------------------------------------------------------
  // 5. USGS Real-time Seismology (M5.5+ globally OR M4.8+ Japan/Major Hub regions)
  // ------------------------------------------------------------------------
  try {
    const usgsRes = await fetch('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_day.geojson', {
      headers: { 'User-Agent': browserUA },
      signal: composeAbortSignal(6000, parentSignal),
    });
    if (usgsRes.ok) {
      polledSources.add('USGS');
      const data = await usgsRes.json();
      const features: Array<{
        id?: string;
        properties?: { place?: string; mag?: number; time?: number; tsunami?: number };
        geometry?: { coordinates?: number[] };
      }> = data.features || [];

      const significantQuakes = features.filter((f) => {
        const mag = f.properties?.mag || 0;
        const coords = f.geometry?.coordinates || [];
        const lon = coords[0] ?? 0;
        const lat = coords[1] ?? 0;
        const place = (f.properties?.place || '').toLowerCase();
        const inJapan =
          place.includes('japan') ||
          place.includes('honshu') ||
          place.includes('hokkaido') ||
          place.includes('kyushu') ||
          (lat >= 24 && lat <= 46 && lon >= 122 && lon <= 150);

        // Japan >= 4.8 or Global >= 5.5
        return (inJapan && mag >= 4.8) || mag >= 5.5;
      });

      for (const quake of significantQuakes.slice(0, 3)) {
        const mag = quake.properties?.mag || 5.5;
        const place = quake.properties?.place || 'Pacific Seismic Zone';
        const coords = quake.geometry?.coordinates || [];
        const lon = coords[0];
        const lat = coords[1];
        const region = mapSeismicRegionToHubs(place, lat, lon);
        if (region.airports.length === 0 && mag < 6.0) continue;

        const quakeTime = new Date(quake.properties?.time || Date.now()).toISOString();
        const key = `USGS:${quake.id || `${mag.toFixed(1)}_${place.slice(0, 20).replace(/\W+/g, '_')}`}`;
        activeFeedKeys.add(key);

        const isMajor = mag >= 6.5 || quake.properties?.tsunami === 1;
        const isStrong = mag >= 5.7;

        candidates.push({
          sourceFeedKey: key,
          headline: `M${mag.toFixed(1)} Earthquake — ${place}`,
          summary: `USGS Seismological Network recorded a M${mag.toFixed(1)} earthquake at ${place} (${new Date(quakeTime).toUTCString()}). Nearby aviation authorities evaluating runway and terminal safety.`,
          source: 'USGS Seismological Network',
          sourceCategory: 'EARTHQUAKE_SEISMIC',
          skipGemini: true,
          publishedAt: quakeTime,
          overrideEval: {
            severity: isMajor ? 'CRITICAL' : isStrong ? 'HIGH' : 'MEDIUM',
            priorityScore: isMajor ? 92 : isStrong ? 74 : 56,
            estimatedDelayedFlights: 0,
            estimatedCancelledFlights: 0,
            avgDelayMinutes: 0,
            impactedAirports: region.airports,
            impactedFIRs: region.firs,
            primaryCorridors: region.corridors,
            recommendedAction: 'Monitor regional airport runway inspection advisories and verify alternate fuel reserves.',
            notamCode: `USGS-M${mag.toFixed(1)}`,
          },
        });
      }
    } else if (usgsRes.status >= 500) {
      failedSources.add('USGS');
    }
  } catch (err: unknown) {
    if (isScanCancelled(parentSignal, generation)) throwIfScanCancelled(parentSignal, generation, 'USGS feed');
    failedSources.add('USGS');
    logErrorOnce('USGS_FEED_ERROR', `USGS feed fetch notice: ${err instanceof Error ? err.message : String(err)}`);
  }
  throwIfScanCancelled(parentSignal, generation, 'post-USGS feed');

  // ------------------------------------------------------------------------
  // 6. NOAA NWS Severe Hub Weather Alerts (US Major Hubs Only, Aviation Hazards Only)
  // ------------------------------------------------------------------------
  try {
    const nwsRes = await fetch('https://api.weather.gov/alerts/active?status=actual&severity=Extreme,Severe', {
      headers: {
        'User-Agent': apiUA,
        Accept: 'application/geo+json',
      },
      signal: composeAbortSignal(6000, parentSignal),
    });
    if (nwsRes.ok) {
      polledSources.add('NWS_HUBS');
      const nwsData = await nwsRes.json();
      const features: Array<{
        id?: string;
        properties?: {
          id?: string;
          event?: string;
          headline?: string;
          areaDesc?: string;
          severity?: string;
          sent?: string;
        };
      }> = nwsData.features || [];

      const hubCountyKeywords: Array<{ kw: string; hub: string }> = [
        { kw: 'cook', hub: 'ORD' },
        { kw: 'fulton', hub: 'ATL' },
        { kw: 'clayton', hub: 'ATL' },
        { kw: 'queens', hub: 'JFK' },
        { kw: 'essex', hub: 'EWR' },
        { kw: 'tarrant', hub: 'DFW' },
        { kw: 'dallas', hub: 'DFW' },
        { kw: 'denver', hub: 'DEN' },
        { kw: 'los angeles', hub: 'LAX' },
        { kw: 'san mateo', hub: 'SFO' },
        { kw: 'king', hub: 'SEA' },
        { kw: 'miami-dade', hub: 'MIA' },
        { kw: 'harris', hub: 'IAH' },
        { kw: 'hennepin', hub: 'MSP' },
        { kw: 'wayne', hub: 'DTW' },
        { kw: 'suffolk', hub: 'BOS' },
        { kw: 'maricopa', hub: 'PHX' },
        { kw: 'orange', hub: 'MCO' },
        { kw: 'clark', hub: 'LAS' },
      ];

      const aviationHazardEvents = [
        'tornado warning',
        'hurricane warning',
        'typhoon warning',
        'blizzard warning',
        'ice storm warning',
        'severe thunderstorm warning',
        'extreme wind warning',
        'ashfall warning',
        'tropical storm warning',
      ];

      let nwsCount = 0;
      for (const feat of features) {
        const props = feat.properties;
        if (!props?.event) continue;
        const evtLower = props.event.toLowerCase();
        if (!aviationHazardEvents.some((h) => evtLower.includes(h))) continue;

        const areaLower = (props.areaDesc || '').toLowerCase();
        const matchedHub = hubCountyKeywords.find((m) => areaLower.includes(m.kw));
        if (!matchedHub) continue;

        const key = `NWS_HUBS:${(props.id || props.event + matchedHub.hub).slice(-32)}`;
        activeFeedKeys.add(key);

        const isExtreme = props.severity === 'Extreme' || evtLower.includes('tornado') || evtLower.includes('hurricane');
        candidates.push({
          sourceFeedKey: key,
          headline: `NOAA NWS ${props.event} Impacting ${matchedHub.hub} Terminal Area`,
          summary: `${props.headline || props.event} affecting ${props.areaDesc?.slice(0, 180)}. Potential ground stops, de-icing queues, and convective diversions at ${matchedHub.hub}.`,
          source: 'NOAA National Weather Service (NWS)',
          sourceCategory: 'METEOROLOGY',
          skipGemini: true,
          publishedAt: props.sent,
          overrideEval: {
            severity: isExtreme ? 'CRITICAL' : 'HIGH',
            priorityScore: isExtreme ? 84 : 68,
            estimatedDelayedFlights: 0,
            estimatedCancelledFlights: 0,
            avgDelayMinutes: 0,
            impactedAirports: [matchedHub.hub],
            impactedFIRs: ['FAA US Hub Airspace'],
            primaryCorridors: ['US Domestic & Transatlantic'],
            recommendedAction: `Monitor ramp lightning/wind holds and departure spacing at ${matchedHub.hub}.`,
            notamCode: `NWS-${matchedHub.hub}`,
          },
        });
        nwsCount++;
        if (nwsCount >= 2) break;
      }
    } else if (nwsRes.status >= 500) {
      failedSources.add('NWS_HUBS');
    }
  } catch (err: unknown) {
    if (isScanCancelled(parentSignal, generation)) throwIfScanCancelled(parentSignal, generation, 'NWS feed');
    failedSources.add('NWS_HUBS');
    logErrorOnce('NWS_FEED_ERROR', `NWS live feed fetch notice: ${err instanceof Error ? err.message : String(err)}`);
  }
  throwIfScanCancelled(parentSignal, generation, 'post-NWS feed');

  // ------------------------------------------------------------------------
  // 7. Japan Meteorological Agency (JMA EqVol - Skip routine scheduled ashfall)
  // ------------------------------------------------------------------------
  try {
    const jmaRes = await fetch('https://www.data.jma.go.jp/developer/xml/feed/eqvol.xml', {
      headers: { 'User-Agent': browserUA },
      signal: composeAbortSignal(5000, parentSignal),
    });
    if (jmaRes.ok) {
      polledSources.add('JMA_EQVOL');
      const xml = await jmaRes.text();
      const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)];
      for (const entry of entries.slice(0, 8)) {
        const title = entry[1].match(/<title>(.*?)<\/title>/i)?.[1]?.trim() || '';
        const content = entry[1].match(/<content[^>]*>([\s\S]*?)<\/content>/i)?.[1]?.replace(/<[^>]+>/g, ' ').trim() || '';
        const updated = entry[1].match(/<updated>(.*?)<\/updated>/i)?.[1]?.trim();

        // Skip routine scheduled forecasts (定時)
        if (title.includes('定時')) continue;

        const isActiveEruptionOrTsunami =
          title.includes('噴火警報') ||
          title.includes('噴火速報') ||
          title.includes('津波警報') ||
          title.includes('大津波警報');

        if (isActiveEruptionOrTsunami) {
          const isVolcano = title.includes('噴火');
          const key = `JMA_EQVOL:${title.replace(/\s+/g, '_').slice(0, 30)}`;
          activeFeedKeys.add(key);
          candidates.push({
            sourceFeedKey: key,
            headline: `JMA Japan Emergency Bulletin: ${title}`,
            summary: `${content.slice(0, 260)} — Japan Civil Aviation Bureau (JCAB) evaluating Tokyo (HND/NRT) and regional runway/airspace safety.`,
            source: 'Japan Meteorological Agency (JMA)',
            sourceCategory: isVolcano ? 'VOLCANO_VAAC' : 'EARTHQUAKE_SEISMIC',
            skipGemini: true,
            publishedAt: updated,
          });
          break;
        }
      }
    } else if (jmaRes.status >= 500) {
      failedSources.add('JMA_EQVOL');
    }
  } catch (err: unknown) {
    if (isScanCancelled(parentSignal, generation)) throwIfScanCancelled(parentSignal, generation, 'JMA feed');
    failedSources.add('JMA_EQVOL');
    logErrorOnce('JMA_FEED_ERROR', `JMA live feed fetch notice: ${err instanceof Error ? err.message : String(err)}`);
  }
  throwIfScanCancelled(parentSignal, generation, 'post-JMA feed');

  // ------------------------------------------------------------------------
  // 8. Delta Weather Waivers (Disruption vs Operations Resumed Normalization)
  // ------------------------------------------------------------------------
  try {
    const deltaRes = await fetch('https://news.delta.com/tags/weather-waiver', {
      headers: { 'User-Agent': browserUA },
      signal: composeAbortSignal(6000, parentSignal),
    });
    if (deltaRes.ok) {
      polledSources.add('DELTA_WAIVER');
      const html = await deltaRes.text();
      // Extract recent article titles from Delta's weather-waiver tag page
      const headingMatches = [...html.matchAll(/<h[23][^>]*>\s*<a[^>]*>([\s\S]*?)<\/a>\s*<\/h[23]>/gi)];
      if (headingMatches.length > 0) {
        const latestHeading = headingMatches[0][1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        const dateMatch = html.match(/<time[^>]*datetime="([^"]+)"/i)?.[1];
        const ageMs = dateMatch ? Date.now() - Date.parse(dateMatch) : 0;
        const isRecent = !dateMatch || (!Number.isNaN(ageMs) && ageMs <= 5 * 24 * 60 * 60 * 1000);

        if (isRecent && latestHeading.length > 10) {
          if (isRecoveryOrNormalBulletin(latestHeading)) {
            recoverySignals.push({
              feedPrefix: 'DELTA_WAIVER',
              headline: latestHeading,
              source: 'Delta Air Lines Travel Operations',
            });
          } else if (!isNonDisruptionArticle(latestHeading)) {
            const key = `DELTA_WAIVER:ACTIVE`;
            activeFeedKeys.add(key);
            candidates.push({
              sourceFeedKey: key,
              headline: `Delta Weather Waiver Active: ${latestHeading}`,
              summary: `Delta Air Lines issued an active operational travel waiver: "${latestHeading}". Flexible rebooking and schedule adjustments in effect.`,
              source: 'Delta Air Lines Operations',
              sourceCategory: 'IATA_AIRLINE_OPS',
              skipGemini: true,
              publishedAt: dateMatch,
            });
          }
        }
      }
    } else if (deltaRes.status >= 500) {
      failedSources.add('DELTA_WAIVER');
    }
  } catch (err: unknown) {
    if (isScanCancelled(parentSignal, generation)) throwIfScanCancelled(parentSignal, generation, 'Delta waiver feed');
    failedSources.add('DELTA_WAIVER');
    logErrorOnce('DELTA_FEED_ERROR', `Delta waiver feed fetch notice: ${err instanceof Error ? err.message : String(err)}`);
  }
  throwIfScanCancelled(parentSignal, generation, 'post-Delta feed');

  // ------------------------------------------------------------------------
  // 9. ICAO/NOAA International SIGMETs (Volcanic Ash / Tropical Cyclones), Smithsonian VAAC & IATA
  // ------------------------------------------------------------------------
  const activeVolcanoNames = new Set<string>();
  try {
    const smRes = await fetch('https://volcano.si.edu/news/WeeklyVolcanoRSS.xml', {
      headers: { 'User-Agent': browserUA },
      signal: composeAbortSignal(4500, parentSignal),
    });
    if (smRes.ok) {
      polledSources.add('VOLCANO_SMITHSONIAN');
      const smXml = await smRes.text();
      const smTitles = [...smXml.matchAll(/<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/gi)];
      for (const m of smTitles) {
        const clean = decodeXmlEntities(m[1]).toLowerCase();
        const words = clean.split(/[\s,(]+/).filter((w) => w.length >= 4);
        for (const w of words) activeVolcanoNames.add(w);
      }
    } else if (smRes.status >= 500) {
      failedSources.add('VOLCANO_SMITHSONIAN');
    }
  } catch {
    if (isScanCancelled(parentSignal, generation)) throwIfScanCancelled(parentSignal, generation, 'Smithsonian feed');
    failedSources.add('VOLCANO_SMITHSONIAN');
  }
  throwIfScanCancelled(parentSignal, generation, 'post-Smithsonian feed');

  try {
    const isigRes = await fetch('https://aviationweather.gov/api/data/isigmet?format=json', {
      headers: { 'User-Agent': apiUA },
      signal: composeAbortSignal(5500, parentSignal),
    });
    if (isigRes.ok) {
      polledSources.add('ISIGMET_VAAC');
      const sigmets = (await isigRes.json()) as Array<{
        icaoId?: string;
        firId?: string;
        firName?: string;
        hazard?: string;
        qualifier?: string;
        base?: number;
        top?: number;
        validTimeFrom?: number;
        validTimeTo?: number;
        rawSigmet?: string;
      }>;

      const firToHubs: Record<string, string[]> = {
        WAAF: ['CGK', 'DPS', 'SIN'],
        WIIF: ['CGK', 'SIN', 'DPS'],
        RJTD: ['HND', 'NRT', 'KIX'],
        RJJJ: ['KIX', 'FUK', 'ICN'],
        BIRD: ['KEF', 'LHR'],
        PAZA: ['ANC', 'SEA'],
        KZAK: ['SFO', 'LAX', 'HNL'],
        RPHI: ['MNL', 'HKG', 'TPE'],
        NZZC: ['AKL', 'SYD'],
        YBBB: ['BNE', 'SYD', 'POM'],
        AYPY: ['POM', 'BNE'],
        LIRR: ['FCO', 'MXP'],
        SKED: ['BOG'],
        SEFG: ['BOG', 'LIM'],
        SPIM: ['LIM'],
        SCEL: ['SCL'],
        SCEZ: ['SCL'],
        MMEX: ['MEX'],
        MHCC: ['MEX', 'BOG'],
        MPZL: ['BOG'],
        SABE: ['EZE'],
        UHPP: ['ANC', 'NRT'],
      };

      const nowEpoch = Math.floor(Date.now() / 1000);
      const seenSigmetKeys = new Set<string>();

      for (const s of sigmets || []) {
        const haz = (s.hazard || '').toUpperCase();
        if (haz !== 'VA' && haz !== 'TC') continue;
        if (s.validTimeTo && s.validTimeTo < nowEpoch) continue;

        const fir = (s.firId || 'OCEANIC').toUpperCase();
        const qual = (s.qualifier || (haz === 'VA' ? 'VOLCANIC ASH' : 'TROPICAL CYCLONE')).trim();
        const key = `ISIGMET_VAAC:${haz}:${fir}:${qual.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 22)}`;
        if (seenSigmetKeys.has(key)) continue;
        seenSigmetKeys.add(key);
        activeFeedKeys.add(key);

        const hubs = firToHubs[fir] || ['SIN', 'HKG'];
        const flTop = s.top ? `SFC/FL${Math.round(s.top / 100)}` : 'Upper Airspace';
        const qualWords = qual.toLowerCase().split(/\s+/).filter((w) => w.length >= 4 && !['eruption', 'volcanic', 'mt'].includes(w));
        const crossVerifiedVolcano =
          haz === 'VA' && qualWords.some((w) => activeVolcanoNames.has(w));

        candidates.push({
          sourceFeedKey: key,
          headline:
            haz === 'VA'
              ? `ICAO Volcanic Ash SIGMET: ${qual} (${s.firName || fir})`
              : `ICAO Tropical Cyclone SIGMET: ${qual} (${s.firName || fir})`,
          summary: `Active International SIGMET for ${s.firName || fir} (${flTop}). Raw bulletin: "${(s.rawSigmet || '').replace(/\s+/g, ' ').slice(0, 220)}".`,
          source: 'NOAA / ICAO International SIGMET (VAAC)',
          sourceCategory: haz === 'VA' ? 'VOLCANO_VAAC' : 'METEOROLOGY',
          skipGemini: true,
          verificationStatus: crossVerifiedVolcano ? 'CROSS_VERIFIED' : 'OFFICIAL_PRIMARY',
          verifiedBy: crossVerifiedVolcano
            ? ['ICAO / NOAA International SIGMET', 'Smithsonian Global Volcanism Program']
            : ['ICAO / NOAA International SIGMET'],
          overrideEval: {
            severity: haz === 'VA' ? 'HIGH' : 'CRITICAL',
            priorityScore: haz === 'VA' ? (crossVerifiedVolcano ? 86 : 78) : 84,
            estimatedDelayedFlights: 0,
            estimatedCancelledFlights: 0,
            avgDelayMinutes: 0,
            impactedAirports: hubs,
            impactedFIRs: [s.firName || `${fir} FIR`],
            primaryCorridors: ['Asia-Pacific / Oceanic Volcanic Avoidance Corridors'],
            recommendedAction: `Avoid ${flTop} ash/storm sector in ${s.firName || fir} per ICAO SIGMET.`,
            notamCode: `SIGMET-${fir}-${haz}`,
          },
        });
        if (seenSigmetKeys.size >= 3) break;
      }
    } else if (isigRes.status >= 500) {
      failedSources.add('ISIGMET_VAAC');
    }
  } catch (err: unknown) {
    if (isScanCancelled(parentSignal, generation)) throwIfScanCancelled(parentSignal, generation, 'ISIGMET feed');
    failedSources.add('ISIGMET_VAAC');
    logErrorOnce('ISIGMET_FEED_ERROR', `ICAO SIGMET feed fetch notice: ${err instanceof Error ? err.message : String(err)}`);
  }
  throwIfScanCancelled(parentSignal, generation, 'post-ISIGMET feed');

  // IATA Operational Pressroom check (strict severe ops triggers only)
  try {
    const iataRes = await fetch('https://www.iata.org/en/pressroom/', {
      headers: { 'User-Agent': browserUA },
      signal: composeAbortSignal(4500, parentSignal),
    });
    if (iataRes.ok) {
      polledSources.add('IATA_ALERTS');
      const cleanBody = stripHtmlChrome(await iataRes.text());
      const lowerBody = cleanBody.toLowerCase();
      const triggerPhrase = [
        'volcanic ash advisory in effect',
        'ground stop in effect',
        'all flights suspended',
        'airspace closure',
      ].find((p) => lowerBody.includes(p));
      if (triggerPhrase && !isNonDisruptionArticle(cleanBody.slice(0, 600))) {
        const idx = lowerBody.indexOf(triggerPhrase);
        const key = `IATA_ALERTS:${triggerPhrase.replace(/\W+/g, '_')}`;
        activeFeedKeys.add(key);
        candidates.push({
          sourceFeedKey: key,
          headline: 'IATA Operational Advisories: Active Airspace Disruption',
          summary: cleanBody.slice(Math.max(0, idx - 60), Math.min(cleanBody.length, idx + 220)).trim(),
          source: 'IATA Operational Advisories',
          sourceCategory: 'IATA_AIRLINE_OPS',
          verificationStatus: 'OFFICIAL_PRIMARY',
          verifiedBy: ['IATA Operational Pressroom'],
        });
      }
    } else if (iataRes.status >= 500) {
      failedSources.add('IATA_ALERTS');
    }
  } catch {
    if (isScanCancelled(parentSignal, generation)) throwIfScanCancelled(parentSignal, generation, 'IATA feed');
    failedSources.add('IATA_ALERTS');
  }
  throwIfScanCancelled(parentSignal, generation, 'post-IATA feed');

  // ------------------------------------------------------------------------
  // 10. Live Global Breaking Aviation News Wire (STRICT >=2 Outlet Cross-Verification)
  // ------------------------------------------------------------------------
  const newsWireQueries = [
    {
      queryKey: 'ATC_GROUND_STOP',
      url: 'https://news.google.com/rss/search?q=(%22ground+stop%22+OR+%22flights+halted%22+OR+%22airspace+closed%22+OR+%22airspace+closure%22+OR+%22air+traffic+control%22+outage+OR+%22airport+closed%22+OR+%22flights+grounded%22)+(FAA+OR+airport+OR+flights+OR+airline)+when:1d&hl=en-US&gl=US&ceid=US:en',
    },
    {
      queryKey: 'GLOBAL_AIRSPACE_DISASTER',
      url: 'https://news.google.com/rss/search?q=(%22flights+suspended%22+OR+%22airlines+cancel%22+OR+%22airspace+shut%22+OR+%22ground+stop+lifted%22)+(airport+OR+earthquake+OR+typhoon+OR+hurricane+OR+missile+OR+volcano+OR+FAA)+when:1d&hl=en-US&gl=US&ceid=US:en',
    },
    {
      queryKey: 'AVIATION_STRIKES',
      url: 'https://news.google.com/rss/search?q=(%22national+strike%22+OR+%22airport+strike%22+OR+%22ATC+strike%22+OR+%22air+traffic+control+strike%22+OR+%22airline+strike%22+OR+%22pilot+strike%22+OR+%22aviation+strike%22+OR+%22cabin+crew+strike%22)+(flights+OR+airport+OR+airspace+OR+cancelled+OR+canceled+OR+halt+OR+grounded)+when:2d&hl=en-US&gl=US&ceid=US:en',
    },
    {
      queryKey: 'AIRPORT_SHUTDOWN_CANCELLATIONS',
      url: 'https://news.google.com/rss/search?q=(%22halt+commercial+flights%22+OR+%22halt+flights%22+OR+%22all+flights+canceled%22+OR+%22all+flights+cancelled%22+OR+%22most+flights+cancelled%22+OR+%22most+flights+canceled%22+OR+%22air+traffic+shutdown%22+OR+%22flight+shutdown%22)+(airport+OR+strike+OR+airspace+OR+controllers)+when:2d&hl=en-US&gl=US&ceid=US:en',
    },
  ];

  // ------------------------------------------------------------------------
  // 11. Sabre, Amadeus Altéa, Navitaire & SITA PSS / Airline IT Outage Monitor
  // ------------------------------------------------------------------------
  const pssItQueries = [
    {
      queryKey: 'PSS_GDS_OUTAGE',
      url: 'https://news.google.com/rss/search?q=(%22Sabre%22+OR+%22Amadeus%22+OR+%22Altea%22+OR+%22Alt%C3%A9a%22+OR+%22Navitaire%22+OR+%22SITA%22)+(airline+OR+airlines+OR+flights+OR+airport+OR+%22check-in%22)+(outage+OR+%22system+down%22+OR+%22IT+outage%22+OR+%22IT+woes%22+OR+manual+OR+delays)+when:3d&hl=en-US&gl=US&ceid=US:en',
    },
    {
      queryKey: 'AIRLINE_IT_SYSTEMS',
      url: 'https://news.google.com/rss/search?q=(%22system+outage%22+OR+%22IT+outage%22+OR+%22IT+woes%22+OR+%22computer+outage%22+OR+%22check-in+outage%22+OR+%22manual+check-in%22+OR+%22process+passengers+manually%22)+(airline+OR+airlines+OR+flights+OR+airport)+when:2d&hl=en-US&gl=US&ceid=US:en',
    },
  ];

  interface WireArticle {
    title: string;
    publisher: string;
    pubMs: number;
    clusterKey: string;
    category: IngestedNewsItem['sourceCategory'];
    feedPrefix: 'NEWS_WIRE' | 'PSS_IT_WIRE';
    publishers: Set<string>;
    airportsHint?: string[];
    isStrikeShutdown?: boolean;
    firHint?: string;
    corridorHint?: string;
  }

  const clusteredWire = new Map<string, WireArticle>();
  const nowWireMs = Date.now();
  const maxWireAgeMs = 24 * 60 * 60 * 1000;
  const maxPssAgeMs = 48 * 60 * 60 * 1000;

  await Promise.allSettled(
    [
      ...newsWireQueries.map((q) => ({ ...q, feedPrefix: 'NEWS_WIRE' as const })),
      ...pssItQueries.map((q) => ({ ...q, feedPrefix: 'PSS_IT_WIRE' as const })),
    ].map(async (nw) => {
      try {
        throwIfScanCancelled(parentSignal, generation, `wire ${nw.queryKey}`);
        const res = await fetch(nw.url, {
          headers: { 'User-Agent': browserUA },
          signal: composeAbortSignal(6000, parentSignal),
        });
        throwIfScanCancelled(parentSignal, generation, `wire post-fetch ${nw.queryKey}`);
        if (!res.ok) {
          if (res.status >= 500) failedSources.add(nw.feedPrefix);
          return;
        }
        polledSources.add(nw.feedPrefix);
        const xml = await res.text();
        throwIfScanCancelled(parentSignal, generation, `wire post-text ${nw.queryKey}`);
        const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];

        for (const it of items.slice(0, 15)) {
          const rawTitle = decodeXmlEntities(it[1].match(/<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/title>/i)?.[1]?.trim() || '');
          const publisher = decodeXmlEntities(it[1].match(/<source[^>]*>(.*?)<\/source>/i)?.[1]?.trim() || 'Breaking Aviation Wire');
          const pubDateStr = it[1].match(/<pubDate>(.*?)<\/pubDate>/i)?.[1]?.trim() || '';
          const pubMs = pubDateStr ? Date.parse(pubDateStr) : nowWireMs;

          if (!rawTitle || rawTitle.length < 15) continue;
          const isStrikeQuery =
            nw.queryKey === 'AVIATION_STRIKES' || nw.queryKey === 'AIRPORT_SHUTDOWN_CANCELLATIONS';
          const ageLimit = nw.feedPrefix === 'PSS_IT_WIRE' || isStrikeQuery ? maxPssAgeMs : maxWireAgeMs;
          if (!Number.isNaN(pubMs) && nowWireMs - pubMs > ageLimit) continue;

          let cleanTitle = rawTitle;
          if (publisher) {
            const pubBase = publisher.split(' - ')[0].trim();
            const exactSuffix = ` - ${publisher}`;
            if (cleanTitle.endsWith(exactSuffix)) {
              cleanTitle = cleanTitle.slice(0, -exactSuffix.length);
            } else if (pubBase && cleanTitle.includes(` - ${pubBase}`)) {
              const idx = cleanTitle.lastIndexOf(` - ${pubBase}`);
              if (idx > 20) cleanTitle = cleanTitle.slice(0, idx);
            } else {
              cleanTitle = cleanTitle.replace(/\s+-\s+[^-]+$/, '');
            }
          } else {
            cleanTitle = cleanTitle.replace(/\s+-\s+[^-]+$/, '');
          }
          cleanTitle = cleanTitle.trim();
          const lower = cleanTitle.toLowerCase();

          // Must explicitly concern aviation / flights / airspace / FAA / airports / airline IT
          const hasAviationContext =
            lower.includes('faa') ||
            lower.includes('flight') ||
            lower.includes('airport') ||
            lower.includes('airspace') ||
            lower.includes('airline') ||
            lower.includes('air traffic') ||
            lower.includes('ground stop') ||
            lower.includes('boarding') ||
            lower.includes('check-in') ||
            lower.includes('amadeus') ||
            lower.includes('altea') ||
            lower.includes('altéa') ||
            lower.includes('navitaire');
          if (!hasAviationContext) continue;

          // Strict anti-noise rejection for sports ("Buffalo Sabres"), cinema ("Ramayana Sita"), M&A PR, and old data breaches
          const pssNoiseMarkers = [
            'buffalo sabres',
            'sabre switch',
            'fencing',
            'ramayana',
            'sai pallavi',
            'acquires ',
            'acquisition',
            'to buy ',
            'deal targets',
            'come together to put ai',
            'appoints',
            'executive leadership',
            'data breach',
            'passenger data compromised',
            'unauthorized access to passenger',
            'notable improvement',
            'eu261 compensation',
            'compensation if your',
            'refund or new flight',
            'how to get there instead',
            'trains are running',
            'who\'s to blame',
            'airport armageddon',
            'metro, trams and buses',
          ];
          if (pssNoiseMarkers.some((m) => lower.includes(m))) continue;
          if (isNonDisruptionArticle(cleanTitle)) continue;

          // Exclude military airstrikes/missile hits from labor-strike queries so they aren't misclassified as union strikes
          if (isStrikeQuery && (lower.includes('kills ') || lower.includes('deadly ') || lower.includes('houthi') || lower.includes('missile') || lower.includes('iranian proxy'))) {
            continue;
          }

          // For PSS_IT_WIRE, enforce explicit operational IT/check-in/boarding disruption terms
          if (nw.feedPrefix === 'PSS_IT_WIRE') {
            const hasOpsOutageSignal =
              lower.includes('outage') ||
              lower.includes('system down') ||
              lower.includes('it woes') ||
              lower.includes('glitch') ||
              lower.includes('manual') ||
              lower.includes('check-in') ||
              lower.includes('boarding') ||
              lower.includes('grounded') ||
              lower.includes('delayed') ||
              lower.includes('halted');
            if (!hasOpsOutageSignal) continue;
          }

          const isRecovery = isRecoveryOrNormalBulletin(cleanTitle);
          if (isRecovery) {
            recoverySignals.push({
              feedPrefix: nw.feedPrefix,
              headline: cleanTitle,
              source: publisher,
            });
            continue;
          }

          // Cluster stories by major incident so multiple outlets merge into ONE cross-verified alert
          let clusterKey = '';
          let category: IngestedNewsItem['sourceCategory'] = 'NEWS_WIRE';
          let airportsHint: string[] | undefined;
          let isStrikeShutdown = false;
          let firHint: string | undefined;
          let corridorHint: string | undefined;

          const isExplicitNationwide =
            lower.includes('nationwide') ||
            lower.includes('national stop') ||
            lower.includes('all u.s.') ||
            lower.includes('all us ') ||
            lower.includes('across us') ||
            lower.includes('across u.s.') ||
            lower.includes('across the u.s.') ||
            lower.includes('across the country');

          const isLaborStrikeOrShutdown =
            (isStrikeQuery &&
              (lower.includes('strike') ||
                lower.includes('walkout') ||
                lower.includes('union') ||
                lower.includes('industrial action'))) ||
            lower.includes('national strike') ||
            lower.includes('airport strike') ||
            lower.includes('airline strike') ||
            lower.includes('atc strike') ||
            lower.includes('air traffic control strike') ||
            lower.includes('pilot strike') ||
            lower.includes('cabin crew strike') ||
            (lower.includes('strike') && (lower.includes('flight') || lower.includes('airport') || lower.includes('air traffic') || lower.includes('skeyes')));

          if (isLaborStrikeOrShutdown && nw.feedPrefix !== 'PSS_IT_WIRE') {
            category =
              lower.includes('air traffic') || lower.includes('controller') || lower.includes('skeyes') || lower.includes('dgac') || lower.includes('enav') || lower.includes('national strike')
                ? 'INFRASTRUCTURE'
                : 'IATA_AIRLINE_OPS';
            isStrikeShutdown =
              lower.includes('halt') ||
              lower.includes('all flights') ||
              lower.includes('most flights') ||
              lower.includes('no flights') ||
              lower.includes('shutdown') ||
              lower.includes('near-total') ||
              lower.includes('suspend') ||
              lower.includes('national strike') ||
              lower.includes('controllers');

            if (lower.includes('belgium') || lower.includes('belgian') || lower.includes('brussels') || lower.includes('charleroi') || lower.includes('skeyes')) {
              clusterKey = 'NEWS_WIRE:STRIKE_BE_BRU';
              airportsHint = ['BRU', 'CRL'];
              firHint = 'EBBU Brussels FIR / Eurocontrol';
              corridorHint = 'Western Europe & North Atlantic Trunk';
            } else if (lower.includes('france') || lower.includes('french') || lower.includes('paris') || lower.includes('dgac')) {
              clusterKey = 'NEWS_WIRE:STRIKE_FR_CDG';
              airportsHint = ['CDG', 'ORY'];
              firHint = 'LFFF Paris FIR / Eurocontrol';
              corridorHint = 'Western Europe & Mediterranean Overflight';
            } else if (lower.includes('germany') || lower.includes('german') || lower.includes('lufthansa') || lower.includes('frankfurt') || lower.includes('verdi')) {
              clusterKey = 'NEWS_WIRE:STRIKE_DE_FRA';
              airportsHint = ['FRA', 'MUC', 'BER'];
              firHint = 'EDGG Langen / EDMM Munich FIR';
              corridorHint = 'Central Europe Hub Network';
            } else if (lower.includes('italy') || lower.includes('italian') || lower.includes('rome') || lower.includes('milan') || lower.includes('enav')) {
              clusterKey = 'NEWS_WIRE:STRIKE_IT_FCO';
              airportsHint = ['FCO', 'MXP', 'LIN'];
              firHint = 'LIRR Rome / LIMM Milan FIR';
              corridorHint = 'Southern Europe & Mediterranean Trunk';
            } else if (lower.includes('spain') || lower.includes('spanish') || lower.includes('madrid') || lower.includes('barcelona')) {
              clusterKey = 'NEWS_WIRE:STRIKE_ES_MAD';
              airportsHint = ['MAD', 'BCN'];
              firHint = 'LECM Madrid / LECB Barcelona FIR';
              corridorHint = 'Iberian & Transatlantic Corridors';
            } else if (lower.includes('heathrow') || lower.includes('gatwick') || lower.includes('uk ') || lower.includes('britain') || lower.includes('glasgow')) {
              clusterKey = 'NEWS_WIRE:STRIKE_UK_HUBS';
              const detected = extractIataCodesFromText(cleanTitle);
              airportsHint = detected.length > 0 ? detected : ['LHR', 'LGW'];
              firHint = 'EGTT London / EGPX Scottish FIR';
              corridorHint = 'UK & North Atlantic Trunk';
            } else if (lower.includes('portugal') || lower.includes('lisbon')) {
              clusterKey = 'NEWS_WIRE:STRIKE_PT_LIS';
              airportsHint = ['LIS'];
              firHint = 'LPPC Lisbon FIR';
              corridorHint = 'Iberian & Atlantic Corridors';
            } else if (lower.includes('greece') || lower.includes('athens')) {
              clusterKey = 'NEWS_WIRE:STRIKE_GR_ATH';
              airportsHint = ['ATH'];
              firHint = 'LGGG Athens FIR';
              corridorHint = 'Eastern Mediterranean Corridors';
            } else if (lower.includes('netherlands') || lower.includes('dutch') || lower.includes('schiphol') || lower.includes('amsterdam')) {
              clusterKey = 'NEWS_WIRE:STRIKE_NL_AMS';
              airportsHint = ['AMS'];
              firHint = 'EHAA Amsterdam FIR';
              corridorHint = 'Western Europe Hub Network';
            } else {
              const detected = extractIataCodesFromText(cleanTitle);
              if (detected.length > 0) {
                airportsHint = detected;
                clusterKey = `NEWS_WIRE:STRIKE_${detected[0]}`;
              } else {
                const strikeWords = lower
                  .replace(/[^a-z0-9\s]/g, ' ')
                  .split(/\s+/)
                  .filter((w) => w.length > 3 && !['strike', 'national', 'airport', 'flights', 'flight', 'canceled', 'cancelled', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].includes(w))
                  .slice(0, 3)
                  .join('_')
                  .toUpperCase();
                clusterKey = `NEWS_WIRE:STRIKE_${strikeWords || 'AVIATION'}`;
              }
            }
          } else if (
            isExplicitNationwide &&
            (lower.includes('ground stop') || lower.includes('halted') || lower.includes('grounded') || lower.includes('faa') || lower.includes('outage')) &&
            !lower.includes('belgium') &&
            !lower.includes('brussels')
          ) {
            clusterKey = 'NEWS_WIRE:US_NATIONWIDE_GROUND_STOP';
            category = 'INFRASTRUCTURE';
          } else if (nw.feedPrefix === 'PSS_IT_WIRE') {
            category = 'INFRASTRUCTURE';
            if (lower.includes('southwest')) {
              clusterKey = 'PSS_IT_WIRE:SOUTHWEST_ALTEA_PSS';
              airportsHint = ['DAL', 'MDW', 'DEN', 'BWI', 'LAS'];
            } else if (lower.includes('sabre')) {
              clusterKey = 'PSS_IT_WIRE:SABRE_PSS_OUTAGE';
              airportsHint = ['DFW', 'ORD', 'MIA', 'ATL'];
            } else if (lower.includes('amadeus') || lower.includes('altea') || lower.includes('altéa')) {
              clusterKey = 'PSS_IT_WIRE:AMADEUS_ALTEA_OUTAGE';
              airportsHint = ['LHR', 'FRA', 'SIN', 'HND'];
            } else if (lower.includes('navitaire')) {
              clusterKey = 'PSS_IT_WIRE:NAVITAIRE_OUTAGE';
              airportsHint = ['MNL', 'STN', 'FCO'];
            } else if (lower.includes('sita')) {
              clusterKey = 'PSS_IT_WIRE:SITA_DCS_OUTAGE';
              airportsHint = ['LHR', 'FRA', 'DXB', 'ORD'];
            } else if (lower.includes('delta')) {
              clusterKey = 'PSS_IT_WIRE:DELTA_IT_OUTAGE';
              airportsHint = ['ATL', 'MSP', 'DTW', 'JFK'];
            } else if (lower.includes('united')) {
              clusterKey = 'PSS_IT_WIRE:UNITED_IT_OUTAGE';
              airportsHint = ['ORD', 'EWR', 'IAH', 'DEN', 'SFO'];
            } else if (lower.includes('american')) {
              clusterKey = 'PSS_IT_WIRE:AMERICAN_IT_OUTAGE';
              airportsHint = ['DFW', 'CLT', 'MIA', 'ORD', 'PHX'];
            } else {
              const pssWords = lower
                .replace(/[^a-z0-9\s]/g, ' ')
                .split(/\s+/)
                .filter((w) => w.length > 3 && !['system', 'outage', 'airline', 'airlines', 'says', 'after'].includes(w))
                .slice(0, 3)
                .join('_')
                .toUpperCase();
              clusterKey = `PSS_IT_WIRE:${pssWords || 'AIRLINE_IT'}`;
            }
          } else if (
            (lower.includes('air traffic control') || lower.includes('ground stop') || lower.includes('flights grounded')) &&
            (lower.includes('midwest') || lower.includes('minnesota') || extractIataCodesFromText(cleanTitle).length > 0)
          ) {
            const codes = extractIataCodesFromText(cleanTitle);
            airportsHint = codes.length > 0 ? codes : ['MSP', 'ORD', 'MDW', 'DTW'];
            category = 'INFRASTRUCTURE';
            const regionTag = lower.includes('midwest') || lower.includes('minnesota') ? 'MIDWEST_ATC' : airportsHint.slice(0, 2).join('_');
            clusterKey = `NEWS_WIRE:REGIONAL_ATC_${regionTag}`;
          } else if (lower.includes('volcan') || lower.includes('ash')) {
            clusterKey = `NEWS_WIRE:ASH_${cleanTitle.replace(/[^a-z0-9]/gi, '').slice(0, 18).toUpperCase()}`;
            category = 'VOLCANO_VAAC';
          } else if (lower.includes('airspace closed') || lower.includes('airspace shut') || lower.includes('missile') || lower.includes('airspace closure')) {
            const codes = extractIataCodesFromText(cleanTitle).join('_') || cleanTitle.slice(0, 20).replace(/\W+/g, '_').toUpperCase();
            clusterKey = `NEWS_WIRE:AIRSPACE_${codes}`;
            category = 'NOTAM';
          } else {
            const words = cleanTitle
              .toLowerCase()
              .replace(/[^a-z0-9\s]/g, ' ')
              .split(/\s+/)
              .filter((w) => w.length > 3 && !['flights', 'flight', 'airline', 'airlines', 'airport', 'airports', 'updates', 'breaking', 'after'].includes(w))
              .slice(0, 4)
              .join('_')
              .toUpperCase();
            if (!words) continue;
            clusterKey = `NEWS_WIRE:${nw.queryKey}:${words}`;
            const detectedHubs = extractIataCodesFromText(cleanTitle);
            if (detectedHubs.length > 0) airportsHint = detectedHubs;
          }

          const existing = clusteredWire.get(clusterKey);
          if (!existing) {
            clusteredWire.set(clusterKey, {
              title: cleanTitle,
              publisher,
              pubMs,
              clusterKey,
              category,
              feedPrefix: nw.feedPrefix,
              publishers: new Set([publisher]),
              airportsHint,
              isStrikeShutdown,
              firHint,
              corridorHint,
            });
          } else {
            existing.publishers.add(publisher);
            const isExistingTopTier = /^(AP News|Reuters|CNN|NPR|POLITICO\.eu|Anadolu Ajansı|Simple Flying|AeroTime|EU Today|Luxembourg Times|BBC|New York Post)$/i.test(existing.publisher);
            const isNewTopTier = /^(AP News|Reuters|CNN|NPR|POLITICO\.eu|Anadolu Ajansı|Simple Flying|AeroTime|EU Today|Luxembourg Times|BBC|New York Post)$/i.test(publisher);
            if (isNewTopTier && !isExistingTopTier) {
              existing.title = cleanTitle;
              existing.publisher = publisher;
            }
            if (pubMs > existing.pubMs) existing.pubMs = pubMs;
            if (!existing.airportsHint && airportsHint) existing.airportsHint = airportsHint;
            if (isStrikeShutdown) existing.isStrikeShutdown = true;
            if (!existing.firHint && firHint) existing.firHint = firHint;
            if (!existing.corridorHint && corridorHint) existing.corridorHint = corridorHint;
          }
        }
      } catch (err: unknown) {
        if (isScanCancelled(parentSignal, generation)) {
          return;
        }
        failedSources.add(nw.feedPrefix);
        logErrorOnce(`${nw.feedPrefix}_ERR`, `Aviation wire fetch notice: ${err instanceof Error ? err.message : String(err)}`);
      }
    })
  );

  throwIfScanCancelled(parentSignal, generation, 'post-wire Promise.allSettled');

  // Deduplicate identical headlines between PSS_IT_WIRE and NEWS_WIRE (preferring PSS_IT_WIRE for airline IT outages)
  const pssTitles = new Set(
    Array.from(clusteredWire.values())
      .filter((w) => w.feedPrefix === 'PSS_IT_WIRE')
      .map((w) => w.title.toLowerCase().slice(0, 48))
  );

  // STRICT CROSS-VERIFICATION GATE BEFORE INJECTION:
  // A breaking news or PSS IT cluster MUST be confirmed by >= 2 independent publishers OR corroborate active official telemetry!
  const sortedWire = Array.from(clusteredWire.values())
    .filter((w) => !(w.feedPrefix === 'NEWS_WIRE' && pssTitles.has(w.title.toLowerCase().slice(0, 48))))
    .sort((a, b) => b.publishers.size - a.publishers.size || b.pubMs - a.pubMs)
    .slice(0, 10);

  for (const wire of sortedWire) {
    throwIfScanCancelled(parentSignal, generation, 'wire cluster loop');
    const corroboratesFaaNational =
      wire.clusterKey === 'NEWS_WIRE:US_NATIONWIDE_GROUND_STOP' &&
      Array.from(activeFeedKeys).some((k) => k.startsWith('FAA_NAS:NATIONAL_STOP'));

    const wireHubs = new Set(wire.airportsHint || extractIataCodesFromText(wire.title));
    const corroboratingOfficial = candidates.find((c) => {
      if (c.sourceFeedKey.startsWith('NEWS_WIRE:') || c.sourceFeedKey.startsWith('PSS_IT_WIRE:')) return false;
      const officialHubs = c.overrideEval?.impactedAirports || extractIataCodesFromText(`${c.headline} ${c.summary}`);
      return officialHubs.some((h) => wireHubs.has(h));
    });

    const isCrossVerifiedByOutlets = wire.publishers.size >= 2;
    const isCrossVerifiedByOfficial = Boolean(corroboratesFaaNational || corroboratingOfficial);
    if (!isCrossVerifiedByOutlets && !isCrossVerifiedByOfficial) {
      // Drop single-source unverified news rumors!
      continue;
    }

    activeFeedKeys.add(wire.clusterKey);
    const outlets = Array.from(wire.publishers).slice(0, 5);
    const outletsList = outlets.join(', ');
    const pssNote =
      wire.feedPrefix === 'PSS_IT_WIRE' && wire.clusterKey.includes('SOUTHWEST')
        ? ' [Amadeus Altéa / Carrier PSS]'
        : '';

    candidates.push({
      sourceFeedKey: wire.clusterKey,
      headline: `${wire.title}${pssNote}`,
      summary: `Cross-verified across ${wire.publishers.size} independent source${wire.publishers.size > 1 ? 's' : ''} (${outletsList})${corroboratesFaaNational ? ' + Official FAA ATCSCC Telemetry' : corroboratingOfficial ? ` + ${corroboratingOfficial.source}` : ''}. Operational hub delays, check-in/DCS status, and cancellation volume continuously reconciled against FlightAware.`,
      source:
        wire.feedPrefix === 'PSS_IT_WIRE'
          ? `Airline PSS / IT Monitor (${outletsList})`
          : `Global Aviation News Wire (${outletsList})`,
      sourceCategory: wire.category,
      skipGemini: true,
      publishedAt: new Date(wire.pubMs).toISOString(),
      verificationStatus: isCrossVerifiedByOfficial ? 'CROSS_VERIFIED' : 'MULTI_WIRE_CONFIRMED',
      verifiedBy: corroboratesFaaNational
        ? ['FAA ATCSCC Official XML', ...outlets]
        : corroboratingOfficial
        ? [corroboratingOfficial.source, ...outlets]
        : outlets,
      overrideEval: wire.airportsHint
        ? wire.feedPrefix === 'PSS_IT_WIRE'
          ? {
              impactedAirports: wire.airportsHint,
              severity: 'HIGH',
              priorityScore: 76,
              impactedFIRs: ['Airline PSS / DCS Check-In & Reservation Systems'],
              primaryCorridors: ['North America & Global Carrier Network'],
              recommendedAction:
                'Monitor Sabre/Amadeus Altéa PSS check-in & DCS recovery, prepare manual boarding loadsheets, and protect misconnecting banks.',
              notamCode: `PSS-IT-${wire.clusterKey.split(':')[1]?.slice(0, 8) || 'OPS'}`,
            }
          : wire.clusterKey.startsWith('NEWS_WIRE:STRIKE_')
            ? {
                impactedAirports: wire.airportsHint,
                severity: wire.isStrikeShutdown ? 'CRITICAL' : 'HIGH',
                priorityScore: wire.isStrikeShutdown ? 91 : 80,
                avgDelayMinutes: 0,
                impactedFIRs: [wire.firHint || 'Regional ATC / Airport Operations FIR'],
                primaryCorridors: [wire.corridorHint || 'Regional & International Commercial Corridors'],
                recommendedAction: `Rebook/reroute passengers away from ${wire.airportsHint.join(', ')} due to industrial strike action; monitor Eurocontrol/ANSP NOTAMs and carrier travel waivers.`,
                notamCode: `STRIKE-${wire.airportsHint[0] || 'OPS'}`,
              }
            : {
                impactedAirports: wire.airportsHint,
                severity: 'HIGH',
                priorityScore: 78,
                impactedFIRs: [wire.firHint || 'Regional ARTCC / FAA Airspace Control'],
                primaryCorridors: [wire.corridorHint || 'North America Regional Trunk Network'],
                recommendedAction:
                  `Monitor FAA ATCSCC flow updates and ground-stop releases across impacted hubs (${wire.airportsHint.join(', ')}).`,
                notamCode: `WIRE-ATC-${wire.airportsHint[0] || 'REG'}`,
              }
        : undefined,
    });
  }

  return { polledSources, failedSources, activeFeedKeys, recoverySignals, candidates };
}

function getSourceAuthorityRank(sourceFeedKey?: string): number {
  if (!sourceFeedKey) return 5;
  if (
    sourceFeedKey.startsWith('FAA_NAS:') ||
    sourceFeedKey.startsWith('USGS:') ||
    sourceFeedKey.startsWith('ISIGMET_VAAC:') ||
    sourceFeedKey.startsWith('HKO_WARNINGS:') ||
    sourceFeedKey.startsWith('NOAA_NHC_') ||
    sourceFeedKey.startsWith('NWS_HUBS:') ||
    sourceFeedKey.startsWith('JMA_EQVOL:') ||
    sourceFeedKey.startsWith('IATA_ALERTS:')
  ) {
    return 1;
  }
  if (sourceFeedKey.startsWith('GDACS:') || sourceFeedKey.startsWith('DELTA_WAIVER:')) {
    return 2;
  }
  if (sourceFeedKey.startsWith('PSS_IT_WIRE:')) {
    return 3;
  }
  if (sourceFeedKey.startsWith('NEWS_WIRE:')) {
    return 4;
  }
  return 5;
}

function getIncidentCorrelationKey(params: {
  sourceFeedKey?: string;
  sourceCategory: IngestedNewsItem['sourceCategory'];
  headline: string;
  impactedAirports: string[];
}): string | null {
  const key = params.sourceFeedKey || '';
  const lower = params.headline.toLowerCase();
  const hubs = Array.from(new Set(params.impactedAirports.map((a) => a.toUpperCase()))).sort();

  // 1. US Nationwide Ground Stop
  if (
    key.startsWith('FAA_NAS:NATIONAL_STOP') ||
    key === 'NEWS_WIRE:US_NATIONWIDE_GROUND_STOP'
  ) {
    return 'CORR:US_NATIONAL_STOP';
  }

  // 2. Same-region Seismic / Tsunami
  if (
    params.sourceCategory === 'EARTHQUAKE_SEISMIC' ||
    key.startsWith('USGS:') ||
    key.startsWith('GDACS:EQ:') ||
    key.startsWith('GDACS:TS:')
  ) {
    const hubTag = hubs.length > 0 ? hubs.slice(0, 4).join('_') : 'GLOBAL_SEISMIC';
    return `CORR:SEISMIC:${hubTag}`;
  }

  // 3. Same-hazard Volcanic Ash
  if (
    params.sourceCategory === 'VOLCANO_VAAC' ||
    key.startsWith('ISIGMET_VAAC:VA:') ||
    key.startsWith('GDACS:VO:') ||
    key.startsWith('NEWS_WIRE:ASH_')
  ) {
    const hubTag = hubs.length > 0 ? hubs.slice(0, 4).join('_') : 'GLOBAL_VAAC';
    return `CORR:VOLCANO:${hubTag}`;
  }

  // 4. Named Tropical Cyclone / Storm
  if (
    params.sourceCategory === 'METEOROLOGY' &&
    (key.startsWith('HKO_WARNINGS:') ||
      key.startsWith('GDACS:TC:') ||
      key.startsWith('NOAA_NHC_') ||
      key.startsWith('ISIGMET_VAAC:TC:') ||
      lower.includes('hurricane') ||
      lower.includes('typhoon') ||
      lower.includes('cyclone'))
  ) {
    const stormNameMatch = params.headline.match(
      /\b(?:hurricane|typhoon|super typhoon|tropical storm|cyclone)\s+([a-z]{3,16})/i
    );
    const stormTag = stormNameMatch
      ? stormNameMatch[1].toUpperCase()
      : hubs.length > 0
      ? hubs.slice(0, 3).join('_')
      : null;
    if (stormTag && !['WARNING', 'SIGNAL', 'SIGMET', 'ALERT', 'BULLETIN', 'SYSTEM'].includes(stormTag)) {
      return `CORR:CYCLONE:${stormTag}`;
    }
    if (hubs.length > 0) {
      return `CORR:CYCLONE_HUB:${hubs.slice(0, 3).join('_')}`;
    }
  }

  // 5. Same-hub Ground Stop / Airport Closure across FAA + News Wire
  if (
    key.startsWith('FAA_NAS:GS:') ||
    key.startsWith('FAA_NAS:CLSD:') ||
    (key.startsWith('NEWS_WIRE:') &&
      (lower.includes('ground stop') ||
        lower.includes('airport closed') ||
        lower.includes('airport closure') ||
        lower.includes('flights grounded') ||
        lower.includes('air traffic control')))
  ) {
    if (hubs.length === 1) {
      return `CORR:HUB_OPS:${hubs[0]}`;
    }
  }

  return null;
}

// Tracked background polling, FlightAware Telemetry Cross-Verification, & Non-Destructive Auto-Resolution

async function processLiveFeedScan(
  signal?: AbortSignal,
  context?: {
    generation?: number;
    outboundRequestFn?: typeof safeOutboundHttpsRequest;
    geminiGenerateContentFn?: GeminiGenerateContentFn;
  }
): Promise<{
  newlyAdded: IngestedNewsItem[];
  updatedCount: number;
  autoResolvedCount: number;
  scannedSources: string[];
  degradedFeeds?: string[];
}> {
  const generation = context?.generation ?? scanGeneration;
  const outboundRequestFn = context?.outboundRequestFn ?? safeOutboundHttpsRequest;
  const geminiGenerateContentFn = context?.geminiGenerateContentFn;
  throwIfScanCancelled(signal, generation, 'processLiveFeedScan entry');

  const scan = await pollLiveAviationFeeds(signal, generation);
  throwIfScanCancelled(signal, generation, 'after pollLiveAviationFeeds');

  const newlyAdded: IngestedNewsItem[] = [];
  let updatedCount = 0;
  let autoResolvedCount = 0;

  // Fetch global/US FlightAware snapshot once per scan if any candidate needs it
  const hasAnyCandidates = scan.candidates.length > 0;
  const globalFa = hasAnyCandidates ? await fetchFlightAwareStats('GLOBAL', signal, generation) : null;
  throwIfScanCancelled(signal, generation, 'after global FlightAware');

  // Pre-correlate same-scan candidates referring to the same real-world event into one incident
  interface PreparedCandidate {
    candidate: LiveFeedCandidate;
    baseEval: NewsEvaluationResult;
    correlationKey: string | null;
    corroboratingKeys: Set<string>;
    authorityRank: number;
  }

  const preparedList: PreparedCandidate[] = scan.candidates
    .map((candidate) => {
      const baseEval = evaluateWithHeuristics(candidate.headline, candidate.summary, candidate.sourceCategory);
      const mergedAirports = candidate.overrideEval?.impactedAirports || baseEval.impactedAirports;
      const correlationKey = getIncidentCorrelationKey({
        sourceFeedKey: candidate.sourceFeedKey,
        sourceCategory: candidate.sourceCategory,
        headline: candidate.headline,
        impactedAirports: mergedAirports,
      });
      const corroboratingKeys = new Set<string>([
        candidate.sourceFeedKey,
        ...(candidate.corroboratingKeys || []),
      ]);
      return {
        candidate,
        baseEval,
        correlationKey,
        corroboratingKeys,
        authorityRank: getSourceAuthorityRank(candidate.sourceFeedKey),
      };
    })
    .sort((a, b) => a.authorityRank - b.authorityRank);

  const severityOrderRank: Record<AlertSeverity, number> = {
    LOW: 1,
    MEDIUM: 2,
    HIGH: 3,
    CRITICAL: 4,
  };

  const correlatedGroups: PreparedCandidate[] = [];
  const groupByCorrKey = new Map<string, PreparedCandidate>();

  for (const entry of preparedList) {
    if (!entry.correlationKey) {
      correlatedGroups.push(entry);
      continue;
    }

    const primary = groupByCorrKey.get(entry.correlationKey);
    if (!primary) {
      groupByCorrKey.set(entry.correlationKey, entry);
      correlatedGroups.push(entry);
      continue;
    }

    // Corroborate & merge secondary feed report into the primary incident card
    for (const k of entry.corroboratingKeys) {
      primary.corroboratingKeys.add(k);
    }

    const mergedVerifiedBy = new Set<string>([
      ...(primary.candidate.verifiedBy || [primary.candidate.source]),
      ...(entry.candidate.verifiedBy || [entry.candidate.source]),
    ]);
    primary.candidate.verifiedBy = Array.from(mergedVerifiedBy);

    if (mergedVerifiedBy.size >= 2 || primary.corroboratingKeys.size >= 2) {
      primary.candidate.verificationStatus = 'CROSS_VERIFIED';
    }

    const pAirports = primary.candidate.overrideEval?.impactedAirports || primary.baseEval.impactedAirports;
    const eAirports = entry.candidate.overrideEval?.impactedAirports || entry.baseEval.impactedAirports;
    const combinedAirports = Array.from(new Set([...pAirports, ...eAirports]));

    const pSev = primary.candidate.overrideEval?.severity || primary.baseEval.severity;
    const eSev = entry.candidate.overrideEval?.severity || entry.baseEval.severity;
    const highestSeverity = severityOrderRank[eSev] > severityOrderRank[pSev] ? eSev : pSev;

    const pScore = primary.candidate.overrideEval?.priorityScore ?? primary.baseEval.priorityScore;
    const eScore = entry.candidate.overrideEval?.priorityScore ?? entry.baseEval.priorityScore;

    primary.candidate.overrideEval = {
      ...primary.baseEval,
      ...(primary.candidate.overrideEval || {}),
      impactedAirports: combinedAirports,
      severity: highestSeverity,
      priorityScore: Math.max(pScore, eScore),
      estimatedDelayedFlights: Math.max(
        primary.candidate.overrideEval?.estimatedDelayedFlights ?? 0,
        entry.candidate.overrideEval?.estimatedDelayedFlights ?? 0
      ),
      estimatedCancelledFlights: Math.max(
        primary.candidate.overrideEval?.estimatedCancelledFlights ?? 0,
        entry.candidate.overrideEval?.estimatedCancelledFlights ?? 0
      ),
    };

    if (!primary.candidate.summary.includes(entry.candidate.source)) {
      primary.candidate.summary = `${primary.candidate.summary} Corroborated by ${entry.candidate.source}: ${entry.candidate.headline}.`;
    }
  }

  // Step 1: Cross-Verify + Enrich with Live FlightAware Numbers + Ingest/Update
  for (const group of correlatedGroups) {
    throwIfScanCancelled(signal, generation, 'candidate loop');
    const candidate = group.candidate;
    const baseEval = group.baseEval;
    const mergedOverride: Partial<NewsEvaluationResult> = {
      ...baseEval,
      ...(candidate.overrideEval || {}),
    };

    const verifiedSet = new Set<string>(candidate.verifiedBy || [candidate.source]);
    let verificationStatus: IngestedNewsItem['verificationStatus'] =
      candidate.verificationStatus || 'OFFICIAL_PRIMARY';
    let telemetrySource: IngestedNewsItem['telemetrySource'] = 'ESTIMATED';

    // Pull REAL observed FlightAware delay & cancellation numbers for impacted hubs or US/Global
    const isNationalUs =
      candidate.sourceFeedKey.startsWith('FAA_NAS:NATIONAL_STOP') ||
      candidate.sourceFeedKey === 'NEWS_WIRE:US_NATIONWIDE_GROUND_STOP';

    const reportedCounts = extractReportedFlightCounts(`${candidate.headline} ${candidate.summary}`);
    const airports = mergedOverride.impactedAirports || [];

    if (isNationalUs && globalFa && (globalFa.usDelayed !== undefined || globalFa.delayed > 0)) {
      const observedDelays = globalFa.usDelayed ?? globalFa.delayed;
      const observedCancels = globalFa.usCancelled ?? globalFa.cancelled;
      mergedOverride.estimatedDelayedFlights = Math.max(observedDelays, reportedCounts.delayed || 0);
      mergedOverride.estimatedCancelledFlights = Math.max(observedCancels, reportedCounts.cancelled || 0);
      telemetrySource = 'FLIGHTAWARE_LIVE';
      verifiedSet.add(`FlightAware US Live (${observedDelays.toLocaleString()} delayed, ${observedCancels.toLocaleString()} cancelled)`);
      verificationStatus = 'CROSS_VERIFIED';
    } else if (airports.length > 0) {
      let sumDelays = 0;
      let sumCancels = 0;
      let faHits = 0;
      const targetHubs = airports.slice(0, 3);
      const faResults = await Promise.all(targetHubs.map((ap) => fetchFlightAwareStats(ap, signal, generation)));
      throwIfScanCancelled(signal, generation, 'after hub FlightAware');
      for (const fa of faResults) {
        if (fa && (fa.delayed > 0 || fa.cancelled > 0)) {
          sumDelays += fa.delayed;
          sumCancels += fa.cancelled;
          faHits++;
        }
      }
      if (faHits > 0) {
        mergedOverride.estimatedDelayedFlights = Math.max(sumDelays, reportedCounts.delayed || 0);
        mergedOverride.estimatedCancelledFlights = Math.max(sumCancels, reportedCounts.cancelled || 0);
        telemetrySource = 'FLIGHTAWARE_LIVE';
        verifiedSet.add(`FlightAware Live (${targetHubs.join('/')}: ${sumDelays.toLocaleString()} delayed, ${sumCancels.toLocaleString()} cancelled)`);
        if (verificationStatus === 'OFFICIAL_PRIMARY' || verificationStatus === 'MULTI_WIRE_CONFIRMED') {
          verificationStatus = 'CROSS_VERIFIED';
        }
      } else if (reportedCounts.delayed !== undefined || reportedCounts.cancelled !== undefined) {
        mergedOverride.estimatedDelayedFlights = reportedCounts.delayed ?? mergedOverride.estimatedDelayedFlights;
        mergedOverride.estimatedCancelledFlights = reportedCounts.cancelled ?? mergedOverride.estimatedCancelledFlights;
        telemetrySource = 'HEADLINE_REPORTED';
      }
    } else if (reportedCounts.delayed !== undefined || reportedCounts.cancelled !== undefined) {
      mergedOverride.estimatedDelayedFlights = reportedCounts.delayed ?? mergedOverride.estimatedDelayedFlights;
      mergedOverride.estimatedCancelledFlights = reportedCounts.cancelled ?? mergedOverride.estimatedCancelledFlights;
      telemetrySource = 'HEADLINE_REPORTED';
    }

    const evaluated = await evaluateIncomingNews(
      candidate.headline,
      candidate.summary,
      candidate.source,
      candidate.sourceCategory,
      {
        sourceFeedKey: candidate.sourceFeedKey,
        overrideEval: mergedOverride,
        skipGemini: candidate.skipGemini,
        publishedAt: candidate.publishedAt,
        verificationStatus,
        verifiedBy: Array.from(verifiedSet),
        telemetrySource,
        signal,
        generation,
        outboundRequestFn,
        geminiGenerateContentFn,
      }
    );

    evaluated.corroboratingFeedKeys = Array.from(group.corroboratingKeys);

    throwIfScanCancelled(signal, generation, 'before candidate commit');

    // Match existing active incident by feed key, corroborating key, or event correlation key
    const allGroupKeys = group.corroboratingKeys;
    const existingActiveIndex = newsItems.findIndex((n) => {
      if (n.status !== 'ACTIVE') return false;
      if (n.sourceFeedKey && allGroupKeys.has(n.sourceFeedKey)) return true;
      if (n.corroboratingFeedKeys?.some((k) => allGroupKeys.has(k))) return true;
      if (group.correlationKey && !n.isManualEntry) {
        const existingCorrKey = getIncidentCorrelationKey({
          sourceFeedKey: n.sourceFeedKey,
          sourceCategory: n.sourceCategory,
          headline: n.headline,
          impactedAirports: n.impactedAirports || [],
        });
        if (existingCorrKey && existingCorrKey === group.correlationKey) return true;
      }
      return false;
    });

    if (existingActiveIndex !== -1) {
      const existing = newsItems[existingActiveIndex];
      const nowIso = new Date().toISOString();
      const mergedCorrobKeys = Array.from(
        new Set([...(existing.corroboratingFeedKeys || []), ...Array.from(allGroupKeys)])
      );
      const mergedVerified = Array.from(
        new Set([...(existing.verifiedBy || []), ...(evaluated.verifiedBy || [])])
      );
      const countsChanged =
        existing.estimatedDelayedFlights !== evaluated.estimatedDelayedFlights ||
        existing.estimatedCancelledFlights !== evaluated.estimatedCancelledFlights;
      const newSourcesAdded =
        mergedVerified.length > (existing.verifiedBy?.length || 0) ||
        mergedCorrobKeys.length > (existing.corroboratingFeedKeys?.length || 0);
      const airportsChanged =
        evaluated.impactedAirports.some((ap) => !existing.impactedAirports.includes(ap));

      const effectiveVerificationStatus: IngestedNewsItem['verificationStatus'] =
        existing.verificationStatus === 'CROSS_VERIFIED' ||
        evaluated.verificationStatus === 'CROSS_VERIFIED' ||
        mergedCorrobKeys.length >= 2
          ? 'CROSS_VERIFIED'
          : evaluated.verificationStatus || existing.verificationStatus;

      if (existing.severity !== evaluated.severity) {
        // Severity escalated OR de-escalated (including falling below High/Critical wallboard threshold)
        const updatedItem: IngestedNewsItem = {
          ...evaluated,
          id: existing.id,
          sourceFeedKey: existing.sourceFeedKey || evaluated.sourceFeedKey,
          corroboratingFeedKeys: mergedCorrobKeys,
          verifiedBy: mergedVerified,
          verificationStatus: effectiveVerificationStatus,
          consecutiveMissedPolls: 0,
          lastVerifiedAt: nowIso,
          previousSeverity: existing.severity,
          hasSeverityChanged: true,
          isDuplicateDropped: false,
          createdBy: existing.createdBy,
          createdByDisplayName: existing.createdByDisplayName,
          createdByRole: existing.createdByRole,
          updatedBy: 'system',
          updatedByDisplayName: 'SkyAlert Automation',
          updatedByRole: 'ADMIN',
          updatedAt: nowIso,
          auditHistory: [
            ...(existing.auditHistory || []).slice(-49),
            {
              action: 'ALERT_UPDATED',
              actorUsername: 'system',
              actorDisplayName: 'SkyAlert Automation',
              actorRole: 'ADMIN',
              timestamp: nowIso,
              details: `Automated severity transition: ${existing.severity} -> ${evaluated.severity} (${evaluated.filterReason})`,
            },
          ],
        };
        throwIfScanCancelled(signal, generation, 'before severity update commit');
        newsItems[existingActiveIndex] = updatedItem;
        commitTrackedIncident(updatedItem);
        updatedCount++;
        broadcastSSE('ITEM_UPDATED', { item: updatedItem, stats: calculateDaemonStats() });
      } else if (countsChanged || newSourcesAdded || airportsChanged) {
        const mergedAirports = Array.from(
          new Set([...existing.impactedAirports, ...evaluated.impactedAirports])
        );
        const refreshed: IngestedNewsItem = {
          ...existing,
          estimatedDelayedFlights: evaluated.estimatedDelayedFlights,
          estimatedCancelledFlights: evaluated.estimatedCancelledFlights,
          avgDelayMinutes: evaluated.avgDelayMinutes || existing.avgDelayMinutes,
          telemetrySource:
            evaluated.telemetrySource === 'FLIGHTAWARE_LIVE'
              ? 'FLIGHTAWARE_LIVE'
              : existing.telemetrySource === 'FLIGHTAWARE_LIVE'
              ? 'FLIGHTAWARE_LIVE'
              : evaluated.telemetrySource,
          impactedAirports: mergedAirports,
          corroboratingFeedKeys: mergedCorrobKeys,
          verifiedBy: mergedVerified,
          verificationStatus: effectiveVerificationStatus,
          consecutiveMissedPolls: 0,
          lastVerifiedAt: nowIso,
          updatedBy: 'system',
          updatedByDisplayName: 'SkyAlert Automation',
          updatedByRole: 'ADMIN',
          updatedAt: nowIso,
          auditHistory: [
            ...(existing.auditHistory || []).slice(-49),
            {
              action: 'ALERT_UPDATED',
              actorUsername: 'system',
              actorDisplayName: 'SkyAlert Automation',
              actorRole: 'ADMIN',
              timestamp: nowIso,
              details: newSourcesAdded
                ? `Corroborated by ${mergedVerified.join(', ')}`
                : 'Updated verified delay/hub telemetry from live feeds',
            },
          ],
        };
        throwIfScanCancelled(signal, generation, 'before telemetry update commit');
        newsItems[existingActiveIndex] = refreshed;
        commitTrackedIncident(evaluated);
        updatedCount++;
        broadcastSSE('ITEM_UPDATED', { item: refreshed, stats: calculateDaemonStats() });
      } else {
        existing.consecutiveMissedPolls = 0;
        existing.lastVerifiedAt = nowIso;
        commitTrackedIncident(evaluated);
      }
      continue;
    }

    // Do not re-inject a static RSS story that already auto-resolved unless a genuinely newer publish timestamp exists
    const previouslyCleared = Array.from(allGroupKeys)
      .map((k) => clearedIncidentHistory.get(k))
      .find(Boolean);
    if (previouslyCleared) {
      const pubTime = candidate.publishedAt ? Date.parse(candidate.publishedAt) : 0;
      if (Number.isNaN(pubTime) || pubTime <= previouslyCleared.resolvedAtMs) {
        continue;
      }
    }

    const alreadyRecorded = newsItems.some(
      (n) =>
        n.sourceFeedKey === candidate.sourceFeedKey &&
        n.headline === candidate.headline &&
        n.severity === evaluated.severity
    );
    if (alreadyRecorded) continue;

    evaluated.createdBy = 'system';
    evaluated.createdByDisplayName = 'SkyAlert Automation';
    evaluated.createdByRole = 'ADMIN';
    evaluated.updatedBy = 'system';
    evaluated.updatedByDisplayName = 'SkyAlert Automation';
    evaluated.updatedByRole = 'ADMIN';
    evaluated.updatedAt = evaluated.ingestedAt;
    evaluated.auditHistory = [
      {
        action: 'ALERT_CREATED',
        actorUsername: 'system',
        actorDisplayName: 'SkyAlert Automation',
        actorRole: 'ADMIN',
        timestamp: evaluated.ingestedAt,
        details: `Automatically detected (${evaluated.severity}) from ${evaluated.verifiedBy?.join(', ') || evaluated.source}`,
      },
    ];

    throwIfScanCancelled(signal, generation, 'before NEW_ITEM commit');
    newsItems.unshift(evaluated);
    commitTrackedIncident(evaluated);
    newlyAdded.push(evaluated);
    broadcastSSE('NEW_ITEM', { item: evaluated, stats: calculateDaemonStats() });
  }

  throwIfScanCancelled(signal, generation, 'before Step 2 auto-resolve');

  // Step 2: NON-DESTRUCTIVE AUTOMATIC LIFECYCLE RESOLUTION (retain historical & audit records; require >=2 consecutive misses unless recovery bulletin confirms clearance)
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const stateClearedPrefixes = new Set([
    'FAA_NAS',
    'ISIGMET_VAAC',
    'HKO_WARNINGS',
    'NOAA_NHC_AT',
    'NOAA_NHC_EP',
    'NOAA_NHC_CP',
    'NWS_HUBS',
    'DELTA_WAIVER',
    'IATA_ALERTS',
    'USGS',
    'GDACS',
    'JMA_EQVOL',
  ]);

  for (let i = newsItems.length - 1; i >= 0; i--) {
    const item = newsItems[i];
    if (item.status !== 'ACTIVE') continue;

    const itemFeedKeys = Array.from(
      new Set([item.sourceFeedKey, ...(item.corroboratingFeedKeys || [])].filter(Boolean) as string[])
    ).filter((k) => !k.startsWith('MANUAL:'));

    if (itemFeedKeys.length === 0) continue;

    // Still present on at least one corroborating source -> reset missed counter cleanly
    if (itemFeedKeys.some((k) => scan.activeFeedKeys.has(k))) {
      item.consecutiveMissedPolls = 0;
      item.lastVerifiedAt = nowIso;
      continue;
    }

    let shouldAutoResolve = false;
    let resolveReason = '';
    const itemPrefixes = Array.from(new Set(itemFeedKeys.map((k) => k.split(':')[0])));

    // 2a. Explicit recovery bulletin confirms condition normalized (resolves immediately without waiting)
    const matchingRecovery = scan.recoverySignals.find((r) => {
      if (r.feedPrefix !== 'NEWS_WIRE' && r.feedPrefix !== 'PSS_IT_WIRE') {
        return itemPrefixes.includes(r.feedPrefix);
      }
      const recLower = r.headline.toLowerCase();
      const itemLower = item.headline.toLowerCase();
      const matchesAirport = item.impactedAirports.some((ap) => recLower.includes(ap.toLowerCase()));
      if (
        (recLower.includes('ground stop') || recLower.includes('ground delay')) &&
        (itemLower.includes('ground stop') || itemLower.includes('ground delay')) &&
        (matchesAirport || itemPrefixes.includes('NEWS_WIRE'))
      ) {
        return true;
      }
      if (!itemPrefixes.includes(r.feedPrefix)) return false;
      if (recLower.includes('southwest') && itemLower.includes('southwest')) return true;
      if (recLower.includes('sabre') && itemLower.includes('sabre')) return true;
      if (recLower.includes('amadeus') && itemLower.includes('amadeus')) return true;
      return matchesAirport;
    });

    if (matchingRecovery) {
      shouldAutoResolve = true;
      resolveReason = `Returned to NORMAL per ${matchingRecovery.source}: "${matchingRecovery.headline}".`;
    } else {
      // 2b. Verify at least one relevant source polled cleanly (never resolve or increment miss count during feed outage)
      const anyPolledCleanly = itemPrefixes.some((prefix) => scan.polledSources.has(prefix));
      if (!anyPolledCleanly) {
        continue;
      }

      const nextMissCount = (item.consecutiveMissedPolls || 0) + 1;
      item.consecutiveMissedPolls = nextMissCount;

      const hasOfficialPrefix = itemPrefixes.some((p) => stateClearedPrefixes.has(p));
      if (hasOfficialPrefix && nextMissCount >= 2) {
        shouldAutoResolve = true;
        resolveReason = `Returned to NORMAL: Condition remained clear across ${nextMissCount} consecutive polls from ${item.source}.`;
      } else if (!hasOfficialPrefix) {
        const ingestedMs = Date.parse(item.ingestedAt);
        const ageHrs = Number.isNaN(ingestedMs) ? 0 : (nowMs - ingestedMs) / (60 * 60 * 1000);
        if (
          itemFeedKeys.includes('NEWS_WIRE:US_NATIONWIDE_GROUND_STOP') &&
          scan.polledSources.has('FAA_NAS') &&
          !Array.from(scan.activeFeedKeys).some((k) => k.startsWith('FAA_NAS:NATIONAL_STOP')) &&
          nextMissCount >= 2
        ) {
          shouldAutoResolve = true;
          resolveReason = 'Returned to NORMAL: FAA National Stop remained cleared across consecutive NAS scans.';
        } else if (ageHrs >= 12 && nextMissCount >= 2) {
          shouldAutoResolve = true;
          resolveReason = 'Returned to NORMAL: Disruption aged out (>12h) with no ongoing wire alerts.';
        }
      }
    }

    if (shouldAutoResolve) {
      throwIfScanCancelled(signal, generation, 'before auto-resolve mutation');
      const updatedResolved: IngestedNewsItem = {
        ...item,
        status: 'RESOLVED',
        autoResolved: true,
        resolvedAt: nowIso,
        resolutionNote: resolveReason,
        hasSeverityChanged: false,
        consecutiveMissedPolls: 0,
        resolvedBy: 'system',
        resolvedByDisplayName: 'SkyAlert Automation',
        resolvedByRole: 'ADMIN',
        updatedBy: 'system',
        updatedByDisplayName: 'SkyAlert Automation',
        updatedByRole: 'ADMIN',
        updatedAt: nowIso,
        auditHistory: [
          ...(item.auditHistory || []).slice(-49),
          {
            action: 'ALERT_RESOLVED',
            actorUsername: 'system',
            actorDisplayName: 'SkyAlert Automation',
            actorRole: 'ADMIN',
            timestamp: nowIso,
            details: resolveReason,
          },
        ],
      };

      newsItems[i] = updatedResolved;
      autoClearedNormalCount++;
      autoResolvedCount++;

      for (const feedKey of itemFeedKeys) {
        clearedIncidentHistory.set(feedKey, {
          resolvedAtMs: nowMs,
          publishedAt: item.publishedAt,
        });
      }
      if (item.incidentFingerprint) {
        const tracked = trackedIncidents.get(item.incidentFingerprint);
        if (tracked) tracked.lastSeverity = 'LOW';
      }

      broadcastSSE('ITEM_UPDATED', {
        item: updatedResolved,
        stats: calculateDaemonStats(),
      });
    }
  }

  throwIfScanCancelled(signal, generation, 'before trim');
  if (newsItems.length > 60) {
    newsItems.length = 60;
  }

  return {
    newlyAdded,
    updatedCount,
    autoResolvedCount,
    scannedSources: Array.from(scan.polledSources),
    degradedFeeds: Array.from(scan.failedSources),
  };
}

function buildSampleTestItem(): IngestedNewsItem {
  const now = new Date().toISOString();
  return {
    id: 'TEST-SAMPLE-ITEM',
    headline: '[TEST] SkyAlert Connectivity Diagnostic Alert (Synthetic)',
    summary: 'Synthetic non-incident verification message generated for channel connectivity testing.',
    source: 'SkyAlert Channel Diagnostic',
    sourceCategory: 'INFRASTRUCTURE',
    publishedAt: now,
    ingestedAt: now,
    incidentFingerprint: 'TEST_CONNECTIVITY_CHECK',
    severity: 'MEDIUM',
    hasSeverityChanged: true,
    isDuplicateDropped: false,
    evaluated: true,
    priorityScore: 55,
    isFilteredOut: false,
    filterReason: 'Diagnostic channel verification test item.',
    estimatedDelayedFlights: 0,
    estimatedCancelledFlights: 0,
    avgDelayMinutes: 0,
    impactedAirports: ['JFK'],
    impactedFIRs: ['Diagnostic Check'],
    primaryCorridors: ['Connectivity Verification'],
    recommendedAction: 'No action required — connectivity diagnostic test.',
    notamCode: 'TEST-DIAG-01',
    status: 'ACTIVE',
    verificationStatus: 'MANUAL_UNVERIFIED',
    telemetrySource: 'MANUAL_UNVERIFIED',
    teamsDispatch: { dispatched: false, delivered: false, status: 'NOT_CONFIGURED' },
    whatsAppDispatch: { dispatched: false, delivered: false, status: 'NOT_CONFIGURED' },
    emailDispatch: { dispatched: false, delivered: false, status: 'NOT_CONFIGURED' },
  };
}

export interface PollScanSummary {
  newlyAdded: IngestedNewsItem[];
  updatedCount: number;
  autoResolvedCount: number;
  scannedSources: string[];
  degradedFeeds?: string[];
}

export interface CreateAppOptions {
  nodeEnv?: string;
  appUrl?: string;
  trustedOrigins?: string | string[];
  trustProxy?: TrustProxyConfig;
  adminPasscode?: string;
  operatorPasscode?: string;
  viewerPasscode?: string;
  sessionSecret?: string;
  sessionTtlMs?: number;
  enableAutoPolling?: boolean;
  resetStateOnCreate?: boolean;
  skipDiskConfig?: boolean;
  authRateLimitMax?: number;
  pollRateLimitMax?: number;
  dispatchRateLimitMax?: number;
  pollTimeoutMs?: number;
  pollExecutor?: (
    signal: AbortSignal,
    context?: {
      generation: number;
      outboundRequestFn: typeof safeOutboundHttpsRequest;
      geminiGenerateContentFn?: GeminiGenerateContentFn;
    }
  ) => Promise<PollScanSummary>;
  outboundRequestFn?: typeof safeOutboundHttpsRequest;
  geminiGenerateContentFn?: GeminiGenerateContentFn;
  broadcastStore?: BroadcastStore | null;
  userStore?: UserStore | null;
}

export function createApp(options: CreateAppOptions = {}) {
  if (options.resetStateOnCreate) {
    scanGeneration++;
    if (activePollAbortController) {
      activePollAbortController.abort(new ScanCancelledError('Scan invalidated by createApp reset.'));
      activePollAbortController = null;
    }
    activePollPromise = null;
    newsItems = [];
    autoClearedNormalCount = 0;
    clearedIncidentHistory.clear();
    trackedIncidents.clear();
    reportedErrorMessages.clear();
    flightAwareCache.clear();
    for (const entry of Array.from(sseClients.values())) {
      closeSseClient(entry);
    }
    sseClients.clear();
    isPollingInProgress = false;
    lastSuccessfulPollAt = null;
    lastScanAttemptAt = null;
    lastPollError = null;
    lastDegradedFeeds = [];
    daemonConfig = loadSavedConfig(options.skipDiskConfig);
  } else if (options.skipDiskConfig) {
    daemonConfig = loadSavedConfig(true);
  }

  const envName = (options.nodeEnv ?? process.env.NODE_ENV ?? 'development').trim().toLowerCase();
  const isProduction = envName === 'production';
  const trustProxySetting = parseTrustProxySetting(options.trustProxy ?? process.env.SKYALERT_TRUST_PROXY);
  const trustProxyEnabled = trustProxySetting !== false;

  const authManager = new SkyAlertAuthManager({
    nodeEnv: envName,
    appUrl: options.appUrl,
    trustedOrigins: options.trustedOrigins,
    sessionSecret: options.sessionSecret,
    adminPasscode: options.adminPasscode,
    operatorPasscode: options.operatorPasscode,
    viewerPasscode: options.viewerPasscode,
    sessionTtlMs: options.sessionTtlMs,
  });
  activeAuthManager = authManager;

  const broadcastStore: BroadcastStore | null =
    options.broadcastStore !== undefined
      ? options.broadcastStore
      : isSqlConfigured()
      ? createPgBroadcastStore(db)
      : null;

  const userStore: UserStore | null =
    options.userStore !== undefined
      ? options.userStore
      : isSqlConfigured()
      ? createPgUserStore(db)
      : null;

  const getActorAttribution = (req: Request): {
    username: string;
    displayName: string;
    role: UserRole;
  } => {
    const username = req.user?.username || 'system';
    const displayName = req.user?.displayName || username;
    const role: UserRole = req.user?.role || 'OPERATOR';
    return { username, displayName, role };
  };

  const validateOriginAndCsrf = createOriginAndCsrfValidator({
    isProduction,
    trustProxyEnabled,
    appUrl: options.appUrl,
    trustedOrigins: options.trustedOrigins,
  });

  const app = express();
  app.set('trust proxy', trustProxySetting);

  // Security headers compatible with AI Studio iframe embedding
  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      xFrameOptions: false,
    })
  );

  app.use(express.json({ limit: '256kb' }));

  const pollExecutor = options.pollExecutor ?? processLiveFeedScan;
  const pollTimeoutMs = Math.max(50, options.pollTimeoutMs ?? 45_000);
  const outboundRequest = options.outboundRequestFn ?? safeOutboundHttpsRequest;
  const geminiGenerateContent = options.geminiGenerateContentFn;

  async function runPollWithLock(): Promise<
    { busy: true } | { busy: false; result: PollScanSummary }
  > {
    if (isPollingInProgress) {
      return { busy: true };
    }
    isPollingInProgress = true;

    const generation = scanGeneration;
    lastScanAttemptAt = new Date().toISOString();
    const ac = new AbortController();
    activePollAbortController = ac;
    let watchdog: NodeJS.Timeout | null = null;
    let timedOut = false;

    const execPromise = Promise.resolve().then(() =>
      pollExecutor(ac.signal, {
        generation,
        outboundRequestFn: outboundRequest,
        geminiGenerateContentFn: geminiGenerateContent,
      })
    );
    activePollPromise = execPromise;

    // Lock stays held until the underlying pollExecutor actually settles,
    // even if watchdog aborts waiting, preventing overlapping un-cancellable work.
    execPromise.then(
      () => {
        if (activePollAbortController === ac) activePollAbortController = null;
        if (activePollPromise === execPromise) activePollPromise = null;
        isPollingInProgress = false;
      },
      () => {
        if (activePollAbortController === ac) activePollAbortController = null;
        if (activePollPromise === execPromise) activePollPromise = null;
        isPollingInProgress = false;
      }
    );

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      watchdog = setTimeout(() => {
        timedOut = true;
        ac.abort(new PollTimeoutError(pollTimeoutMs));
        reject(new PollTimeoutError(pollTimeoutMs));
      }, pollTimeoutMs);
    });

    try {
      const result = await Promise.race([execPromise, timeoutPromise]);
      throwIfScanCancelled(ac.signal, generation, 'post-race commit');
      lastSuccessfulPollAt = new Date().toISOString();
      lastPollError = null;
      lastDegradedFeeds = result.degradedFeeds ? [...result.degradedFeeds] : [];
      return { busy: false, result };
    } catch (err) {
      if (timedOut) {
        // Suppress unhandled rejection on background execPromise when watchdog resolves first
        execPromise.catch(() => undefined);
      }
      if (generation === scanGeneration) {
        lastPollError = sanitizeSecretText(err instanceof Error ? err.message : String(err));
      }
      throw err;
    } finally {
      if (watchdog) clearTimeout(watchdog);
    }
  }

  let pollTimer: NodeJS.Timeout | null = null;
  const restartPollTimer = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (options.enableAutoPolling === false) return;
    pollTimer = setInterval(async () => {
      if (!daemonConfig.systemArmed) return;
      try {
        await runPollWithLock();
      } catch (err: unknown) {
        logErrorOnce('DAEMON_POLL_LOOP_ERR', `Daemon live feed loop notice: ${sanitizeSecretText(err instanceof Error ? err.message : String(err))}`);
      }
    }, Math.max(10, daemonConfig.pollingIntervalSeconds) * 1000);
  };

  restartPollTimer();

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: options.authRateLimitMax ?? 20,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: 'Too many authentication attempts. Please retry later.' });
    },
  });

  const pollLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: options.pollRateLimitMax ?? 10,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: 'Poll rate limit exceeded. Please wait before triggering another scan.' });
    },
  });

  const dispatchLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: options.dispatchRateLimitMax ?? 30,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: 'Control-plane action rate limit exceeded.' });
    },
  });

  // --------------------------------------------------------------------------
  // PUBLIC HEALTH & AUTH ROUTES
  // --------------------------------------------------------------------------

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: 'skyalert',
      uptimeSeconds: Math.floor((Date.now() - startTime) / 1000),
    });
  });

  app.get('/api/auth/status', async (_req: Request, res: Response) => {
    const hasSqlUser = userStore ? await userStore.hasAnyActiveUser() : false;
    res.json({
      authConfigured: authManager.hasAnyAccount() || hasSqlUser,
      productionMode: authManager.isProductionMode(),
    });
  });

  app.post(
    '/api/auth/login',
    validateOriginAndCsrf,
    authLimiter,
    async (req: Request, res: Response, next: NextFunction) => {
      const parsed = AuthLoginSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: 'Validation failed',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }

      try {
        const pin = (parsed.data.pin ?? parsed.data.passcode)!;
        const username = parsed.data.username;

        if (userStore) {
          const sqlAuth = await userStore.authenticateByPin(pin, username);
          if (sqlAuth.status === 'INACTIVE') {
            res.status(401).json({
              ok: false,
              error: 'This user account is inactive. Contact an administrator.',
            });
            return;
          }
          if (sqlAuth.status === 'ACTIVE') {
            const session = authManager.issueSession(
              sqlAuth.user.userKey,
              sqlAuth.user.role,
              undefined,
              sqlAuth.user.displayName
            );
            res.status(200).json({
              ok: true,
              token: session.token,
              user: {
                username: session.username,
                displayName: session.displayName,
                role: session.role,
                expiresAt: session.expiresAt,
              },
            });
            return;
          }
        }

        const hasSqlUsers = userStore ? await userStore.hasAnyActiveUser() : false;
        if (!authManager.hasAnyAccount() && !hasSqlUsers) {
          res.status(401).json({
            ok: false,
            error:
              'Authentication is not configured on the server. Set SKYALERT_ADMIN_PASSCODE in runtime secrets or provision an active user.',
          });
          return;
        }

        const session = authManager.authenticate(pin, username);
        if (!session) {
          res.status(401).json({ ok: false, error: 'Invalid PIN or credentials.' });
          return;
        }

        res.status(200).json({
          ok: true,
          token: session.token,
          user: {
            username: session.username,
            displayName: session.displayName,
            role: session.role,
            expiresAt: session.expiresAt,
          },
        });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post('/api/auth/logout', validateOriginAndCsrf, authManager.requireAuth, (req: Request, res: Response) => {
    if (req.user?.jti) {
      authManager.revokeSession(req.user.jti);
      closeSseSessionsForJti(req.user.jti);
    }
    res.json({ success: true });
  });

  app.post(
    '/api/auth/roles',
    validateOriginAndCsrf,
    authLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    (req: Request, res: Response) => {
      const parsed = AuthRoleCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Validation failed', details: parsed.error.issues.map((i) => i.message) });
        return;
      }

      try {
        authManager.provisionRoleAccount(parsed.data.username, parsed.data.role, parsed.data.passcode);
        res.json({ success: true, username: parsed.data.username, role: parsed.data.role });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to provision role account.' });
      }
    }
  );

  const requireUserStore = (_req: Request, res: Response): UserStore | null => {
    if (!userStore) {
      res.status(500).json({ error: 'User directory database is not configured.' });
      return null;
    }
    return userStore;
  };

  app.get(
    '/api/users',
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireUserStore(req, res);
      if (!store) return;
      try {
        const users = await store.listUsers();
        res.json({ users });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/users',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireUserStore(req, res);
      if (!store) return;
      const parsed = CreateOpsUserSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid user account payload',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }

      if (authManager.isPasscodeInUse(parsed.data.pin)) {
        res.status(409).json({
          error: 'That PIN is already in use by a configured system credential. Choose a unique individual PIN.',
        });
        return;
      }

      try {
        const user = await store.createUser(parsed.data, {
          username: req.user!.username,
          role: req.user!.role,
        });
        res.status(201).json({ user });
      } catch (err) {
        next(err);
      }
    }
  );

  app.patch(
    '/api/users/:id',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireUserStore(req, res);
      if (!store) return;
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid user ID.' });
        return;
      }

      const parsed = UpdateOpsUserSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid user update payload',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }

      try {
        if (parsed.data.isActive === false) {
          const existing = (await store.listUsers()).find((u) => u.id === id);
          if (existing && existing.userKey.toLowerCase() === req.user!.username.toLowerCase()) {
            res.status(409).json({
              error: 'Cannot deactivate your own active administrator account while signed in.',
            });
            return;
          }
        }

        const updated = await store.updateUser(
          id,
          parsed.data,
          { username: req.user!.username, role: req.user!.role },
          { hasEnvAdminFallback: authManager.hasAdminAccount() }
        );

        if (!updated.user.isActive || parsed.data.role !== undefined) {
          const jtis = authManager.revokeSessionsForUser(updated.user.userKey);
          closeSseSessionsForJtis(jtis);
        }

        res.json({ user: updated.user });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/users/:id/reset-pin',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireUserStore(req, res);
      if (!store) return;
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid user ID.' });
        return;
      }

      const parsed = ResetOpsUserPinSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid PIN reset payload',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }

      if (authManager.isPasscodeInUse(parsed.data.pin)) {
        res.status(409).json({
          error: 'That PIN is already in use by a configured system credential. Choose a unique individual PIN.',
        });
        return;
      }

      try {
        const user = await store.resetUserPin(id, parsed.data.pin, {
          username: req.user!.username,
          role: req.user!.role,
        });
        const jtis = authManager.revokeSessionsForUser(user.userKey);
        closeSseSessionsForJtis(jtis);
        res.json({ user });
      } catch (err) {
        next(err);
      }
    }
  );

  // --------------------------------------------------------------------------
  // PROTECTED SYSTEM CONTROL PLANE & SSE STREAM
  // --------------------------------------------------------------------------

  app.get('/api/stream', authManager.requireAuth, authManager.requireRole('VIEWER'), (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const jti = req.user!.jti;
    const parsedExp = Date.parse(req.user!.expiresAt);
    const expiresAtMs = Number.isNaN(parsedExp) ? Date.now() + 8 * 60 * 60 * 1000 : parsedExp;

    let heartbeat: NodeJS.Timeout | null = null;
    const cleanup = () => {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      sseClients.delete(res);
      req.off('close', cleanup);
      req.off('end', cleanup);
      req.off('error', cleanup);
      res.off('close', cleanup);
      res.off('error', cleanup);
    };

    const entry: SseClientEntry = {
      res,
      jti,
      expiresAtMs,
      cleanup,
    };

    sseClients.set(res, entry);

    heartbeat = setInterval(() => {
      try {
        if (
          Date.now() >= entry.expiresAtMs ||
          !authManager.isSessionActive(entry.jti) ||
          res.writableEnded ||
          res.destroyed
        ) {
          closeSseClient(entry);
          return;
        }
        res.write(': heartbeat\n\n', (err) => {
          if (err) {
            closeSseClient(entry);
          }
        });
      } catch {
        closeSseClient(entry);
      }
    }, 20000);

    req.on('close', cleanup);
    req.on('end', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);

    try {
      const rawJson = JSON.stringify({
        newsItems,
        config: redactDaemonConfig(daemonConfig),
        stats: calculateDaemonStats(),
      });
      const sseDataBlock = rawJson
        .split('\n')
        .map((line) => `data: ${line}`)
        .join('\n');
      res.write(`event: INIT\n${sseDataBlock}\n\n`);
    } catch {
      closeSseClient(entry);
    }
  });

  app.get('/api/system', authManager.requireAuth, authManager.requireRole('VIEWER'), (_req: Request, res: Response) => {
    res.json({
      newsItems,
      config: redactDaemonConfig(daemonConfig),
      stats: calculateDaemonStats(),
    });
  });

  // Read-only public TV wallboard data feed (strictly sanitized WallboardPayload only)
  app.get(
    '/api/wallboard',
    async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const operationalItems = newsItems.filter((item) => {
          if (item.isDuplicateDropped) return false;
          const isHighOrCritical = item.severity === 'CRITICAL' || item.severity === 'HIGH';
          if (item.status === 'RESOLVED') {
            const wasHighOrCritical =
              isHighOrCritical ||
              item.previousSeverity === 'CRITICAL' ||
              item.previousSeverity === 'HIGH';
            return wasHighOrCritical && (!item.isFilteredOut || item.previousSeverity === 'HIGH' || item.previousSeverity === 'CRITICAL');
          }
          return !item.isFilteredOut && isHighOrCritical;
        });
        const incidents = operationalItems.map(projectWallboardIncident);
        const isStale =
          !daemonConfig.systemArmed ||
          lastPollError !== null ||
          isWallboardDataStale(lastSuccessfulPollAt, daemonConfig.pollingIntervalSeconds);

        let wallboardBroadcasts: WallboardBroadcastSummary[] = [];
        if (broadcastStore) {
          try {
            wallboardBroadcasts = await broadcastStore.listWallboardBroadcasts();
          } catch (dbErr) {
            console.warn(
              '[SkyAlert] Wallboard broadcasts unavailable:',
              sanitizeSecretText(dbErr instanceof Error ? dbErr.message : String(dbErr))
            );
          }
        }

        const payload: WallboardPayload = {
          generatedAt: new Date().toISOString(),
          lastSuccessfulRefreshAt: lastSuccessfulPollAt,
          lastScanAttemptAt,
          lastScanError: lastPollError,
          isPolling: isPollingInProgress,
          systemArmed: daemonConfig.systemArmed,
          pollingIntervalSeconds: daemonConfig.pollingIntervalSeconds,
          isStale,
          ...(lastDegradedFeeds.length > 0 ? { degradedFeeds: [...lastDegradedFeeds] } : {}),
          incidents,
          broadcasts: wallboardBroadcasts,
        };

        res.json(payload);
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/system/config',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (req: Request, res: Response) => {
      const parsed = ConfigUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid configuration update payload', details: parsed.error.issues.map((i) => i.message) });
        return;
      }

      const data = parsed.data;
      // Validate URL fields before accepting into config
      if (data.msTeamsWebhookUrl !== undefined && data.msTeamsWebhookUrl.trim() !== '') {
        const check = await validateOutboundUrl(data.msTeamsWebhookUrl.trim(), 'TEAMS_WEBHOOK');
        if (!check.allowed) {
          res.status(400).json({ error: check.reason || 'Invalid MS Teams webhook URL' });
          return;
        }
      }
      if (data.openWaServerUrl !== undefined && data.openWaServerUrl.trim() !== '') {
        const check = await validateOutboundUrl(data.openWaServerUrl.trim(), 'OPENWA');
        if (!check.allowed) {
          res.status(400).json({ error: check.reason || 'Invalid OpenWA server URL' });
          return;
        }
      }
      if (data.whatsAppCustomWebhookUrl !== undefined && data.whatsAppCustomWebhookUrl.trim() !== '') {
        const check = await validateOutboundUrl(data.whatsAppCustomWebhookUrl.trim(), 'WHATSAPP_WEBHOOK');
        if (!check.allowed) {
          res.status(400).json({ error: check.reason || 'Invalid WhatsApp webhook URL' });
          return;
        }
      }

      const prevInterval = daemonConfig.pollingIntervalSeconds;

      // Apply non-secret whitelisted fields explicitly
      if (data.teamsEnabled !== undefined) daemonConfig.teamsEnabled = data.teamsEnabled;
      if (data.autoDispatchTeams !== undefined) daemonConfig.autoDispatchTeams = data.autoDispatchTeams;
      if (data.whatsAppEnabled !== undefined) daemonConfig.whatsAppEnabled = data.whatsAppEnabled;
      if (data.whatsAppMethod !== undefined) daemonConfig.whatsAppMethod = data.whatsAppMethod;
      if (data.openWaSessionId !== undefined) daemonConfig.openWaSessionId = data.openWaSessionId;
      if (data.openWaChatId !== undefined) daemonConfig.openWaChatId = data.openWaChatId;
      if (data.autoDispatchWhatsApp !== undefined) daemonConfig.autoDispatchWhatsApp = data.autoDispatchWhatsApp;
      if (data.emailEnabled !== undefined) daemonConfig.emailEnabled = data.emailEnabled;
      if (data.autoDispatchEmail !== undefined) daemonConfig.autoDispatchEmail = data.autoDispatchEmail;
      if (data.systemArmed !== undefined) daemonConfig.systemArmed = data.systemArmed;
      if (data.pollingIntervalSeconds !== undefined) daemonConfig.pollingIntervalSeconds = data.pollingIntervalSeconds;
      if (data.minSeverity !== undefined) daemonConfig.minSeverity = data.minSeverity;
      if (data.minFlightImpact !== undefined) daemonConfig.minFlightImpact = data.minFlightImpact;
      if (data.soundAlertEnabled !== undefined) daemonConfig.soundAlertEnabled = data.soundAlertEnabled;
      if (data.dedupEnabled !== undefined) daemonConfig.dedupEnabled = data.dedupEnabled;

      // Apply secrets only when a new non-empty value is explicitly supplied
      for (const secretKey of SECRET_CONFIG_KEYS) {
        const incomingVal = data[secretKey];
        if (typeof incomingVal === 'string' && incomingVal.trim().length > 0) {
          daemonConfig[secretKey] = incomingVal.trim();
        }
      }

      // Allow explicit clearing of secrets
      if (data.clearSecrets) {
        for (const keyToClear of data.clearSecrets) {
          daemonConfig[keyToClear] = '';
        }
      }

      persistDaemonConfig(daemonConfig);
      if (daemonConfig.pollingIntervalSeconds !== prevInterval) {
        restartPollTimer();
      }

      const redacted = redactDaemonConfig(daemonConfig);
      broadcastSSE('CONFIG_UPDATED', { config: redacted, stats: calculateDaemonStats() });
      res.json({ success: true, config: redacted, stats: calculateDaemonStats() });
    }
  );

  // Send Welcome & Live Status card to Teams Webhook
  app.post(
    '/api/system/test-teams-welcome',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (req: Request, res: Response) => {
      const parsed = TestTeamsWelcomeSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request payload', details: parsed.error.issues.map((i) => i.message) });
        return;
      }

      const targetUrl = (parsed.data.webhookUrl || daemonConfig.msTeamsWebhookUrl || '').trim();
      if (!targetUrl) {
        res.status(400).json({ error: 'Please provide a valid MS Teams Webhook URL' });
        return;
      }

      const validation = await validateOutboundUrl(targetUrl, 'TEAMS_WEBHOOK');
      if (!validation.allowed) {
        res.status(400).json({ success: false, error: validation.reason, detail: validation.reason });
        return;
      }

      try {
        const welcomeCard = {
          '@type': 'MessageCard',
          '@context': 'http://schema.org/extensions',
          themeColor: '0078D4',
          summary: '✅ SkyAlert Connected to MS Teams Channel',
          sections: [
            {
              activityTitle: '✅ SkyAlert Flight Disruption Engine: Channel Connected',
              activitySubtitle: `Verified at ${new Date().toUTCString()} • Real-Time Broadcast Armed`,
              text: 'This Microsoft Teams channel is now linked to the automated flight disruption wire scanner. When global disasters, volcanic ash plumes, or major ground stops cause flight delays, emergency alerts will be posted here in real-time.',
              facts: [
                { name: 'Channel Integration', value: 'Active & Verified' },
                { name: 'Filter Rule', value: 'Medium & High/Critical Only' },
                { name: 'Noise Filter', value: 'Low-level noise strictly suppressed' },
                { name: 'Delivery Mode', value: 'Instant Webhook Push' },
              ],
              markdown: true,
            },
          ],
        };

        const response = await outboundRequest(targetUrl, {
          method: 'POST',
          purpose: 'TEAMS_WEBHOOK',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(welcomeCard),
          timeoutMs: 8000,
        });

        const success = response.ok || response.status === 200 || response.status === 202;

        res.json({
          success,
          status: response.status,
          detail: success
            ? `HTTP ${response.status}: Welcome alert posted successfully into your MS Teams channel!`
            : `HTTP ${response.status}: ${sanitizeSecretText(response.bodyText.slice(0, 150))}`,
          webhookMasked: maskSecret(targetUrl).masked,
        });
      } catch (err: unknown) {
        const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err));
        res.status(500).json({ success: false, detail: `Teams connection error: ${msg}` });
      }
    }
  );

  app.post(
    '/api/system/test-teams',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (req: Request, res: Response) => {
      const parsed = TestTeamsSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request payload', details: parsed.error.issues.map((i) => i.message) });
        return;
      }

      const targetUrl = (parsed.data.webhookUrl || daemonConfig.msTeamsWebhookUrl || '').trim();
      if (!targetUrl) {
        res.status(400).json({ error: 'No MS Teams Webhook URL configured.' });
        return;
      }

      const validation = await validateOutboundUrl(targetUrl, 'TEAMS_WEBHOOK');
      if (!validation.allowed) {
        res.status(400).json({ error: validation.reason });
        return;
      }

      // Strictly use dedicated synthetic [TEST] item; never touch live incidents or receipts
      const targetItem = buildSampleTestItem();
      const receipt = await dispatchToMSTeamsChannel(targetUrl, targetItem, outboundRequest);

      res.json({ receipt, stats: calculateDaemonStats() });
    }
  );

  app.post(
    '/api/system/ingest',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (req: Request, res: Response, next: NextFunction) => {
      const parsed = ManualIngestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid manual ingest payload', details: parsed.error.issues.map((i) => i.message) });
        return;
      }

      try {
        const actor = getActorAttribution(req);
        const nowIso = new Date().toISOString();
        const cleanSourceBase = (parsed.data.source || 'Operator Wire Entry').replace(/\s*\[Manual Entry\]$/i, '').trim();
        const manualSourceLabel = `${cleanSourceBase} [Manual Entry]`;

        const newItem = await evaluateIncomingNews(
          parsed.data.headline,
          parsed.data.summary || parsed.data.headline,
          manualSourceLabel,
          parsed.data.category || 'NEWS_WIRE',
          {
            sourceFeedKey: `MANUAL:${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`,
            verificationStatus: 'MANUAL_UNVERIFIED',
            verifiedBy: [`Manual Operator Entry (${actor.displayName}) — Unverified`],
            telemetrySource: 'MANUAL_UNVERIFIED',
            isManualEntry: true,
            outboundRequestFn: outboundRequest,
            geminiGenerateContentFn: geminiGenerateContent,
          }
        );

        if (parsed.data.severity) {
          newItem.severity = parsed.data.severity;
          newItem.isFilteredOut = false;
          newItem.priorityScore = Math.max(
            newItem.priorityScore,
            parsed.data.severity === 'CRITICAL' ? 92 : parsed.data.severity === 'HIGH' ? 76 : 58
          );
          newItem.filterReason = `Published manually at ${parsed.data.severity} severity by ${actor.displayName}`;
        }
        if (parsed.data.impactedAirports && parsed.data.impactedAirports.length > 0) {
          newItem.impactedAirports = Array.from(
            new Set(parsed.data.impactedAirports.map((c) => c.trim().toUpperCase()))
          );
        }
        if (parsed.data.recommendedAction) {
          newItem.recommendedAction = parsed.data.recommendedAction.trim();
        }

        newItem.createdBy = actor.username;
        newItem.createdByDisplayName = actor.displayName;
        newItem.createdByRole = actor.role;
        newItem.updatedBy = actor.username;
        newItem.updatedByDisplayName = actor.displayName;
        newItem.updatedByRole = actor.role;
        newItem.updatedAt = nowIso;
        newItem.auditHistory = [
          {
            action: 'ALERT_CREATED',
            actorUsername: actor.username,
            actorDisplayName: actor.displayName,
            actorRole: actor.role,
            timestamp: nowIso,
            details: `Created alert (${newItem.severity})${
              newItem.impactedAirports.length > 0
                ? ` · Airports: ${newItem.impactedAirports.join(', ')}`
                : ''
            }`,
          },
        ];

        newsItems.unshift(newItem);
        commitTrackedIncident(newItem);
        broadcastSSE('NEW_ITEM', { item: newItem, stats: calculateDaemonStats() });

        res.json({ success: true, item: newItem, stats: calculateDaemonStats() });
      } catch (err) {
        next(err);
      }
    }
  );

  app.patch(
    '/api/system/items/:id',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    (req: Request, res: Response) => {
      const itemId = String(req.params.id || '').trim();
      if (!itemId || itemId.length > 120) {
        res.status(400).json({ error: 'Invalid incident ID.' });
        return;
      }

      const parsed = UpdateIncidentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid incident update payload',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }

      const itemIndex = newsItems.findIndex((i) => i.id === itemId);
      if (itemIndex === -1) {
        res.status(404).json({ error: 'Incident not found' });
        return;
      }

      const actor = getActorAttribution(req);
      const nowIso = new Date().toISOString();
      const item = { ...newsItems[itemIndex] };
      const changedFields: string[] = [];

      if (parsed.data.headline !== undefined && parsed.data.headline !== item.headline) {
        item.headline = parsed.data.headline;
        changedFields.push('headline');
      }
      if (parsed.data.summary !== undefined && parsed.data.summary !== item.summary) {
        item.summary = parsed.data.summary;
        changedFields.push('summary');
      }
      if (parsed.data.severity !== undefined && parsed.data.severity !== item.severity) {
        item.previousSeverity = item.severity;
        item.severity = parsed.data.severity;
        item.hasSeverityChanged = true;
        item.isFilteredOut = false;
        changedFields.push(`severity:${parsed.data.severity}`);
      }
      if (parsed.data.impactedAirports !== undefined) {
        item.impactedAirports = Array.from(
          new Set(parsed.data.impactedAirports.map((c) => c.trim().toUpperCase()))
        );
        changedFields.push('impactedAirports');
      }
      if (parsed.data.recommendedAction !== undefined) {
        item.recommendedAction = parsed.data.recommendedAction;
        changedFields.push('recommendedAction');
      }
      if (parsed.data.resolutionNote !== undefined) {
        item.resolutionNote = parsed.data.resolutionNote;
        changedFields.push('resolutionNote');
      }
      if (parsed.data.status !== undefined && parsed.data.status !== item.status) {
        item.status = parsed.data.status;
        if (parsed.data.status === 'RESOLVED') {
          item.resolvedAt = nowIso;
          item.resolvedBy = actor.username;
          item.resolvedByDisplayName = actor.displayName;
          item.resolvedByRole = actor.role;
          item.hasSeverityChanged = false;
          if (!item.resolutionNote) {
            item.resolutionNote = 'Incident marked resolved by operations.';
          }
          if (item.incidentFingerprint) {
            const tracked = trackedIncidents.get(item.incidentFingerprint);
            if (tracked) tracked.lastSeverity = 'LOW';
          }
        } else {
          item.resolvedAt = undefined;
          item.resolvedBy = undefined;
          item.resolvedByDisplayName = undefined;
          item.resolvedByRole = undefined;
        }
        changedFields.push(`status:${parsed.data.status}`);
      }

      item.updatedBy = actor.username;
      item.updatedByDisplayName = actor.displayName;
      item.updatedByRole = actor.role;
      item.updatedAt = nowIso;
      item.auditHistory = [
        ...(item.auditHistory || []).slice(-49),
        {
          action: 'ALERT_UPDATED',
          actorUsername: actor.username,
          actorDisplayName: actor.displayName,
          actorRole: actor.role,
          timestamp: nowIso,
          details:
            changedFields.length > 0
              ? `Updated incident fields: ${changedFields.join(', ')}`
              : 'Incident metadata verified/saved',
        },
      ];

      newsItems[itemIndex] = item;
      broadcastSSE('ITEM_UPDATED', { item, stats: calculateDaemonStats() });
      res.json({ success: true, item, stats: calculateDaemonStats() });
    }
  );

  app.post(
    '/api/system/trigger-poll',
    validateOriginAndCsrf,
    pollLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const outcome = await runPollWithLock();
        if (outcome.busy) {
          res.status(409).json({ error: 'A live feed poll is already in progress. Please retry shortly.' });
          return;
        }

        res.json({
          success: true,
          newItemsCount: outcome.result.newlyAdded.length,
          autoResolvedCount: outcome.result.autoResolvedCount,
          item: outcome.result.newlyAdded[0] || newsItems[0] || null,
          stats: calculateDaemonStats(),
        });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/system/fetch-live-feeds',
    validateOriginAndCsrf,
    pollLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const outcome = await runPollWithLock();
        if (outcome.busy) {
          res.status(409).json({ error: 'A live feed poll is already in progress. Please retry shortly.' });
          return;
        }

        res.json({
          success: true,
          newItemsCount: outcome.result.newlyAdded.length,
          updatedCount: outcome.result.updatedCount,
          autoResolvedCount: outcome.result.autoResolvedCount,
          scannedSources: outcome.result.scannedSources,
          items: outcome.result.newlyAdded,
          stats: calculateDaemonStats(),
        });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/system/dispatch-teams',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (req: Request, res: Response) => {
      const parsed = DispatchItemSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request payload', details: parsed.error.issues.map((i) => i.message) });
        return;
      }

      const itemIndex = newsItems.findIndex((i) => i.id === parsed.data.itemId);
      if (itemIndex === -1) {
        res.status(404).json({ error: 'News item not found' });
        return;
      }

      const actor = getActorAttribution(req);
      const nowIso = new Date().toISOString();
      const item = newsItems[itemIndex];
      const receipt = await dispatchToMSTeamsChannel(daemonConfig.msTeamsWebhookUrl, item);
      item.teamsDispatch = receipt;
      item.dispatchedBy = actor.username;
      item.dispatchedByDisplayName = actor.displayName;
      item.dispatchedByRole = actor.role;
      item.updatedBy = actor.username;
      item.updatedByDisplayName = actor.displayName;
      item.updatedByRole = actor.role;
      item.updatedAt = nowIso;
      item.auditHistory = [
        ...(item.auditHistory || []).slice(-49),
        {
          action: 'ALERT_DISPATCHED_TEAMS',
          actorUsername: actor.username,
          actorDisplayName: actor.displayName,
          actorRole: actor.role,
          timestamp: nowIso,
          details: `Triggered MS Teams dispatch (${receipt.status || (receipt.dispatched ? 'SENT' : 'UNSENT')})`,
        },
      ];

      newsItems[itemIndex] = { ...item };
      broadcastSSE('ITEM_UPDATED', { item, stats: calculateDaemonStats() });

      res.json({ success: receipt.dispatched, item, receipt, stats: calculateDaemonStats() });
    }
  );

  app.post(
    '/api/system/test-whatsapp',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (req: Request, res: Response) => {
      const parsed = TestWhatsAppSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request payload', details: parsed.error.issues.map((i) => i.message) });
        return;
      }

      const testConfig: SystemDaemonConfig = {
        ...daemonConfig,
        whatsAppMethod: parsed.data.method || daemonConfig.whatsAppMethod,
        whatsAppPhone: parsed.data.phone ?? daemonConfig.whatsAppPhone,
        whatsAppCallMeBotApiKey: parsed.data.apiKey ?? daemonConfig.whatsAppCallMeBotApiKey,
        whatsAppCustomWebhookUrl: parsed.data.webhookUrl ?? daemonConfig.whatsAppCustomWebhookUrl,
        openWaServerUrl: parsed.data.openWaServerUrl ?? daemonConfig.openWaServerUrl,
        openWaSessionId: parsed.data.openWaSessionId ?? daemonConfig.openWaSessionId,
        openWaApiKey: parsed.data.openWaApiKey ?? daemonConfig.openWaApiKey,
        openWaChatId: parsed.data.openWaChatId ?? daemonConfig.openWaChatId,
      };

      const method = testConfig.whatsAppMethod || 'OPENWA';
      if (method === 'WEBHOOK' && testConfig.whatsAppCustomWebhookUrl?.trim()) {
        const check = await validateOutboundUrl(testConfig.whatsAppCustomWebhookUrl.trim(), 'WHATSAPP_WEBHOOK');
        if (!check.allowed) {
          res.status(400).json({ error: check.reason });
          return;
        }
      }
      if (method === 'OPENWA' && testConfig.openWaServerUrl?.trim()) {
        const check = await validateOutboundUrl(testConfig.openWaServerUrl.trim(), 'OPENWA');
        if (!check.allowed) {
          res.status(400).json({ error: check.reason });
          return;
        }
      }

      // Strictly use dedicated synthetic [TEST] item; never touch live incidents, receipts, or saved config
      const targetItem = buildSampleTestItem();
      const receipt = await dispatchToWhatsAppChannel(testConfig, targetItem, outboundRequest);

      res.json({ receipt, stats: calculateDaemonStats() });
    }
  );

  app.post(
    '/api/system/dispatch-whatsapp',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (req: Request, res: Response) => {
      const parsed = DispatchItemSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request payload', details: parsed.error.issues.map((i) => i.message) });
        return;
      }

      const itemIndex = newsItems.findIndex((i) => i.id === parsed.data.itemId);
      if (itemIndex === -1) {
        res.status(404).json({ error: 'News item not found' });
        return;
      }

      const actor = getActorAttribution(req);
      const nowIso = new Date().toISOString();
      const item = newsItems[itemIndex];
      const receipt = await dispatchToWhatsAppChannel(daemonConfig, item);
      item.whatsAppDispatch = receipt;
      item.dispatchedBy = actor.username;
      item.dispatchedByDisplayName = actor.displayName;
      item.dispatchedByRole = actor.role;
      item.updatedBy = actor.username;
      item.updatedByDisplayName = actor.displayName;
      item.updatedByRole = actor.role;
      item.updatedAt = nowIso;
      item.auditHistory = [
        ...(item.auditHistory || []).slice(-49),
        {
          action: 'ALERT_DISPATCHED_WHATSAPP',
          actorUsername: actor.username,
          actorDisplayName: actor.displayName,
          actorRole: actor.role,
          timestamp: nowIso,
          details: `Triggered WhatsApp dispatch (${receipt.status || (receipt.dispatched ? 'SENT' : 'UNSENT')})`,
        },
      ];

      newsItems[itemIndex] = { ...item };
      broadcastSSE('ITEM_UPDATED', { item, stats: calculateDaemonStats() });

      res.json({ success: receipt.dispatched, item, receipt, stats: calculateDaemonStats() });
    }
  );

  app.post(
    '/api/system/test-email',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (req: Request, res: Response) => {
      const parsed = TestEmailSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request payload', details: parsed.error.issues.map((i) => i.message) });
        return;
      }

      // Strictly use dedicated synthetic [TEST] item; never touch live incidents, receipts, or saved config
      const targetItem = buildSampleTestItem();

      const testConfig: SystemDaemonConfig = {
        ...daemonConfig,
        emailRecipients: parsed.data.emailRecipients ?? daemonConfig.emailRecipients,
        emailSender: parsed.data.emailSender ?? daemonConfig.emailSender,
        emailSmtpHost: parsed.data.emailSmtpHost ?? daemonConfig.emailSmtpHost,
      };

      const receipt = await dispatchToEmailChannel(testConfig, targetItem);

      res.json({ receipt, stats: calculateDaemonStats() });
    }
  );

  app.post(
    '/api/system/dispatch-email',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (req: Request, res: Response) => {
      const parsed = DispatchItemSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request payload', details: parsed.error.issues.map((i) => i.message) });
        return;
      }

      const itemIndex = newsItems.findIndex((i) => i.id === parsed.data.itemId);
      if (itemIndex === -1) {
        res.status(404).json({ error: 'News item not found' });
        return;
      }

      const actor = getActorAttribution(req);
      const nowIso = new Date().toISOString();
      const item = newsItems[itemIndex];
      const receipt = await dispatchToEmailChannel(daemonConfig, item);
      item.emailDispatch = receipt;
      item.dispatchedBy = actor.username;
      item.dispatchedByDisplayName = actor.displayName;
      item.dispatchedByRole = actor.role;
      item.updatedBy = actor.username;
      item.updatedByDisplayName = actor.displayName;
      item.updatedByRole = actor.role;
      item.updatedAt = nowIso;
      item.auditHistory = [
        ...(item.auditHistory || []).slice(-49),
        {
          action: 'ALERT_DISPATCHED_EMAIL',
          actorUsername: actor.username,
          actorDisplayName: actor.displayName,
          actorRole: actor.role,
          timestamp: nowIso,
          details: `Triggered Email dispatch (${receipt.status || (receipt.dispatched ? 'SENT' : 'UNSENT')})`,
        },
      ];

      newsItems[itemIndex] = { ...item };
      broadcastSSE('ITEM_UPDATED', { item, stats: calculateDaemonStats() });

      res.json({ success: receipt.dispatched, item, receipt, stats: calculateDaemonStats() });
    }
  );

  app.post(
    '/api/system/resolve-item',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    (req: Request, res: Response) => {
      const parsed = ResolveItemSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid request payload', details: parsed.error.issues.map((i) => i.message) });
        return;
      }

      const itemIndex = newsItems.findIndex((i) => i.id === parsed.data.itemId);
      if (itemIndex === -1) {
        res.status(404).json({ error: 'Item not found' });
        return;
      }

      const actor = getActorAttribution(req);
      const nowIso = new Date().toISOString();
      const item = newsItems[itemIndex];
      item.status = 'RESOLVED';
      item.resolvedAt = nowIso;
      item.resolutionNote =
        parsed.data.resolutionNote ||
        'Runway surface inspection complete and emergency hold lifted. Normal flight operations restored.';
      item.hasSeverityChanged = false;
      item.resolvedBy = actor.username;
      item.resolvedByDisplayName = actor.displayName;
      item.resolvedByRole = actor.role;
      item.updatedBy = actor.username;
      item.updatedByDisplayName = actor.displayName;
      item.updatedByRole = actor.role;
      item.updatedAt = nowIso;
      item.auditHistory = [
        ...(item.auditHistory || []).slice(-49),
        {
          action: 'ALERT_RESOLVED',
          actorUsername: actor.username,
          actorDisplayName: actor.displayName,
          actorRole: actor.role,
          timestamp: nowIso,
          details: item.resolutionNote,
        },
      ];

      if (item.incidentFingerprint) {
        const tracked = trackedIncidents.get(item.incidentFingerprint);
        if (tracked) {
          tracked.lastSeverity = 'LOW';
        }
      }

      newsItems[itemIndex] = { ...item };
      broadcastSSE('ITEM_UPDATED', { item, stats: calculateDaemonStats() });

      res.json({ success: true, item, stats: calculateDaemonStats() });
    }
  );

  app.post(
    '/api/system/reset',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (_req: Request, res: Response) => {
      scanGeneration++;
      if (activePollAbortController) {
        activePollAbortController.abort(new ScanCancelledError('Live feed scan invalidated by system reset.'));
      }
      if (activePollPromise) {
        await Promise.race([
          activePollPromise.catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 50)),
        ]);
      }

      newsItems = [];
      autoClearedNormalCount = 0;
      clearedIncidentHistory.clear();
      trackedIncidents.clear();
      reportedErrorMessages.clear();
      flightAwareCache.clear();
      lastSuccessfulPollAt = null;
      lastScanAttemptAt = null;
      lastPollError = null;
      lastDegradedFeeds = [];
      broadcastSSE('RESET', { newsItems, stats: calculateDaemonStats() });
      if (!isPollingInProgress && daemonConfig.systemArmed && options.enableAutoPolling !== false) {
        runPollWithLock().catch((err) =>
          console.warn('[SkyAlert] Post-reset live scan notice:', sanitizeSecretText(err instanceof Error ? err.message : String(err)))
        );
      }
      res.json({ success: true, count: newsItems.length });
    }
  );

  // --------------------------------------------------------------------------
  // STAGE 2C: INTERNAL INCIDENT BROADCASTING & DEPARTMENT COORDINATION
  // --------------------------------------------------------------------------

  const requireBroadcastStore = (_req: Request, res: Response): BroadcastStore | null => {
    if (!broadcastStore) {
      res.status(500).json({ error: 'Broadcast persistence database is not configured.' });
      return null;
    }
    return broadcastStore;
  };

  app.get(
    '/api/departments',
    authManager.requireAuth,
    authManager.requireRole('VIEWER'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireBroadcastStore(req, res);
      if (!store) return;
      try {
        const includeInactive = req.query.includeInactive === 'true' && req.user?.role !== 'VIEWER';
        const list = await store.listDepartments(includeInactive);
        res.json({ departments: list });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/departments',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireBroadcastStore(req, res);
      if (!store) return;
      const parsed = CreateDepartmentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid department payload',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }
      try {
        const department = await store.createDepartment(parsed.data, {
          username: req.user!.username,
          role: req.user!.role,
        });
        broadcastSSE('BROADCAST_UPDATED', { type: 'DEPARTMENT_CREATED', departmentId: department.id });
        res.status(201).json({ department });
      } catch (err) {
        next(err);
      }
    }
  );

  app.patch(
    '/api/departments/:id',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('ADMIN'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireBroadcastStore(req, res);
      if (!store) return;
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ error: 'Invalid department ID.' });
        return;
      }
      const parsed = UpdateDepartmentSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid department update payload',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }
      try {
        const department = await store.updateDepartment(id, parsed.data, {
          username: req.user!.username,
          role: req.user!.role,
        });
        broadcastSSE('BROADCAST_UPDATED', { type: 'DEPARTMENT_UPDATED', departmentId: department.id });
        res.json({ department });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/broadcasts',
    authManager.requireAuth,
    authManager.requireRole('VIEWER'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireBroadcastStore(req, res);
      if (!store) return;
      try {
        const redactForViewer = req.user?.role === 'VIEWER';
        const list = await store.listBroadcasts({ redactForViewer });
        res.json({ broadcasts: list });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/broadcasts',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireBroadcastStore(req, res);
      if (!store) return;
      const parsed = CreateBroadcastSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid broadcast payload',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }

      const incident = newsItems.find(
        (item) =>
          item.id === parsed.data.linkedIncidentId &&
          !item.isFilteredOut &&
          !item.isDuplicateDropped
      );
      if (!incident) {
        res.status(404).json({ error: 'Linked active disruption incident not found.' });
        return;
      }

      try {
        const broadcast = await store.createBroadcast(
          {
            title: parsed.data.title,
            message: parsed.data.message,
            priority: parsed.data.priority,
            departmentIds: parsed.data.departmentIds,
            publishImmediately: parsed.data.publishImmediately,
          },
          {
            id: incident.id,
            headline: incident.headline,
            severity: incident.severity,
            airports: incident.impactedAirports || [],
          },
          {
            username: req.user!.username,
            role: req.user!.role,
          }
        );
        broadcastSSE('BROADCAST_UPDATED', {
          type: broadcast.status === 'PUBLISHED' ? 'BROADCAST_PUBLISHED' : 'BROADCAST_DRAFT_CREATED',
          broadcastId: broadcast.id,
        });
        res.status(201).json({ broadcast });
      } catch (err) {
        next(err);
      }
    }
  );

  app.patch(
    '/api/broadcasts/:id',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireBroadcastStore(req, res);
      if (!store) return;
      const broadcastId = String(req.params.id || '').trim();
      if (!broadcastId || broadcastId.length > 64) {
        res.status(400).json({ error: 'Invalid broadcast ID.' });
        return;
      }
      const parsed = UpdateBroadcastDraftSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid draft broadcast update payload',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }
      try {
        const broadcast = await store.updateDraftBroadcast(broadcastId, parsed.data, {
          username: req.user!.username,
          role: req.user!.role,
        });
        broadcastSSE('BROADCAST_UPDATED', { type: 'BROADCAST_DRAFT_UPDATED', broadcastId: broadcast.id });
        res.json({ broadcast });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/broadcasts/:id/publish',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireBroadcastStore(req, res);
      if (!store) return;
      const broadcastId = String(req.params.id || '').trim();
      if (!broadcastId || broadcastId.length > 64) {
        res.status(400).json({ error: 'Invalid broadcast ID.' });
        return;
      }
      try {
        const broadcast = await store.publishBroadcast(broadcastId, {
          username: req.user!.username,
          role: req.user!.role,
        });
        broadcastSSE('BROADCAST_UPDATED', { type: 'BROADCAST_PUBLISHED', broadcastId: broadcast.id });
        res.json({ broadcast });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/broadcasts/:id/cancel',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireBroadcastStore(req, res);
      if (!store) return;
      const broadcastId = String(req.params.id || '').trim();
      if (!broadcastId || broadcastId.length > 64) {
        res.status(400).json({ error: 'Invalid broadcast ID.' });
        return;
      }
      const parsed = CancelBroadcastSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid broadcast cancellation payload',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }
      try {
        const broadcast = await store.cancelBroadcast(broadcastId, parsed.data.reason, {
          username: req.user!.username,
          role: req.user!.role,
        });
        broadcastSSE('BROADCAST_UPDATED', { type: 'BROADCAST_CANCELLED', broadcastId: broadcast.id });
        res.json({ broadcast });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/broadcasts/:id/view',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireBroadcastStore(req, res);
      if (!store) return;
      const broadcastId = String(req.params.id || '').trim();
      if (!broadcastId || broadcastId.length > 64) {
        res.status(400).json({ error: 'Invalid broadcast ID.' });
        return;
      }
      const parsed = ViewBroadcastSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid department view payload',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }
      try {
        const broadcast = await store.markBroadcastViewed(broadcastId, parsed.data.departmentId, {
          username: req.user!.username,
          role: req.user!.role,
        });
        broadcastSSE('BROADCAST_UPDATED', { type: 'BROADCAST_VIEWED', broadcastId: broadcast.id });
        res.json({ broadcast });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/broadcasts/:id/acknowledge',
    validateOriginAndCsrf,
    dispatchLimiter,
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireBroadcastStore(req, res);
      if (!store) return;
      const broadcastId = String(req.params.id || '').trim();
      if (!broadcastId || broadcastId.length > 64) {
        res.status(400).json({ error: 'Invalid broadcast ID.' });
        return;
      }
      const parsed = AcknowledgeBroadcastSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Invalid acknowledgement payload',
          details: parsed.error.issues.map((i) => i.message),
        });
        return;
      }
      try {
        const broadcast = await store.acknowledgeBroadcast(
          broadcastId,
          {
            departmentId: parsed.data.departmentId,
            responseNote: parsed.data.responseNote,
            markCompleted: parsed.data.markCompleted,
          },
          {
            username: req.user!.username,
            role: req.user!.role,
          }
        );
        broadcastSSE('BROADCAST_UPDATED', { type: 'BROADCAST_ACKNOWLEDGED', broadcastId: broadcast.id });
        res.json({ broadcast });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/broadcasts/:id/audit',
    authManager.requireAuth,
    authManager.requireRole('OPERATOR'),
    async (req: Request, res: Response, next: NextFunction) => {
      const store = requireBroadcastStore(req, res);
      if (!store) return;
      const broadcastId = String(req.params.id || '').trim();
      if (!broadcastId || broadcastId.length > 64) {
        res.status(400).json({ error: 'Invalid broadcast ID.' });
        return;
      }
      try {
        const auditLogs = await store.getBroadcastAuditLogs(broadcastId);
        res.json({ auditLogs });
      } catch (err) {
        next(err);
      }
    }
  );

  // Unmatched API endpoints return JSON 404 instead of falling through to SPA HTML
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Centralized Error Handler — hides stack traces, PII, and internal secrets
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof BroadcastStoreError || err instanceof UserStoreError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    if (err instanceof PollTimeoutError) {
      res.status(504).json({ error: err.message });
      return;
    }
    if (err instanceof ScanCancelledError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
      res.status(400).json({ error: 'Malformed JSON request body.' });
      return;
    }
    if (err instanceof ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.issues.map((i) => i.message) });
      return;
    }

    const safeMessage = sanitizeSecretText(err instanceof Error ? err.message : String(err));
    console.error('[SkyAlert Server] Request error:', safeMessage);
    res.status(500).json({ error: 'Internal server error.' });
  });

  const stopTimers = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const entry of Array.from(sseClients.values())) {
      closeSseClient(entry);
    }
  };

  return {
    app,
    authManager,
    stopTimers,
    runPollWithLock,
    getTrackedIncidentsSnapshot: () => Array.from(trackedIncidents.values()),
  };
}

export async function mountFrontendRoutes(
  app: express.Express,
  isProduction: boolean,
  distPath = path.join(__dirname, 'dist')
): Promise<{ closeFrontend?: () => Promise<void> }> {
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'API endpoint not found.' });
        return;
      }
      vite.middlewares(req, res, next);
    });
    return {
      closeFrontend: () => vite.close(),
    };
  }

  app.use(express.static(distPath));
  app.get('*', (req: Request, res: Response) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) {
      res.status(404).json({ error: 'API endpoint not found.' });
      return;
    }
    res.sendFile(path.join(distPath, 'index.html'));
  });
  return {};
}

export async function startServer() {
  const port = Number(process.env.PORT) || 3000;
  const { app, authManager, runPollWithLock } = createApp();
  const isProduction = process.env.NODE_ENV === 'production';

  await mountFrontendRoutes(app, isProduction);

  app.listen(port, '0.0.0.0', () => {
    console.log(`SkyAlert live flight disruption system running on 0.0.0.0:${port} [${process.env.NODE_ENV || 'development'}]`);
    if (!authManager.hasAdminAccount()) {
      console.warn('[SkyAlert] Notice: Admin credentials are not configured in environment variables (SKYALERT_ADMIN_PASSCODE).');
    }
    if (daemonConfig.systemArmed) {
      runPollWithLock()
        .then((outcome) => {
          if (!outcome.busy) {
            console.log(
              `[SkyAlert] Initial live feed scan complete (${outcome.result.scannedSources.length} verified feeds): ${outcome.result.newlyAdded.length} active alert(s) ingested.`
            );
          }
        })
        .catch((err) => {
          console.warn('[SkyAlert] Initial live feed scan notice:', sanitizeSecretText(err instanceof Error ? err.message : String(err)));
        });
    }
  });
}

function isExecutedAsMainModule(): boolean {
  if (
    typeof process === 'undefined' ||
    !Array.isArray(process.argv) ||
    !process.argv[1] ||
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.VITEST)
  ) {
    return false;
  }
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === __filename;
  }
}

if (isExecutedAsMainModule()) {
  startServer().catch((err) => {
    console.error('Fatal server startup error:', sanitizeSecretText(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}

