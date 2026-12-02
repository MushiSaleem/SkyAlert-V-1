import 'dotenv/config';
import { inArray } from 'drizzle-orm';
import type { Express } from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server.js';
import { db, isSqlConfigured } from '../src/db/index.js';
import { createPgBroadcastStore } from '../src/db/broadcastStore.js';
import { broadcastAuditLogs, broadcasts, departments, opsUsers } from '../src/db/schema.js';
import { createInMemoryUserStore } from '../src/db/userStore.js';
import { NewsStreamView } from '../src/components/NewsStreamView.js';
import { SystemHeader } from '../src/components/SystemHeader.js';
import { WallboardView } from '../src/components/WallboardView.js';
import {
  buildTeamsAdaptiveCard,
  buildTeamsMessageCard,
  formatWhatsAppNotification,
} from '../src/utils/notificationFormatters.js';
import type { IngestedNewsItem, PublicSystemDaemonConfig, WallboardPayload } from '../src/types/alert.js';

const SAME_ORIGIN_HOST = 'localhost:3000';
const SAME_ORIGIN = 'http://localhost:3000';
const ADMIN_PASS = 'Admin-AutoPipeline-Pass-2026!';
const SESSION_SECRET = 'automated-pipeline-session-secret-32c!!';

function withCsrf(
  reqBuilder: ReturnType<ReturnType<typeof request>['post']>,
  token?: string
) {
  reqBuilder
    .set('Host', SAME_ORIGIN_HOST)
    .set('Origin', SAME_ORIGIN)
    .set('X-Requested-With', 'SkyAlert-UI');
  if (token) {
    reqBuilder.set('Authorization', `Bearer ${token}`);
  }
  return reqBuilder;
}

interface FeedFixtures {
  faaXml?: string | Error | { status: number; body?: string };
  usgsJson?: Record<string, unknown> | Error | { status: number; body?: string };
  gdacsXml?: string | Error | { status: number; body?: string };
  hkoXml?: string | Error | { status: number; body?: string };
  nwsJson?: Record<string, unknown>;
  isigmetJson?: unknown[];
  newsWireXml?: string | Error | { status: number; body?: string };
}

function makeFeedStub(fixtures: FeedFixtures) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    const toResponse = (
      val: unknown,
      contentType = 'application/xml'
    ): Response => {
      if (val instanceof Error) {
        throw val;
      }
      if (val && typeof val === 'object' && 'status' in val && typeof (val as { status: unknown }).status === 'number') {
        const obj = val as { status: number; body?: string };
        return new Response(obj.body || '', { status: obj.status, headers: { 'Content-Type': contentType } });
      }
      const bodyStr = typeof val === 'string' ? val : JSON.stringify(val);
      return new Response(bodyStr, { status: 200, headers: { 'Content-Type': contentType } });
    };

    if (url.includes('nasstatus.faa.gov')) {
      return toResponse(
        fixtures.faaXml ?? '<Airport_Status_Information></Airport_Status_Information>',
        'application/xml'
      );
    }
    if (url.includes('earthquake.usgs.gov')) {
      return toResponse(
        fixtures.usgsJson ?? { features: [] },
        'application/json'
      );
    }
    if (url.includes('gdacs.org')) {
      return toResponse(
        fixtures.gdacsXml ?? '<rss><channel></channel></rss>',
        'application/xml'
      );
    }
    if (url.includes('weather.gov.hk')) {
      return toResponse(
        fixtures.hkoXml ?? '<rss><channel><item><title>There is no warning in force.</title></item></channel></rss>',
        'application/xml'
      );
    }
    if (url.includes('nhc.noaa.gov')) {
      return new Response('<rss><channel><item><title>There are no tropical cyclones in this basin.</title></item></channel></rss>', {
        status: 200,
        headers: { 'Content-Type': 'application/xml' },
      });
    }
    if (url.includes('api.weather.gov')) {
      return toResponse(fixtures.nwsJson ?? { features: [] }, 'application/json');
    }
    if (url.includes('data.jma.go.jp')) {
      return new Response('<feed></feed>', { status: 200, headers: { 'Content-Type': 'application/xml' } });
    }
    if (url.includes('news.delta.com') || url.includes('iata.org')) {
      return new Response('<html><body>No waivers</body></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url.includes('volcano.si.edu')) {
      return new Response('<rss><channel></channel></rss>', { status: 200, headers: { 'Content-Type': 'application/xml' } });
    }
    if (url.includes('aviationweather.gov')) {
      return toResponse(fixtures.isigmetJson ?? [], 'application/json');
    }
    if (url.includes('news.google.com')) {
      return toResponse(
        fixtures.newsWireXml ?? '<rss><channel></channel></rss>',
        'application/xml'
      );
    }
    if (url.includes('flightaware.com')) {
      return new Response('Not found', { status: 404 });
    }
    return new Response('{}', { status: 404 });
  });
}

describe('SkyAlert Automated Disruption Intelligence Pipeline & Lifecycle', () => {
  const cleanupCallbacks: Array<() => void> = [];
  const createdDeptCodes: string[] = [];
  const createdBroadcastIds: string[] = [];
  const createdSqlUserKeys: string[] = [];

  afterEach(async () => {
    vi.unstubAllGlobals();
    while (cleanupCallbacks.length > 0) {
      cleanupCallbacks.pop()?.();
    }
    if (isSqlConfigured()) {
      if (createdBroadcastIds.length > 0) {
        const ids = createdBroadcastIds.splice(0, createdBroadcastIds.length);
        await db.delete(broadcastAuditLogs).where(inArray(broadcastAuditLogs.broadcastId, ids));
        await db.delete(broadcasts).where(inArray(broadcasts.id, ids));
      }
      if (createdDeptCodes.length > 0) {
        const codes = createdDeptCodes.splice(0, createdDeptCodes.length);
        await db.delete(departments).where(inArray(departments.code, codes));
      }
      if (createdSqlUserKeys.length > 0) {
        const keys = createdSqlUserKeys.splice(0, createdSqlUserKeys.length);
        await db.delete(opsUsers).where(inArray(opsUsers.userKey, keys));
      }
    }
  });

  function setupApp(withBroadcastStore = false) {
    const userStore = createInMemoryUserStore();
    const broadcastStore = withBroadcastStore && isSqlConfigured() ? createPgBroadcastStore(db) : null;
    const created = createApp({
      adminPasscode: ADMIN_PASS,
      sessionSecret: SESSION_SECRET,
      enableAutoPolling: false,
      resetStateOnCreate: true,
      skipDiskConfig: true,
      broadcastStore,
      userStore,
    });
    cleanupCallbacks.push(created.stopTimers);
    return { ...created, userStore, broadcastStore };
  }

  async function loginPin(app: Express, pin: string): Promise<string> {
    const res = await withCsrf(request(app).post('/api/auth/login')).send({ pin });
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    return res.body.token as string;
  }

  async function triggerLivePoll(app: Express, token: string) {
    const res = await withCsrf(request(app).post('/api/system/fetch-live-feeds'), token).send({});
    expect(res.status).toBe(200);
    return res.body;
  }

  it('1. ingests qualifying live disruptions with source attribution and timestamps without fabricating counts', async () => {
    const { app } = setupApp();
    const token = await loginPin(app, ADMIN_PASS);

    const stub = makeFeedStub({
      faaXml: `<Airport_Status_Information><Ground_Stop_List><Program><ARPT>ORD</ARPT><Reason>Snow/Ice</Reason><End_Time>23:30 UTC</End_Time></Program></Ground_Stop_List></Airport_Status_Information>`,
    });
    vi.stubGlobal('fetch', stub);

    await triggerLivePoll(app, token);

    const wb = await request(app).get('/api/wallboard');
    expect(wb.status).toBe(200);
    expect(wb.body.incidents.length).toBe(1);
    const inc = wb.body.incidents[0];
    expect(inc.severity).toBe('HIGH');
    expect(inc.sourceAttribution).toContain('FAA');
    expect(inc.verifiedBy.some((s: string) => s.includes('FAA'))).toBe(true);
    expect(inc.reportedAt).toBeTruthy();
    expect(inc.lastVerifiedAt).toBeTruthy();
    // Must NOT fabricate delayed/cancelled numbers when FlightAware/report has no count
    expect(inc.estimatedDelayedFlights).toBeNull();
    expect(inc.estimatedCancelledFlights).toBeNull();
    expect(inc.delayCancellationVerified).toBe(false);
    expect(inc.delayCancellationSummary).toBe('Not yet verified');
  });

  it('2. handles feed HTTP 500/network failures transparently via degradedFeeds without clearing active incidents', async () => {
    const { app } = setupApp();
    const token = await loginPin(app, ADMIN_PASS);

    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        faaXml: `<Airport_Status_Information><Ground_Stop_List><Program><ARPT>ORD</ARPT><Reason>Severe Weather</Reason></Program></Ground_Stop_List></Airport_Status_Information>`,
      })
    );
    await triggerLivePoll(app, token);

    // Next scan: FAA returns HTTP 500 and USGS throws network timeout
    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        faaXml: { status: 503, body: 'Service Unavailable' },
        usgsJson: new Error('ETIMEDOUT'),
      })
    );
    await triggerLivePoll(app, token);

    const wb = await request(app).get('/api/wallboard');
    expect(wb.status).toBe(200);
    expect(Array.isArray(wb.body.degradedFeeds)).toBe(true);
    expect(wb.body.degradedFeeds).toContain('FAA_NAS');
    expect(wb.body.degradedFeeds).toContain('USGS');
    // Active ORD alert must remain ACTIVE and NOT be wiped out on feed failure
    expect(wb.body.incidents.length).toBe(1);
    expect(wb.body.incidents[0].incidentStatus).toBe('ACTIVE');
  });

  it('3 & 4. quarantines PR/climate/GA NOTAM noise and blocks single-source unverified news wire rumors', async () => {
    const { app } = setupApp();
    const token = await loginPin(app, ADMIN_PASS);

    const nowRfc = new Date().toUTCString();
    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        faaXml: `<Airport_Status_Information>
          <Airport_Closure_List>
            <Airport><ARPT>ORD</ARPT><Reason>!ORD CLSD DLY 0500-1000 TRANSIENT GA ONLY!</Reason></Airport>
          </Airport_Closure_List>
        </Airport_Status_Information>`,
        newsWireXml: `<rss><channel>
          <item>
            <title>Delta Named No. 1 for Business Travelers for 16th Consecutive Year - BusinessWire</title>
            <source>BusinessWire</source>
            <pubDate>${nowRfc}</pubDate>
          </item>
          <item>
            <title>Unconfirmed airline schedule disruption rumor near regional hub - Unverified Blog</title>
            <source>Unverified Blog</source>
            <pubDate>${nowRfc}</pubDate>
          </item>
        </channel></rss>`,
      })
    );

    await triggerLivePoll(app, token);

    const wb = await request(app).get('/api/wallboard');
    expect(wb.status).toBe(200);
    expect(wb.body.incidents).toHaveLength(0);

    // Check internal system state ensures GA NOTAM ignored & PR/single-source blocked
    const sys = await request(app).get('/api/system').set('Authorization', `Bearer ${token}`);
    expect(sys.status).toBe(200);
    const items: IngestedNewsItem[] = sys.body.newsItems;
    expect(items.every((i) => i.isFilteredOut)).toBe(true);
  });

  it('5. correlates multiple independent sources for the same real-world disruption into ONE CROSS_VERIFIED card', async () => {
    const { app } = setupApp();
    const token = await loginPin(app, ADMIN_PASS);
    const nowRfc = new Date().toUTCString();

    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        usgsJson: {
          features: [
            {
              id: 'us7000japan1',
              properties: { place: '15 km ESE of Tokyo, Japan', mag: 6.8, time: Date.now(), tsunami: 1 },
              geometry: { coordinates: [139.8, 35.6, 20] },
            },
          ],
        },
        gdacsXml: `<rss xmlns:gdacs="http://www.gdacs.org"><channel>
          <item>
            <title>Red alert for earthquake M 6.8 in Honshu, Japan</title>
            <description>USGS and JMA seismic networks confirm strong shaking near Tokyo, Japan.</description>
            <pubDate>${nowRfc}</pubDate>
            <gdacs:eventtype>EQ</gdacs:eventtype>
            <gdacs:alertlevel>Red</gdacs:alertlevel>
            <gdacs:eventid>1429888</gdacs:eventid>
          </item>
        </channel></rss>`,
        faaXml: `<Airport_Status_Information><Ground_Stop_List><Program><ARPT>ORD</ARPT><Reason>ATC Radar Outage</Reason></Program></Ground_Stop_List></Airport_Status_Information>`,
        newsWireXml: `<rss><channel>
          <item>
            <title>FAA issues ground stop at ORD airport due to radar issue - Reuters</title>
            <source>Reuters</source>
            <pubDate>${nowRfc}</pubDate>
          </item>
        </channel></rss>`,
      })
    );

    await triggerLivePoll(app, token);

    const wb = await request(app).get('/api/wallboard');
    expect(wb.status).toBe(200);
    // Exactly 2 incidents total (1 Japan quake card, 1 ORD ground stop card), NOT 4 duplicate cards
    expect(wb.body.incidents).toHaveLength(2);

    const japanInc = wb.body.incidents.find((i: { headline: string }) => i.headline.includes('6.8'));
    const ordInc = wb.body.incidents.find((i: { impactedAirports?: string[]; affectedAirports?: Array<{ code: string }> }) =>
      i.affectedAirports?.some((a) => a.code === 'ORD')
    );

    expect(japanInc).toBeTruthy();
    expect(japanInc.severity).toBe('CRITICAL');
    expect(japanInc.verificationState).toBe('CONFIRMED');
    expect(japanInc.verifiedBy.length).toBeGreaterThanOrEqual(2);

    expect(ordInc).toBeTruthy();
    expect(ordInc.verificationState).toBe('CONFIRMED');
    expect(ordInc.verifiedBy.some((v: string) => v.includes('FAA'))).toBe(true);
    expect(ordInc.verifiedBy.some((v: string) => v.includes('Reuters'))).toBe(true);
  });

  it('6. displays ONLY HIGH and CRITICAL disruptions on active wallboard while holding MEDIUM/LOW below display threshold', async () => {
    const { app } = setupApp();
    const token = await loginPin(app, ADMIN_PASS);

    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        faaXml: `<Airport_Status_Information>
          <Ground_Delay_List>
            <Ground_Delay><ARPT>EWR</ARPT><Reason>Volume</Reason><Avg>25 minutes</Avg><Max>45 minutes</Max></Ground_Delay>
            <Ground_Delay><ARPT>SFO</ARPT><Reason>Low Ceilings</Reason><Avg>65 minutes</Avg><Max>110 minutes</Max></Ground_Delay>
          </Ground_Delay_List>
        </Airport_Status_Information>`,
      })
    );

    await triggerLivePoll(app, token);

    const wb = await request(app).get('/api/wallboard');
    expect(wb.status).toBe(200);
    // Only SFO (65m = HIGH) qualifies; EWR (25m = MEDIUM) is filtered out from active wallboard
    expect(wb.body.incidents).toHaveLength(1);
    expect(wb.body.incidents[0].affectedAirports[0].code).toBe('SFO');
    expect(wb.body.incidents[0].severity).toBe('HIGH');
  });

  it('7. automatically escalates HIGH -> CRITICAL and de-escalates HIGH -> MEDIUM out of active wallboard with audit log', async () => {
    const { app } = setupApp();
    const token = await loginPin(app, ADMIN_PASS);

    // Poll 1: SFO GDP 65m -> HIGH
    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        faaXml: `<Airport_Status_Information>
          <Ground_Delay_List>
            <Ground_Delay><ARPT>SFO</ARPT><Reason>Low Ceilings</Reason><Avg>65 minutes</Avg><Max>100 minutes</Max></Ground_Delay>
          </Ground_Delay_List>
        </Airport_Status_Information>`,
      })
    );
    await triggerLivePoll(app, token);

    let wb = await request(app).get('/api/wallboard');
    expect(wb.body.incidents).toHaveLength(1);
    expect(wb.body.incidents[0].severity).toBe('HIGH');

    // Poll 2: SFO GDP worsens to 135m -> CRITICAL
    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        faaXml: `<Airport_Status_Information>
          <Ground_Delay_List>
            <Ground_Delay><ARPT>SFO</ARPT><Reason>Low Ceilings</Reason><Avg>135 minutes</Avg><Max>180 minutes</Max></Ground_Delay>
          </Ground_Delay_List>
        </Airport_Status_Information>`,
      })
    );
    await triggerLivePoll(app, token);

    wb = await request(app).get('/api/wallboard');
    expect(wb.body.incidents).toHaveLength(1);
    expect(wb.body.incidents[0].severity).toBe('CRITICAL');

    // Poll 3: SFO GDP eases to 25m -> MEDIUM (below HIGH/CRITICAL wallboard threshold)
    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        faaXml: `<Airport_Status_Information>
          <Ground_Delay_List>
            <Ground_Delay><ARPT>SFO</ARPT><Reason>Low Ceilings</Reason><Avg>25 minutes</Avg><Max>40 minutes</Max></Ground_Delay>
          </Ground_Delay_List>
        </Airport_Status_Information>`,
      })
    );
    await triggerLivePoll(app, token);

    wb = await request(app).get('/api/wallboard');
    expect(wb.body.incidents).toHaveLength(0);

    // Verify Console state preserved the item + audit history rather than deleting it
    const sys = await request(app).get('/api/system').set('Authorization', `Bearer ${token}`);
    const sfo = sys.body.newsItems.find((i: IngestedNewsItem) => i.sourceFeedKey === 'FAA_NAS:GDP:SFO');
    expect(sfo).toBeTruthy();
    expect(sfo.severity).toBe('MEDIUM');
    expect(sfo.previousSeverity).toBe('CRITICAL');
    expect(sfo.isFilteredOut).toBe(true);
    expect(sfo.auditHistory.some((a: { action: string }) => a.action === 'ALERT_UPDATED')).toBe(true);
  });

  it('8. resolves active incident immediately in-place upon verified recovery bulletin', async () => {
    const { app } = setupApp();
    const token = await loginPin(app, ADMIN_PASS);
    const nowRfc = new Date().toUTCString();

    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        faaXml: `<Airport_Status_Information><Ground_Stop_List><Program><ARPT>ORD</ARPT><Reason>Weather</Reason></Program></Ground_Stop_List></Airport_Status_Information>`,
      })
    );
    await triggerLivePoll(app, token);

    // Poll 2: FAA GS cleared AND wire reports "ORD ground stop lifted as flights resume"
    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        faaXml: `<Airport_Status_Information></Airport_Status_Information>`,
        newsWireXml: `<rss><channel>
          <item>
            <title>ORD ground stop lifted as flights resume normal schedule - Reuters</title>
            <source>Reuters</source>
            <pubDate>${nowRfc}</pubDate>
          </item>
        </channel></rss>`,
      })
    );
    await triggerLivePoll(app, token);

    const wb = await request(app).get('/api/wallboard');
    expect(wb.body.incidents).toHaveLength(1);
    expect(wb.body.incidents[0].incidentStatus).toBe('RESOLVED');
    expect(wb.body.incidents[0].verificationState).toBe('RESOLVED');

    const sys = await request(app).get('/api/system').set('Authorization', `Bearer ${token}`);
    const ord = sys.body.newsItems.find((i: IngestedNewsItem) => i.sourceFeedKey === 'FAA_NAS:GS:ORD');
    expect(ord.status).toBe('RESOLVED');
    expect(ord.autoResolved).toBe(true);
    expect(ord.auditHistory.some((a: { action: string }) => a.action === 'ALERT_RESOLVED')).toBe(true);
  });

  it('9 & 10. requires sustained absence (>=2 clean polls) before non-destructive auto-resolve and never wipes on 1 transient miss or partial feed drop', async () => {
    const { app } = setupApp();
    const token = await loginPin(app, ADMIN_PASS);
    const nowRfc = new Date().toUTCString();

    // Poll 1: Corroborated USGS + GDACS Japan M6.8
    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        usgsJson: {
          features: [
            {
              id: 'us7000persist',
              properties: { place: 'Honshu, Japan', mag: 6.8, time: Date.now(), tsunami: 1 },
              geometry: { coordinates: [140.0, 35.8, 15] },
            },
          ],
        },
        gdacsXml: `<rss xmlns:gdacs="http://www.gdacs.org"><channel>
          <item>
            <title>Red alert for earthquake M 6.8 in Honshu, Japan</title>
            <description>Tsunami warning issued near Tokyo.</description>
            <pubDate>${nowRfc}</pubDate>
            <gdacs:eventtype>EQ</gdacs:eventtype>
            <gdacs:alertlevel>Red</gdacs:alertlevel>
            <gdacs:eventid>1429777</gdacs:eventid>
          </item>
        </channel></rss>`,
      })
    );
    await triggerLivePoll(app, token);

    // Poll 2: GDACS drops off, USGS STILL active -> incident must stay ACTIVE (consecutiveMissedPolls = 0)
    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        usgsJson: {
          features: [
            {
              id: 'us7000persist',
              properties: { place: 'Honshu, Japan', mag: 6.8, time: Date.now(), tsunami: 1 },
              geometry: { coordinates: [140.0, 35.8, 15] },
            },
          ],
        },
      })
    );
    await triggerLivePoll(app, token);
    let wb = await request(app).get('/api/wallboard');
    expect(wb.body.incidents[0].incidentStatus).toBe('ACTIVE');

    // Poll 3: BOTH feeds empty cleanly once (miss #1) -> STILL ACTIVE (transient guard!)
    vi.stubGlobal('fetch', makeFeedStub({}));
    await triggerLivePoll(app, token);
    wb = await request(app).get('/api/wallboard');
    expect(wb.body.incidents[0].incidentStatus).toBe('ACTIVE');

    // Poll 4: BOTH feeds empty cleanly a 2nd consecutive time (miss #2) -> NON-DESTRUCTIVE AUTO-RESOLVE
    await triggerLivePoll(app, token);
    wb = await request(app).get('/api/wallboard');
    expect(wb.body.incidents).toHaveLength(1);
    expect(wb.body.incidents[0].incidentStatus).toBe('RESOLVED');

    const sys = await request(app).get('/api/system').set('Authorization', `Bearer ${token}`);
    expect(sys.body.newsItems[0].status).toBe('RESOLVED');
    expect(sys.body.newsItems[0].autoResolved).toBe(true);
    expect(sys.body.newsItems[0].auditHistory.some((a: { action: string }) => a.action === 'ALERT_RESOLVED')).toBe(true);
  });

  it('11 & 14. keeps anonymous /api/wallboard read-only, free of secrets/private notes, and honest on empty state', async () => {
    const { app } = setupApp();

    // Unauthenticated mutations blocked
    expect((await withCsrf(request(app).post('/api/system/trigger-poll'))).status).toBe(401);
    expect((await withCsrf(request(app).post('/api/system/resolve-item')).send({ itemId: 'X' })).status).toBe(401);

    const wb = await request(app).get('/api/wallboard');
    expect(wb.status).toBe(200);
    expect(wb.body.incidents).toEqual([]);
    const rawJson = JSON.stringify(wb.body);
    expect(rawJson).not.toContain(ADMIN_PASS);
    expect(rawJson).not.toContain(SESSION_SECRET);
    expect(rawJson).not.toContain('pinHash');
    expect(rawJson).not.toContain('responseNote');

    const payload: WallboardPayload = wb.body;
    const html = renderToStaticMarkup(
      React.createElement(WallboardView, {
        payload,
        loading: false,
        error: null,
        lastClientSyncAt: new Date().toISOString(),
        canAccessConsole: false,
        isAuthenticated: false,
        onRefresh: () => undefined,
        onNavigateToConsole: () => undefined,
        onLogout: () => undefined,
      })
    );
    expect(html).toContain('No Active Global Disruptions');
    expect(html).toContain('without active Critical or High disruptions');
  });

  it('12 & 13. removes manual alert creation/editing from Operations Console UI while preserving PIN identity, audit history, and Stage 2C broadcasts', async () => {
    const { app, userStore } = setupApp(true);

    // Provision a supervisor individual PIN and sign in directly by PIN
    const adminToken = await loginPin(app, ADMIN_PASS);
    const supPin = '918273';
    const userRes = await withCsrf(request(app).post('/api/users'), adminToken).send({
      userKey: 'maya.sup',
      displayName: 'Maya Lin',
      role: 'OPERATOR',
      pin: supPin,
    });
    expect(userRes.status).toBe(201);
    const supToken = await loginPin(app, supPin);

    // Poll automated FAA ORD Ground Stop
    vi.stubGlobal(
      'fetch',
      makeFeedStub({
        faaXml: `<Airport_Status_Information><Ground_Stop_List><Program><ARPT>ORD</ARPT><Reason>ATC Equipment</Reason></Program></Ground_Stop_List></Airport_Status_Information>`,
      })
    );
    await triggerLivePoll(app, supToken);

    const sys = await request(app).get('/api/system').set('Authorization', `Bearer ${supToken}`);
    const ordItem: IngestedNewsItem = sys.body.newsItems[0];
    expect(ordItem).toBeTruthy();

    // Teams & WhatsApp formatters show "Not yet verified" rather than fabricated zeroes
    expect(formatWhatsAppNotification(ordItem)).toContain('Not yet verified');
    const msgCard = buildTeamsMessageCard(ordItem);
    const cardJson = JSON.stringify(msgCard);
    expect(cardJson).toContain('Not yet verified');
    expect(JSON.stringify(buildTeamsAdaptiveCard(ordItem))).toContain('Not yet verified');

    // Stage 2C internal broadcast & acknowledgement attributed to PIN user Maya Lin
    if (isSqlConfigured()) {
      const deptCode = `AUTO_${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
      createdDeptCodes.push(deptCode);
      const deptRes = await withCsrf(request(app).post('/api/departments'), adminToken).send({
        code: deptCode,
        name: 'Flight Dispatch Desk',
      });
      expect(deptRes.status).toBe(201);
      const deptId = deptRes.body.department.id as number;

      const bcRes = await withCsrf(request(app).post('/api/broadcasts'), supToken).send({
        linkedIncidentId: ordItem.id,
        title: 'Hold ORD Release Windows',
        message: 'Verify ATCSCC ground stop release before fueling.',
        priority: 'HIGH',
        departmentIds: [deptId],
        publishImmediately: true,
      });
      expect(bcRes.status).toBe(201);
      createdBroadcastIds.push(bcRes.body.broadcast.id);

      const wbWithBc = await request(app).get('/api/wallboard');
      expect(wbWithBc.body.broadcasts.some((b: { title: string }) => b.title === 'Hold ORD Release Windows')).toBe(true);
    }

    // Supervisor resolves incident with PIN attribution preserved in auditHistory
    const resolveRes = await withCsrf(request(app).post('/api/system/resolve-item'), supToken).send({
      itemId: ordItem.id,
      resolutionNote: 'ATCSCC lifted ORD ground stop per tower bulletin.',
    });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.item.resolvedBy).toBe('maya.sup');
    expect(resolveRes.body.item.auditHistory.map((a: { action: string }) => a.action)).toEqual([
      'ALERT_CREATED',
      'ALERT_RESOLVED',
    ]);

    // Simplified Console UI checks: no manual '+ Ingest Alert' button and no manual 'Edit' button
    const config: PublicSystemDaemonConfig = sys.body.config;
    const headerHtml = renderToStaticMarkup(
      React.createElement(SystemHeader, {
        config,
        stats: sys.body.stats,
        currentUser: {
          username: 'maya.sup',
          displayName: 'Maya Lin',
          role: 'OPERATOR',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        },
        isPolling: false,
        onToggleArmed: () => undefined,
        onToggleSound: () => undefined,
        onTriggerPoll: () => undefined,
        onFetchLiveFeeds: () => undefined,
        onOpenConfigModal: () => undefined,
        onResetSystem: () => undefined,
        onLogout: () => undefined,
      })
    );
    expect(headerHtml).not.toContain('Ingest Alert');
    expect(headerHtml).toContain('Fetch Live Feeds');
    expect(headerHtml).toContain('Maya Lin');

    const streamHtml = renderToStaticMarkup(
      React.createElement(NewsStreamView, {
        newsItems: [ordItem],
        config,
        userRole: 'OPERATOR',
        selectedItem: null,
        onSelectItem: () => undefined,
        onOpenTeamsPreview: () => undefined,
        onDispatchToTeams: () => undefined,
        onResolveItem: () => undefined,
        isDispatching: null,
      })
    );
    expect(streamHtml).not.toContain('>Edit<');
    expect(streamHtml).toContain('Not yet verified');
    expect(streamHtml).toContain('SkyAlert Automation');
    expect(resolveRes.body.item.resolvedByDisplayName).toBe('Maya Lin');
    expect(userStore).toBeTruthy();
  });
});
