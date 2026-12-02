import dns from 'node:dns';
import type { Express } from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server.js';
import { safeOutboundHttpsRequest } from '../src/server/ssrf.js';
import { redactDaemonConfig } from '../src/server/redaction.js';
import { SystemHeader } from '../src/components/SystemHeader.js';
import { WallboardView } from '../src/components/WallboardView.js';
import type { IngestedNewsItem, WallboardPayload } from '../src/types/alert.js';
import {
  computeWallboardOverview,
  deriveVerificationState,
  extractAffectedAirlines,
  formatDelayCancellationSummary,
  isWallboardDataStale,
  projectWallboardIncident,
  resolveAirportInfo,
  sortManagementAttentionIncidents,
} from '../src/utils/wallboardUtils.js';

const SAME_ORIGIN_HOST = 'localhost:3000';
const SAME_ORIGIN = 'http://localhost:3000';

function postWithCsrf(agent: ReturnType<typeof request>, path: string, token?: string) {
  const req = agent
    .post(path)
    .set('Host', SAME_ORIGIN_HOST)
    .set('Origin', SAME_ORIGIN)
    .set('X-Requested-With', 'SkyAlert-UI');
  if (token) {
    req.set('Authorization', `Bearer ${token}`);
  }
  return req;
}

async function loginAs(app: Express, passcode: string, username: string): Promise<string> {
  const res = await request(app)
    .post('/api/auth/login')
    .set('Host', SAME_ORIGIN_HOST)
    .set('Origin', SAME_ORIGIN)
    .set('X-Requested-With', 'SkyAlert-UI')
    .send({ username, passcode });
  expect(res.status).toBe(200);
  expect(res.body.token).toBeTruthy();
  return res.body.token as string;
}

function makeSampleNewsItem(overrides: Partial<IngestedNewsItem> = {}): IngestedNewsItem {
  return {
    id: 'ITEM-TEST-1',
    headline: 'Severe Ground Stop at London Heathrow affecting British Airways',
    summary: 'ATC flow restriction issued at LHR due to dense fog; British Airways short-haul departures held.',
    source: 'FAA NAS Status & Eurocontrol NOP',
    sourceCategory: 'INFRASTRUCTURE',
    publishedAt: '2026-11-29T10:00:00.000Z',
    ingestedAt: '2026-11-29T10:05:00.000Z',
    incidentFingerprint: 'FP-TEST-1',
    hasSeverityChanged: true,
    isDuplicateDropped: false,
    evaluated: true,
    priorityScore: 95,
    severity: 'CRITICAL',
    status: 'ACTIVE',
    isFilteredOut: false,
    filterReason: 'Internal pipeline score threshold passed',
    estimatedDelayedFlights: 185,
    estimatedCancelledFlights: 34,
    avgDelayMinutes: 78,
    telemetrySource: 'FLIGHTAWARE_LIVE',
    verificationStatus: 'CROSS_VERIFIED',
    verifiedBy: ['Eurocontrol NOP', 'FAA NAS Status'],
    impactedAirports: ['LHR'],
    impactedFIRs: ['EGTT'],
    primaryCorridors: ['Transatlantic'],
    recommendedAction: 'Monitor Eurocontrol ATFCM slot updates.',
    notamCode: 'A1234/26',
    teamsDispatch: {
      dispatched: true,
      delivered: true,
      status: 'PROVIDER_CONFIRMED',
      responseDetail: '200 OK',
    },
    whatsAppDispatch: {
      dispatched: true,
      delivered: true,
      status: 'PROVIDER_CONFIRMED',
      responseDetail: 'Sent to +14155550100',
    },
    emailDispatch: {
      dispatched: false,
      delivered: false,
      status: 'NOT_CONFIGURED',
    },
    ...overrides,
  };
}

describe('Stage 2B Wallboard Unit & Projection Logic', () => {
  it('resolves known hubs and marks unknown airports honestly as Not yet verified', () => {
    const lhr = resolveAirportInfo('lhr');
    expect(lhr).toEqual({
      code: 'LHR',
      name: 'London Heathrow Airport',
      city: 'London',
      country: 'United Kingdom',
      region: 'Europe & N. Atlantic',
    });

    const unknown = resolveAirportInfo('ZZZ');
    expect(unknown.code).toBe('ZZZ');
    expect(unknown.country).toBe('Not yet verified');
    expect(unknown.city).toBe('Not yet verified');
  });

  it('extracts airlines only when explicitly named and returns empty array otherwise', () => {
    expect(
      extractAffectedAirlines({
        headline: 'Lufthansa and Air France cancel Frankfurt departures',
        summary: 'Operations disrupted.',
        source: 'Reuters',
      })
    ).toEqual(['Lufthansa', 'Air France']);

    expect(
      extractAffectedAirlines({
        headline: 'Runway closure reported at Brussels Airport',
        summary: 'Snow clearing underway across main runway.',
        source: 'Aviation Wire',
      })
    ).toEqual([]);
  });

  it('maps verification states without promoting manual or single-feed reports to CONFIRMED', () => {
    expect(
      deriveVerificationState({ status: 'ACTIVE', verificationStatus: 'CROSS_VERIFIED', isManualEntry: false })
        .verificationState
    ).toBe('CONFIRMED');
    expect(
      deriveVerificationState({ status: 'ACTIVE', verificationStatus: 'MULTI_WIRE_CONFIRMED', isManualEntry: false })
        .verificationState
    ).toBe('CONFIRMED');
    expect(
      deriveVerificationState({ status: 'ACTIVE', verificationStatus: 'OFFICIAL_PRIMARY', isManualEntry: false })
        .verificationState
    ).toBe('CONFIRMED');
    expect(
      deriveVerificationState({ status: 'ACTIVE', verificationStatus: 'MANUAL_UNVERIFIED', isManualEntry: true })
        .verificationState
    ).toBe('UNDER_VERIFICATION');
    expect(
      deriveVerificationState({ status: 'ACTIVE', verificationStatus: undefined, isManualEntry: false })
        .verificationState
    ).toBe('REPORTED');
    expect(
      deriveVerificationState({ status: 'RESOLVED', verificationStatus: 'CROSS_VERIFIED', isManualEntry: false })
        .verificationState
    ).toBe('RESOLVED');
  });

  it('renders Not yet verified instead of fake zeroes for unverified or estimated delay telemetry', () => {
    const live = formatDelayCancellationSummary({
      telemetrySource: 'FLIGHTAWARE_LIVE',
      estimatedDelayedFlights: 120,
      estimatedCancelledFlights: 14,
      avgDelayMinutes: 55,
    });
    expect(live.verified).toBe(true);
    expect(live.text).toContain('120 delayed');
    expect(live.text).toContain('14 cancelled');
    expect(live.text).toContain('Verified Live Telemetry');

    const headlineReported = formatDelayCancellationSummary({
      telemetrySource: 'HEADLINE_REPORTED',
      estimatedDelayedFlights: 60,
      estimatedCancelledFlights: 0,
      avgDelayMinutes: 0,
    });
    expect(headlineReported.verified).toBe(false);
    expect(headlineReported.text).toBe('Reported: ~60 delayed');
    expect(headlineReported.cancelled).toBeNull();

    const estimated = formatDelayCancellationSummary({
      telemetrySource: 'ESTIMATED',
      estimatedDelayedFlights: 0,
      estimatedCancelledFlights: 0,
      avgDelayMinutes: 0,
    });
    expect(estimated.verified).toBe(false);
    expect(estimated.text).toBe('Not yet verified');
    expect(estimated.delayed).toBeNull();
    expect(estimated.cancelled).toBeNull();

    const manualUnverified = formatDelayCancellationSummary({
      telemetrySource: 'MANUAL_UNVERIFIED',
      estimatedDelayedFlights: 95,
      estimatedCancelledFlights: 12,
      avgDelayMinutes: 40,
    });
    expect(manualUnverified.verified).toBe(false);
    expect(manualUnverified.text).toBe('Not yet verified');
  });

  it('strips internal scores, filter reasons, and dispatch receipts when projecting WallboardIncident', () => {
    const raw = makeSampleNewsItem();
    const projected = projectWallboardIncident(raw) as unknown as Record<string, unknown>;

    expect(projected.id).toBe('ITEM-TEST-1');
    expect(projected.verificationState).toBe('CONFIRMED');
    expect(projected.affectedAirlines).toEqual(['British Airways']);
    expect(projected.filterReason).toBeUndefined();
    expect(projected.priorityScore).toBeUndefined();
    expect(projected.teamsDispatch).toBeUndefined();
    expect(projected.whatsAppDispatch).toBeUndefined();
    expect(projected.emailDispatch).toBeUndefined();
  });

  it('sorts Management Attention by severity, verification status, and verified flight impact, excluding RESOLVED', () => {
    const criticalUnverified = projectWallboardIncident(
      makeSampleNewsItem({
        id: 'INC-CRIT-MAN',
        severity: 'CRITICAL',
        isManualEntry: true,
        verificationStatus: 'MANUAL_UNVERIFIED',
        telemetrySource: 'MANUAL_UNVERIFIED',
      })
    );
    const criticalConfirmed = projectWallboardIncident(
      makeSampleNewsItem({
        id: 'INC-CRIT-CONF',
        severity: 'CRITICAL',
        verificationStatus: 'CROSS_VERIFIED',
        telemetrySource: 'FLIGHTAWARE_LIVE',
      })
    );
    const highConfirmed = projectWallboardIncident(
      makeSampleNewsItem({
        id: 'INC-HIGH-CONF',
        severity: 'HIGH',
        verificationStatus: 'OFFICIAL_PRIMARY',
        telemetrySource: 'FLIGHTAWARE_LIVE',
      })
    );
    const resolvedCritical = projectWallboardIncident(
      makeSampleNewsItem({
        id: 'INC-RES',
        severity: 'CRITICAL',
        status: 'RESOLVED',
        resolvedAt: '2026-11-29T11:00:00.000Z',
      })
    );

    const sorted = sortManagementAttentionIncidents([
      highConfirmed,
      resolvedCritical,
      criticalUnverified,
      criticalConfirmed,
    ]);
    expect(sorted.map((i) => i.id)).toEqual(['INC-CRIT-CONF', 'INC-CRIT-MAN', 'INC-HIGH-CONF']);

    const overview = computeWallboardOverview([
      criticalConfirmed,
      highConfirmed,
      resolvedCritical,
    ]);
    expect(overview.criticalCount).toBe(1);
    expect(overview.highCount).toBe(1);
    expect(overview.resolvedCount).toBe(1);
    expect(overview.affectedAirportCodes).toEqual(['LHR']);
    expect(overview.affectedAirlines).toEqual(['British Airways']);
  });

  it('detects stale refresh state cleanly', () => {
    const nowMs = Date.parse('2026-11-29T12:00:00.000Z');
    expect(isWallboardDataStale(null, 20, nowMs)).toBe(true);
    expect(isWallboardDataStale('2026-11-29T11:59:30.000Z', 20, nowMs)).toBe(false);
    expect(isWallboardDataStale('2026-11-29T11:55:00.000Z', 20, nowMs)).toBe(true);
  });
});

describe('Stage 2B Wallboard API Security, RBAC & Freshness Integration', () => {
  const ADMIN_PASS = 'Admin-Wallboard-Pass-2026!';
  const OP_PASS = 'Operator-Wallboard-Pass-2026!';
  const VIEW_PASS = 'Viewer-Wallboard-Pass-2026!';
  const SESSION_SECRET = 'stage2b-wallboard-session-secret-32chars!!';

  let lookupSpy: ReturnType<typeof vi.spyOn>;
  const cleanupCallbacks: Array<() => void> = [];

  beforeEach(() => {
    lookupSpy = vi.spyOn(dns.promises, 'lookup').mockImplementation(async () => {
      return [{ address: '52.114.76.1', family: 4 }] as never;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    lookupSpy.mockRestore();
    while (cleanupCallbacks.length > 0) {
      cleanupCallbacks.pop()?.();
    }
  });

  function buildTestApp(overrides: Parameters<typeof createApp>[0] = {}) {
    const created = createApp({
      adminPasscode: ADMIN_PASS,
      operatorPasscode: OP_PASS,
      viewerPasscode: VIEW_PASS,
      sessionSecret: SESSION_SECRET,
      enableAutoPolling: false,
      resetStateOnCreate: true,
      skipDiskConfig: true,
      ...overrides,
    });
    cleanupCallbacks.push(created.stopTimers);
    return created;
  }

  it('exposes /api/wallboard read-only without login, strips secrets/config/audit/receipts, and keeps /api/system, /api/stream, and writes protected', async () => {
    const { app } = buildTestApp({
      outboundRequestFn: vi.fn(async () => ({
        ok: true,
        status: 200,
        bodyText: '1',
      })) as unknown as typeof safeOutboundHttpsRequest,
    });

    const unauthRes = await request(app).get('/api/wallboard');
    expect(unauthRes.status).toBe(200);
    expect(Array.isArray(unauthRes.body.incidents)).toBe(true);

    // Protected console, stream, and mutations remain fail-closed unauthenticated
    expect((await request(app).get('/api/system')).status).toBe(401);
    expect((await request(app).get('/api/stream')).status).toBe(401);
    expect((await postWithCsrf(request(app), '/api/system/ingest').send({ headline: 'Test' })).status).toBe(401);

    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');
    const viewerToken = await loginAs(app, VIEW_PASS, 'viewer');

    // Configure sensitive webhook secret so we can prove /api/wallboard never leaks config or secrets
    const cfgRes = await postWithCsrf(request(app), '/api/system/config', adminToken).send({
      msTeamsWebhookUrl: 'https://contoso.webhook.office.com/webhookb2/secret-id/IncomingWebhook/xyz',
      whatsAppPhone: '+14155550199',
    });
    expect(cfgRes.status).toBe(200);

    // Ingest one operational alert and one filtered noise alert
    const ingestOperational = await postWithCsrf(request(app), '/api/system/ingest', opToken).send({
      headline: 'Typhoon warning triggers ground stop at HKG affecting Cathay Pacific',
      summary: 'Hong Kong Observatory Signal No. 8 closes departures at HKG.',
      source: 'Operations Desk',
      category: 'METEOROLOGY',
    });
    expect(ingestOperational.status).toBe(200);

    const ingestNoise = await postWithCsrf(request(app), '/api/system/ingest', opToken).send({
      headline: 'Airline announces frequent flyer dining loyalty rewards menu',
      summary: 'Marketing promotion for summer lounge dining.',
      source: 'Wire',
      category: 'NEWS_WIRE',
    });
    expect(ingestNoise.status).toBe(200);
    expect(ingestNoise.body.item.isFilteredOut).toBe(true);

    // Anonymous /api/wallboard read-only access receives operational incident without leaking secrets/audit/notes
    const anonWallboardRes = await request(app).get('/api/wallboard');
    expect(anonWallboardRes.status).toBe(200);

    const payload = anonWallboardRes.body as WallboardPayload;
    expect(payload.systemArmed).toBe(true);
    expect(Array.isArray(payload.incidents)).toBe(true);
    expect(payload.incidents).toHaveLength(1);
    expect(payload.incidents[0].primaryAirport?.code).toBe('HKG');
    expect(payload.incidents[0].verificationState).toBe('UNDER_VERIFICATION');
    expect(payload.incidents[0].delayCancellationSummary).toBe('Not yet verified');
    expect(payload.incidents[0].affectedAirlines).toEqual(['Cathay Pacific']);

    // Verify strict absence of config, secrets, operator identities, or internal fields
    const rawJson = JSON.stringify(payload);
    expect(rawJson).not.toContain('webhook.office.com');
    expect(rawJson).not.toContain('+14155550199');
    expect(rawJson).not.toContain('teamsDispatch');
    expect(rawJson).not.toContain('whatsAppDispatch');
    expect(rawJson).not.toContain('emailDispatch');
    expect(rawJson).not.toContain('filterReason');
    expect(rawJson).not.toContain('priorityScore');
    expect(rawJson).not.toContain('auditHistory');
    expect(rawJson).not.toContain('createdBy');
    expect((payload as unknown as Record<string, unknown>).config).toBeUndefined();

    // Logout immediately revokes viewer token for protected routes (/api/system)
    const logoutRes = await postWithCsrf(request(app), '/api/auth/logout', viewerToken).send({});
    expect(logoutRes.status).toBe(200);

    const afterLogout = await request(app)
      .get('/api/system')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(afterLogout.status).toBe(401);
  });

  it('tracks lastSuccessfulRefreshAt, stale error flags, and reset state accurately across polls', async () => {
    let shouldFailScan = false;
    const { app } = buildTestApp({
      outboundRequestFn: vi.fn(async () => ({
        ok: true,
        status: 200,
        bodyText: '1',
      })) as unknown as typeof safeOutboundHttpsRequest,
      pollExecutor: async () => {
        if (shouldFailScan) {
          throw new Error('Upstream aviation wire unavailable');
        }
        return {
          newlyAdded: [],
          updatedCount: 0,
          autoResolvedCount: 0,
          scannedSources: ['FAA NAS Status', 'NOAA NHC'],
        };
      },
    });

    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const viewerToken = await loginAs(app, VIEW_PASS, 'viewer');

    // Before first scan completes -> stale & null refresh timestamp
    const initialRes = await request(app)
      .get('/api/wallboard')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(initialRes.status).toBe(200);
    expect(initialRes.body.lastSuccessfulRefreshAt).toBeNull();
    expect(initialRes.body.isStale).toBe(true);

    // Complete a poll -> fresh timestamp & not stale
    const pollRes = await postWithCsrf(request(app), '/api/system/fetch-live-feeds', adminToken).send({});
    expect(pollRes.status).toBe(200);

    const freshRes = await request(app)
      .get('/api/wallboard')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(freshRes.status).toBe(200);
    expect(freshRes.body.lastSuccessfulRefreshAt).toBeTruthy();
    expect(freshRes.body.lastScanError).toBeNull();
    expect(freshRes.body.isStale).toBe(false);

    // Pause polling -> wallboard reports stale/paused
    const pauseRes = await postWithCsrf(request(app), '/api/system/config', adminToken).send({
      systemArmed: false,
    });
    expect(pauseRes.status).toBe(200);

    const pausedWallboard = await request(app)
      .get('/api/wallboard')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(pausedWallboard.body.systemArmed).toBe(false);
    expect(pausedWallboard.body.isStale).toBe(true);

    // Re-arm and simulate scan error -> error surfaced and marked stale
    await postWithCsrf(request(app), '/api/system/config', adminToken).send({ systemArmed: true });
    shouldFailScan = true;
    const failedPoll = await postWithCsrf(request(app), '/api/system/fetch-live-feeds', adminToken).send({});
    expect(failedPoll.status).toBe(500);

    const errWallboard = await request(app)
      .get('/api/wallboard')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(errWallboard.body.lastScanError).toContain('Upstream aviation wire unavailable');
    expect(errWallboard.body.isStale).toBe(true);

    // System reset clears incidents and scan telemetry cleanly
    shouldFailScan = false;
    const resetRes = await postWithCsrf(request(app), '/api/system/reset', adminToken).send({});
    expect(resetRes.status).toBe(200);

    const resetWallboard = await request(app)
      .get('/api/wallboard')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(resetWallboard.body.incidents).toEqual([]);
    expect(resetWallboard.body.lastScanError).toBeNull();
  });
});

describe('Stage 2B WallboardView & Navigation UI States', () => {
  it('renders populated wallboard cleanly with verification honesty and zero admin/secret controls', () => {
    const confirmedIncident = projectWallboardIncident(
      makeSampleNewsItem({
        id: 'WB-1',
        severity: 'CRITICAL',
        verificationStatus: 'CROSS_VERIFIED',
        telemetrySource: 'FLIGHTAWARE_LIVE',
      })
    );
    const unverifiedIncident = projectWallboardIncident(
      makeSampleNewsItem({
        id: 'WB-2',
        headline: 'Terminal power outage reported at Brussels Airport',
        summary: 'Operations team investigating terminal electrical fault at BRU.',
        source: 'Manual Ops Desk',
        severity: 'HIGH',
        isManualEntry: true,
        verificationStatus: 'MANUAL_UNVERIFIED',
        telemetrySource: 'MANUAL_UNVERIFIED',
        estimatedDelayedFlights: 0,
        estimatedCancelledFlights: 0,
        avgDelayMinutes: 0,
        impactedAirports: ['BRU'],
        verifiedBy: [],
      })
    );

    const payload: WallboardPayload = {
      generatedAt: '2026-11-29T10:10:00.000Z',
      lastSuccessfulRefreshAt: '2026-11-29T10:09:45.000Z',
      lastScanAttemptAt: '2026-11-29T10:09:45.000Z',
      lastScanError: null,
      isPolling: false,
      systemArmed: true,
      pollingIntervalSeconds: 20,
      isStale: false,
      incidents: [confirmedIncident, unverifiedIncident],
    };

    const viewerHtml = renderToStaticMarkup(
      React.createElement(WallboardView, {
        payload,
        loading: false,
        error: null,
        lastClientSyncAt: new Date().toISOString(),
        canAccessConsole: false,
        onRefresh: () => undefined,
        onNavigateToConsole: () => undefined,
        onLogout: () => undefined,
      })
    );

    expect(viewerHtml).toContain('BCD Global Operations');
    expect(viewerHtml).toContain('London Heathrow Airport');
    expect(viewerHtml).toContain('Brussels Airport');
    expect(viewerHtml).toContain('CONFIRMED');
    expect(viewerHtml).toContain('UNDER VERIFICATION');
    expect(viewerHtml).toContain('185 delayed · 34 cancelled');
    expect(viewerHtml).toContain('Not yet verified');
    expect(viewerHtml).toContain('British Airways');
    expect(viewerHtml).toContain('Management Attention');
    expect(viewerHtml).toContain('Full Screen');
    expect(viewerHtml).not.toContain('>Console<');
    expect(viewerHtml).not.toContain('Ingest Alert');
    expect(viewerHtml).not.toContain('Pipeline &amp; Threshold');
    expect(viewerHtml).not.toContain('Push to Teams');
  });

  it('renders empty, loading, stale, and error states cleanly without fabricating data', () => {
    const emptyPayload: WallboardPayload = {
      generatedAt: '2026-11-29T10:10:00.000Z',
      lastSuccessfulRefreshAt: '2026-11-29T10:09:50.000Z',
      lastScanAttemptAt: '2026-11-29T10:09:50.000Z',
      lastScanError: null,
      isPolling: false,
      systemArmed: true,
      pollingIntervalSeconds: 20,
      isStale: false,
      incidents: [],
    };

    const emptyHtml = renderToStaticMarkup(
      React.createElement(WallboardView, {
        payload: emptyPayload,
        loading: false,
        error: null,
        lastClientSyncAt: new Date().toISOString(),
        canAccessConsole: true,
        onRefresh: () => undefined,
        onNavigateToConsole: () => undefined,
        onLogout: () => undefined,
      })
    );
    expect(emptyHtml).toContain('No Active Global Disruptions');
    expect(emptyHtml).toContain('Operations Stable');
    expect(emptyHtml).toContain('Console');

    const loadingHtml = renderToStaticMarkup(
      React.createElement(WallboardView, {
        payload: null,
        loading: true,
        error: null,
        lastClientSyncAt: null,
        canAccessConsole: false,
        onRefresh: () => undefined,
        onNavigateToConsole: () => undefined,
        onLogout: () => undefined,
      })
    );
    expect(loadingHtml).toContain('Loading incident cards');
    expect(loadingHtml).toContain('Awaiting initial scan');

    const errorHtml = renderToStaticMarkup(
      React.createElement(WallboardView, {
        payload: { ...emptyPayload, isStale: true, lastScanError: 'Feed timeout' },
        loading: false,
        error: 'Network sync interrupted',
        lastClientSyncAt: null,
        canAccessConsole: false,
        onRefresh: () => undefined,
        onNavigateToConsole: () => undefined,
        onLogout: () => undefined,
      })
    );
    expect(errorHtml).toContain('SYNC ERROR');
    expect(errorHtml).toContain('Network sync interrupted');
  });

  it('renders Wallboard navigation entry in SystemHeader', () => {
    const publicConfig = redactDaemonConfig({
      teamsEnabled: true,
      msTeamsWebhookUrl: '',
      whatsAppEnabled: false,
      whatsAppMethod: 'OPENWA',
      whatsAppPhone: '',
      whatsAppCallMeBotApiKey: '',
      whatsAppCustomWebhookUrl: '',
      openWaServerUrl: '',
      openWaSessionId: 'default',
      openWaApiKey: '',
      openWaChatId: '',
      autoDispatchWhatsApp: false,
      emailEnabled: false,
      emailRecipients: '',
      emailSender: '',
      emailSmtpHost: '',
      autoDispatchEmail: false,
      systemArmed: true,
      pollingIntervalSeconds: 20,
      minSeverity: 'MEDIUM',
      minFlightImpact: 40,
      soundAlertEnabled: false,
      autoDispatchTeams: false,
      dedupEnabled: true,
    });

    const headerHtml = renderToStaticMarkup(
      React.createElement(SystemHeader, {
        config: publicConfig,
        stats: {
          daemonStatus: 'RUNNING',
          uptimeSeconds: 10,
          totalNewsIngested: 0,
          passedToTeamsCount: 0,
          droppedNoiseCount: 0,
          droppedDuplicateCount: 0,
          criticalPushed: 0,
          highPushed: 0,
          mediumPushed: 0,
          teamsDispatches: 0,
          whatsAppDispatches: 0,
          emailDispatches: 0,
        },
        currentUser: { username: 'viewer', role: 'VIEWER', expiresAt: '2026-11-29T18:00:00.000Z' },
        isPolling: false,
        onToggleArmed: () => undefined,
        onToggleSound: () => undefined,
        onTriggerPoll: () => undefined,
        onFetchLiveFeeds: () => undefined,
        onOpenConfigModal: () => undefined,
        onOpenIngestModal: () => undefined,
        onResetSystem: () => undefined,
        onLogout: () => undefined,
        onOpenWallboard: () => undefined,
      })
    );

    expect(headerHtml).toContain('Wallboard');
    expect(headerHtml).toContain('SkyAlert');
  });
});
