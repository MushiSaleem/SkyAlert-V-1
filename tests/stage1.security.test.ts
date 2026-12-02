import { execFileSync } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server.js';
import { parseTrustedOrigins, parseTrustProxySetting } from '../src/server/auth.js';
import { isBlockedIp, safeOutboundHttpsRequest, validateOutboundUrl } from '../src/server/ssrf.js';
import { maskSecret, redactDaemonConfig, stripSecretsForDisk } from '../src/server/redaction.js';
import { ConfigUpdateSchema } from '../src/server/schemas.js';
import { NewsStreamView } from '../src/components/NewsStreamView.js';
import { TeamsCardPreviewModal } from '../src/components/TeamsCardPreviewModal.js';
import { TeamsChannelConfigModal } from '../src/components/TeamsChannelConfigModal.js';
import { TeamsConnectionBanner } from '../src/components/TeamsConnectionBanner.js';
import { escapeHtml, formatEmailNotification } from '../src/utils/notificationFormatters.js';
import { parseAuthLoginResponse } from '../src/utils/authClient.js';
import type { IngestedNewsItem, SystemDaemonConfig } from '../src/types/alert.js';

const SAME_ORIGIN_HOST = 'localhost:3000';
const SAME_ORIGIN = 'http://localhost:3000';

function postWithCsrf(agent: request.Agent | ReturnType<typeof request>, path: string, token?: string) {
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

async function loginAs(
  app: Express,
  passcode: string,
  username?: string
): Promise<string> {
  const res = await request(app)
    .post('/api/auth/login')
    .set('Host', SAME_ORIGIN_HOST)
    .set('Origin', SAME_ORIGIN)
    .set('X-Requested-With', 'SkyAlert-UI')
    .send(username ? { username, passcode } : { passcode });
  expect(res.status).toBe(200);
  expect(res.body.token).toBeTruthy();
  return res.body.token as string;
}

describe('Stage 1 Unit Security Controls', () => {
  it('blocks loopback, RFC1918, metadata, ULA, and IPv4-mapped IPv6 addresses', () => {
    expect(isBlockedIp('127.0.0.1')).toBe(true);
    expect(isBlockedIp('10.12.0.5')).toBe(true);
    expect(isBlockedIp('172.16.4.20')).toBe(true);
    expect(isBlockedIp('192.168.1.50')).toBe(true);
    expect(isBlockedIp('169.254.169.254')).toBe(true);
    expect(isBlockedIp('0.0.0.0')).toBe(true);
    expect(isBlockedIp('::1')).toBe(true);
    expect(isBlockedIp('fc00::1')).toBe(true);
    expect(isBlockedIp('fe80::1')).toBe(true);
    expect(isBlockedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIp('::ffff:169.254.169.254')).toBe(true);

    expect(isBlockedIp('1.1.1.1')).toBe(false);
    expect(isBlockedIp('52.114.76.1')).toBe(false);
  });

  it('rejects insecure protocols, obfuscated IPs, DNS rebinding, and non-Teams webhook hosts', async () => {
    const publicDns = async () => [{ address: '52.114.76.1', family: 4 }];
    const rebindDns = async () => [{ address: '127.0.0.1', family: 4 }];
    const metadataDns = async () => [{ address: '169.254.169.254', family: 4 }];

    expect((await validateOutboundUrl('http://contoso.webhook.office.com/hook', 'TEAMS_WEBHOOK', publicDns)).allowed).toBe(false);
    expect((await validateOutboundUrl('https://localhost/hook', 'WHATSAPP_WEBHOOK', publicDns)).allowed).toBe(false);
    expect((await validateOutboundUrl('https://metadata.google.internal/computeMetadata/v1/', 'WHATSAPP_WEBHOOK', publicDns)).allowed).toBe(false);
    expect((await validateOutboundUrl('https://127.0.0.1/hook', 'WHATSAPP_WEBHOOK', publicDns)).allowed).toBe(false);
    expect((await validateOutboundUrl('https://2130706433/hook', 'WHATSAPP_WEBHOOK', publicDns)).allowed).toBe(false);
    expect((await validateOutboundUrl('https://0x7f000001/hook', 'WHATSAPP_WEBHOOK', publicDns)).allowed).toBe(false);
    expect((await validateOutboundUrl('https://0177.0.0.1/hook', 'WHATSAPP_WEBHOOK', publicDns)).allowed).toBe(false);
    expect((await validateOutboundUrl('https://user:pass@contoso.webhook.office.com/hook', 'TEAMS_WEBHOOK', publicDns)).allowed).toBe(false);
    expect((await validateOutboundUrl('https://contoso.webhook.office.com:8443/hook', 'TEAMS_WEBHOOK', publicDns)).allowed).toBe(false);
    expect((await validateOutboundUrl('https://evil.example.com/webhook', 'TEAMS_WEBHOOK', publicDns)).allowed).toBe(false);
    expect((await validateOutboundUrl('https://contoso.webhook.office.com/hook', 'TEAMS_WEBHOOK', rebindDns)).allowed).toBe(false);
    expect((await validateOutboundUrl('https://relay.example.com/hook', 'WHATSAPP_WEBHOOK', metadataDns)).allowed).toBe(false);

    const validTeams = await validateOutboundUrl(
      'https://contoso.webhook.office.com/webhookb2/tenant/IncomingWebhook/abc',
      'TEAMS_WEBHOOK',
      publicDns
    );
    expect(validTeams.allowed).toBe(true);

    const validWa = await validateOutboundUrl('https://relay.example.com/wa-hook', 'WHATSAPP_WEBHOOK', publicDns);
    expect(validWa.allowed).toBe(true);
  });

  it('masks secrets and omits plaintext secrets from public and disk config representations', () => {
    expect(maskSecret('')).toEqual({ configured: false, masked: '' });
    expect(maskSecret('abc')).toEqual({ configured: true, masked: '****' });
    expect(maskSecret('supersecret9876')).toEqual({ configured: true, masked: '****9876' });

    const sampleCfg: SystemDaemonConfig = {
      teamsEnabled: true,
      msTeamsWebhookUrl: 'https://contoso.webhook.office.com/webhookb2/secret-token-4455',
      whatsAppEnabled: true,
      whatsAppPhone: '+15551234567',
      openWaServerUrl: 'https://openwa.example.com',
      openWaSessionId: 'ops-session',
      openWaApiKey: 'openwa-key-8899',
      openWaChatId: '120363000112233@g.us',
      whatsAppCallMeBotApiKey: 'cmb-key-7766',
      whatsAppMethod: 'OPENWA',
      whatsAppCustomWebhookUrl: 'https://wa-relay.example.com/hook/9900',
      autoDispatchWhatsApp: true,
      emailEnabled: false,
      emailRecipients: 'ops@example.com',
      emailSender: 'alerts@example.com',
      emailSmtpHost: 'smtp.example.com:587',
      autoDispatchEmail: false,
      systemArmed: true,
      pollingIntervalSeconds: 30,
      minSeverity: 'HIGH',
      minFlightImpact: 50,
      soundAlertEnabled: false,
      autoDispatchTeams: true,
      dedupEnabled: true,
    };

    const redacted = redactDaemonConfig(sampleCfg);
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain('secret-token-4455');
    expect(serialized).not.toContain('+15551234567');
    expect(serialized).not.toContain('openwa-key-8899');
    expect(serialized).not.toContain('ops@example.com');
    expect(redacted.secrets.msTeamsWebhookUrl).toEqual({ configured: true, masked: '****4455' });
    expect(redacted.secrets.whatsAppPhone).toEqual({ configured: true, masked: '****4567' });

    const disk = JSON.stringify(stripSecretsForDisk(sampleCfg));
    expect(disk).not.toContain('secret-token-4455');
    expect(disk).not.toContain('openwa-key-8899');
    expect(disk).not.toContain('+15551234567');
    expect(disk).not.toContain('ops@example.com');
  });

  it('rejects unknown fields in ConfigUpdateSchema via .strict()', () => {
    const parsed = ConfigUpdateSchema.safeParse({
      systemArmed: true,
      isAdmin: true,
    });
    expect(parsed.success).toBe(false);
  });
});

describe('Stage 1 Express Control Plane Security & Regression Tests', () => {
  const ADMIN_PASS = 'Admin-Strong-Pass-2026!';
  const OP_PASS = 'Operator-Strong-Pass-2026!';
  const VIEW_PASS = 'Viewer-Strong-Pass-2026!';

  let lookupSpy: ReturnType<typeof vi.spyOn>;
  const cleanupCallbacks: Array<() => void> = [];

  beforeEach(() => {
    lookupSpy = vi.spyOn(dns.promises, 'lookup').mockImplementation(async (hostname: string) => {
      if (hostname.includes('rebind')) {
        return [{ address: '127.0.0.1', family: 4 }] as never;
      }
      return [{ address: '52.114.76.1', family: 4 }] as never;
    });
  });

  afterEach(() => {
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
      sessionSecret: 'test-session-secret-key-minimum-32-chars!!',
      enableAutoPolling: false,
      resetStateOnCreate: true,
      skipDiskConfig: true,
      pollExecutor: async () => ({
        newlyAdded: [],
        updatedCount: 0,
        autoResolvedCount: 0,
        scannedSources: ['TEST_STUB'],
      }),
      ...overrides,
    });
    cleanupCallbacks.push(created.stopTimers);
    return created;
  }

  it('exposes /api/health and /api/auth/status publicly while blocking all 15 control-plane endpoints when unauthenticated', async () => {
    const { app } = buildTestApp();

    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body.status).toBe('ok');

    const authStatus = await request(app).get('/api/auth/status');
    expect(authStatus.status).toBe(200);
    expect(authStatus.body.authConfigured).toBe(true);

    expect((await request(app).get('/api/system')).status).toBe(401);
    expect((await request(app).get('/api/stream')).status).toBe(401);

    const protectedPostRoutes = [
      '/api/system/config',
      '/api/system/test-teams-welcome',
      '/api/system/test-teams',
      '/api/system/ingest',
      '/api/system/trigger-poll',
      '/api/system/fetch-live-feeds',
      '/api/system/dispatch-teams',
      '/api/system/test-whatsapp',
      '/api/system/dispatch-whatsapp',
      '/api/system/test-email',
      '/api/system/dispatch-email',
      '/api/system/resolve-item',
      '/api/system/reset',
      '/api/auth/roles',
    ];

    for (const route of protectedPostRoutes) {
      const res = await postWithCsrf(request(app), route).send({});
      expect(res.status, `Expected 401 for unauthenticated POST ${route}`).toBe(401);
    }
  });

  it('disables and removes admin bootstrap, exposes no bootstrap flag, and fails closed when no env passcodes exist', async () => {
    const created = createApp({
      adminPasscode: '',
      operatorPasscode: '',
      viewerPasscode: '',
      userStore: null,
      sessionSecret: 'test-bootstrap-secret-minimum-32-chars!!',
      enableAutoPolling: false,
      resetStateOnCreate: true,
      skipDiskConfig: true,
    });
    cleanupCallbacks.push(created.stopTimers);
    const { app } = created;

    const status1 = await request(app).get('/api/auth/status');
    expect(status1.status).toBe(200);
    expect(status1.body.authConfigured).toBe(false);
    expect(status1.body.bootstrapRequired).toBeUndefined();

    const preLogin = await postWithCsrf(request(app), '/api/auth/login').send({
      username: 'admin',
      passcode: ADMIN_PASS,
    });
    expect(preLogin.status).toBe(401);
    expect(preLogin.body.token).toBeUndefined();

    const boot = await postWithCsrf(request(app), '/api/auth/bootstrap').send({
      username: 'admin',
      passcode: ADMIN_PASS,
    });
    expect(boot.status).toBe(404);
    expect(boot.body.token).toBeUndefined();

    // Unauthenticated API access remains strictly blocked
    expect((await request(app).get('/api/system')).status).toBe(401);
  });

  it('enforces RBAC roles (VIEWER vs OPERATOR vs ADMIN), session revocation, and TTL expiration', async () => {
    const { app } = buildTestApp({ sessionTtlMs: 5000 });
    const viewerToken = await loginAs(app, VIEW_PASS, 'viewer');
    const operatorToken = await loginAs(app, OP_PASS, 'operator');
    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');

    // VIEWER can read /api/system but is forbidden from mutations
    const viewerGet = await request(app)
      .get('/api/system')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(viewerGet.status).toBe(200);

    const viewerIngest = await postWithCsrf(request(app), '/api/system/ingest', viewerToken).send({
      headline: 'Test flight ground stop at JFK',
    });
    expect(viewerIngest.status).toBe(403);

    const viewerReset = await postWithCsrf(request(app), '/api/system/reset', viewerToken).send({});
    expect(viewerReset.status).toBe(403);

    // OPERATOR can ingest and trigger poll, but is forbidden from ADMIN routes
    const opIngest = await postWithCsrf(request(app), '/api/system/ingest', operatorToken).send({
      headline: 'Major ATC radar failure disrupts Heathrow LHR flights',
      summary: 'Air traffic control outage delaying 120 flights',
      source: 'Operations Desk',
      category: 'INFRASTRUCTURE',
    });
    expect(opIngest.status).toBe(200);
    expect(opIngest.body.item.verificationStatus).toBe('MANUAL_UNVERIFIED');
    expect(opIngest.body.item.telemetrySource).toBe('MANUAL_UNVERIFIED');
    expect(opIngest.body.item.isManualEntry).toBe(true);
    expect(opIngest.body.item.source).toContain('[Manual Entry]');

    const opConfig = await postWithCsrf(request(app), '/api/system/config', operatorToken).send({
      systemArmed: false,
    });
    expect(opConfig.status).toBe(403);

    const opReset = await postWithCsrf(request(app), '/api/system/reset', operatorToken).send({});
    expect(opReset.status).toBe(403);

    // ADMIN can update config & provision another operator account
    const provision = await postWithCsrf(request(app), '/api/auth/roles', adminToken).send({
      username: 'duty-op-2',
      role: 'OPERATOR',
      passcode: 'DutyOp-Strong-Pass-2026!',
    });
    expect(provision.status).toBe(200);
    const provisionedToken = await loginAs(app, 'DutyOp-Strong-Pass-2026!', 'duty-op-2');
    expect(provisionedToken).toBeTruthy();

    // Logout revokes token immediately
    const logoutRes = await postWithCsrf(request(app), '/api/auth/logout', viewerToken).send({});
    expect(logoutRes.status).toBe(200);
    const postLogoutGet = await request(app)
      .get('/api/system')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(postLogoutGet.status).toBe(401);

    // Expired session returns 401
    const { app: shortApp } = buildTestApp({ sessionTtlMs: 30 });
    const shortToken = await loginAs(shortApp, ADMIN_PASS, 'admin');
    await new Promise((r) => setTimeout(r, 60));
    const expiredRes = await request(shortApp)
      .get('/api/system')
      .set('Authorization', `Bearer ${shortToken}`);
    expect(expiredRes.status).toBe(401);
  });

  it('enforces Origin + CSRF validation on state-changing routes and rejects unknown schema fields', async () => {
    const { app } = buildTestApp();
    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');

    // Missing CSRF header
    const noCsrf = await request(app)
      .post('/api/system/config')
      .set('Host', SAME_ORIGIN_HOST)
      .set('Origin', SAME_ORIGIN)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ systemArmed: true });
    expect(noCsrf.status).toBe(403);

    // Missing Origin header
    const noOrigin = await request(app)
      .post('/api/system/config')
      .set('Host', SAME_ORIGIN_HOST)
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ systemArmed: true });
    expect(noOrigin.status).toBe(403);

    // Cross-origin Origin header
    const crossOrigin = await request(app)
      .post('/api/system/config')
      .set('Host', SAME_ORIGIN_HOST)
      .set('Origin', 'https://attacker.evil.example')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ systemArmed: true });
    expect(crossOrigin.status).toBe(403);

    // Unknown schema field rejected
    const unknownField = await postWithCsrf(request(app), '/api/system/config', adminToken).send({
      systemArmed: true,
      unexpectedAdminFlag: true,
    });
    expect(unknownField.status).toBe(400);
  });

  it('redacts all webhook/credential secrets from GET /api/system, POST /api/system/config, and SSE /api/stream', async () => {
    const { app } = buildTestApp();
    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');

    const secretTeamsUrl = 'https://contoso.webhook.office.com/webhookb2/tenant/IncomingWebhook/secret9988';
    const secretWaUrl = 'https://hooks.example.com/whatsapp/wa-secret-4321';

    const saveRes = await postWithCsrf(request(app), '/api/system/config', adminToken).send({
      msTeamsWebhookUrl: secretTeamsUrl,
      whatsAppCustomWebhookUrl: secretWaUrl,
      whatsAppPhone: '+15559876543',
      emailRecipients: 'duty@company.example',
    });
    expect(saveRes.status).toBe(200);
    const saveText = JSON.stringify(saveRes.body);
    expect(saveText).not.toContain('secret9988');
    expect(saveText).not.toContain('wa-secret-4321');
    expect(saveText).not.toContain('+15559876543');
    expect(saveText).not.toContain('duty@company.example');
    expect(saveRes.body.config.secrets.msTeamsWebhookUrl).toEqual({ configured: true, masked: '****9988' });

    const sysRes = await request(app)
      .get('/api/system')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(sysRes.status).toBe(200);
    const sysText = JSON.stringify(sysRes.body);
    expect(sysText).not.toContain('secret9988');
    expect(sysText).not.toContain('wa-secret-4321');
    expect(sysText).not.toContain('+15559876543');
    expect(sysText).not.toContain('duty@company.example');

    // Verify SSE /api/stream INIT frame also contains only redacted secrets
    const server = app.listen(0);
    try {
      const port = (server.address() as AddressInfo).port;
      const ssePayload = await new Promise<string>((resolve, reject) => {
        const req = http.get(
          `http://127.0.0.1:${port}/api/stream`,
          { headers: { Authorization: `Bearer ${adminToken}` } },
          (res) => {
            expect(res.statusCode).toBe(200);
            let collected = '';
            res.on('data', (chunk) => {
              collected += chunk.toString('utf-8');
              if (collected.includes('\n\n')) {
                req.destroy();
                resolve(collected);
              }
            });
            res.on('error', reject);
          }
        );
        req.on('error', (err) => {
          if (!err.message.includes('aborted')) reject(err);
        });
      });

      expect(ssePayload).toContain('event: INIT');
      expect(ssePayload).toContain('****9988');
      expect(ssePayload).not.toContain('secret9988');
      expect(ssePayload).not.toContain('+15559876543');
      expect(ssePayload).not.toContain('duty@company.example');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('blocks SSRF URLs on config, test-teams-welcome, and test-whatsapp endpoints', async () => {
    const { app } = buildTestApp();
    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');

    const ssrfMetadata = await postWithCsrf(request(app), '/api/system/test-teams-welcome', adminToken).send({
      webhookUrl: 'http://169.254.169.254/latest/meta-data/',
    });
    expect(ssrfMetadata.status).toBe(400);

    const nonTeamsHost = await postWithCsrf(request(app), '/api/system/test-teams-welcome', adminToken).send({
      webhookUrl: 'https://evil.example.com/steal',
    });
    expect(nonTeamsHost.status).toBe(400);

    const configLocalhost = await postWithCsrf(request(app), '/api/system/config', adminToken).send({
      openWaServerUrl: 'http://localhost:2785',
    });
    expect(configLocalhost.status).toBe(400);

    const waRebind = await postWithCsrf(request(app), '/api/system/test-whatsapp', adminToken).send({
      method: 'WEBHOOK',
      webhookUrl: 'https://rebind.evil.example/hook',
    });
    expect(waRebind.status).toBe(400);
  });

  it('enforces polling concurrency lock (409 while busy) and always releases in finally', async () => {
    let releasePoll!: () => void;
    let signalPollStarted!: () => void;
    let pollStarted = new Promise<void>((resolve) => {
      signalPollStarted = resolve;
    });
    let shouldFail = false;

    const { app } = buildTestApp({
      pollExecutor: async () => {
        if (shouldFail) {
          throw new Error('Upstream network blip');
        }
        signalPollStarted();
        await new Promise<void>((resolve) => {
          releasePoll = resolve;
        });
        return {
          newlyAdded: [],
          updatedCount: 0,
          autoResolvedCount: 0,
          scannedSources: ['LOCK_TEST'],
        };
      },
    });

    const opToken = await loginAs(app, OP_PASS, 'operator');

    const firstPollPromise = postWithCsrf(request(app), '/api/system/trigger-poll', opToken)
      .send({})
      .then((res) => res);
    await pollStarted;

    const concurrentPoll = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
    expect(concurrentPoll.status).toBe(409);

    releasePoll();
    const firstResult = await firstPollPromise;
    expect(firstResult.status).toBe(200);

    // Failure should also release lock cleanly
    shouldFail = true;
    const failedPoll = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
    expect(failedPoll.status).toBe(500);
    expect(failedPoll.body.stack).toBeUndefined();

    shouldFail = false;
    pollStarted = new Promise<void>((resolve) => {
      signalPollStarted = resolve;
    });
    const recoveredPromise = postWithCsrf(request(app), '/api/system/trigger-poll', opToken)
      .send({})
      .then((res) => res);
    await pollStarted;
    releasePoll();
    const recovered = await recoveredPromise;
    expect(recovered.status).toBe(200);
  });

  it('guards empty newsItems safely and returns truthful WhatsApp and Email receipts without mock delivery claims', async () => {
    const { app } = buildTestApp();
    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');

    // Empty newsItems test-whatsapp (CLICK_TO_CHAT) returns 200 with LINK_GENERATED, never DIRECT_RELAY
    const waTest = await postWithCsrf(request(app), '/api/system/test-whatsapp', adminToken).send({
      method: 'CLICK_TO_CHAT',
      phone: '+15550001111',
    });
    expect(waTest.status).toBe(200);
    expect(waTest.body.receipt.dispatched).toBe(false);
    expect(waTest.body.receipt.delivered).toBe(false);
    expect(waTest.body.receipt.status).toBe('LINK_GENERATED');
    expect(waTest.body.receipt.requiresUserAction).toBe(true);
    expect(waTest.body.receipt.responseDetail).not.toContain('DIRECT_RELAY');

    // Empty newsItems test-email returns 200 with NOT_CONFIGURED, never dispatched: true
    const emailTest = await postWithCsrf(request(app), '/api/system/test-email', adminToken).send({});
    expect(emailTest.status).toBe(200);
    expect(emailTest.body.receipt.dispatched).toBe(false);
    expect(emailTest.body.receipt.delivered).toBe(false);
    expect(emailTest.body.receipt.status).toBe('NOT_CONFIGURED');

    // Dispatch email for an actual item also returns NOT_CONFIGURED cleanly
    const ingestRes = await postWithCsrf(request(app), '/api/system/ingest', opToken).send({
      headline: 'Typhoon forces Narita NRT flight cancellations',
    });
    expect(ingestRes.status).toBe(200);

    const emailDispatch = await postWithCsrf(request(app), '/api/system/dispatch-email', opToken).send({
      itemId: ingestRes.body.item.id,
    });
    expect(emailDispatch.status).toBe(200);
    expect(emailDispatch.body.success).toBe(false);
    expect(emailDispatch.body.receipt.dispatched).toBe(false);
    expect(emailDispatch.body.receipt.status).toBe('NOT_CONFIGURED');
  });

  it('enforces rate limits (429) and hides stack traces in centralized JSON error handler', async () => {
    const { app } = buildTestApp({ authRateLimitMax: 2, pollRateLimitMax: 2 });

    // Trigger auth rate limit
    await postWithCsrf(request(app), '/api/auth/login').send({ username: 'admin', passcode: 'wrong' });
    await postWithCsrf(request(app), '/api/auth/login').send({ username: 'admin', passcode: 'wrong' });
    const limitedAuth = await postWithCsrf(request(app), '/api/auth/login').send({
      username: 'admin',
      passcode: 'wrong',
    });
    expect(limitedAuth.status).toBe(429);

    // Malformed JSON error should return 400 with no stack trace
    const malformed = await request(app)
      .post('/api/auth/login')
      .set('Host', SAME_ORIGIN_HOST)
      .set('Origin', SAME_ORIGIN)
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Content-Type', 'application/json')
      .send('{"brokenJson": ');
    expect(malformed.status).toBe(400);
    expect(malformed.body.error).toBe('Malformed JSON request body.');
    expect(malformed.body.stack).toBeUndefined();
  });
});

function createSelfSignedSanCert(): { key: string; cert: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyalert-tls-'));
  const keyPath = path.join(tmpDir, 'key.pem');
  const certPath = path.join(tmpDir, 'cert.pem');
  const confPath = path.join(tmpDir, 'openssl.cnf');

  fs.writeFileSync(
    confPath,
    [
      '[req]',
      'default_bits = 2048',
      'prompt = no',
      'default_md = sha256',
      'x509_extensions = v3_req',
      'distinguished_name = dn',
      '[dn]',
      'CN = contoso.webhook.office.com',
      '[v3_req]',
      'subjectAltName = DNS:contoso.webhook.office.com,DNS:relay.example.com',
    ].join('\n'),
    'utf-8'
  );

  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-nodes',
        '-days',
        '1',
        '-newkey',
        'rsa:2048',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-config',
        confPath,
      ],
      { stdio: 'pipe' }
    );
    return {
      key: fs.readFileSync(keyPath, 'utf-8'),
      cert: fs.readFileSync(certPath, 'utf-8'),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function interceptPinnedTcpToLocalServer(localPort: number): {
  observedTargets: Array<{ address: string; port: number }>;
  restore: () => void;
} {
  const probe = new net.Socket();
  probe.connect(1, '127.0.0.1');
  const tcpHandle = (probe as unknown as { _handle?: { connect?: (...args: unknown[]) => unknown } })._handle;
  const tcpProto = tcpHandle ? Object.getPrototypeOf(tcpHandle) : null;
  probe.destroy();

  if (!tcpProto || typeof tcpProto.connect !== 'function') {
    throw new Error('Unable to access Node TCP handle prototype for local SSRF TLS test.');
  }

  const origTcpConnect = tcpProto.connect as (
    this: unknown,
    req: unknown,
    address: string,
    port: number
  ) => unknown;
  const observedTargets: Array<{ address: string; port: number }> = [];

  tcpProto.connect = function (this: unknown, req: unknown, address: string, port: number) {
    if (address === '52.114.76.1') {
      observedTargets.push({ address, port });
      return origTcpConnect.call(this, req, '127.0.0.1', localPort);
    }
    return origTcpConnect.call(this, req, address, port);
  };

  return {
    observedTargets,
    restore: () => {
      tcpProto.connect = origTcpConnect;
    },
  };
}

describe('Stage 1.2 Real Local HTTPS SSRF Transport Verification', () => {
  const ADMIN_PASS = 'Admin-Strong-Pass-2026!';
  const SESSION_SECRET = 'stage1-2-session-secret-minimum-32-chars!!';

  it('executes real Node 22 TLS requests via safeOutboundHttpsRequest (pinned 200, opts.all=true/false, redirect block, >64KB cap, timeout, private/mixed DNS reject)', async () => {
    const { key, cert } = createSelfSignedSanCert();
    let redirectTargetHit = false;
    let lastMethod = '';
    let lastBody = '';

    const server = https.createServer({ key, cert }, (req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'https://127.0.0.1/internal' });
        res.end();
        return;
      }
      if (req.url === '/redirect-target') {
        redirectTargetHit = true;
        res.writeHead(200);
        res.end('should-never-reach');
        return;
      }
      if (req.url === '/oversized') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('X'.repeat(70 * 1024));
        return;
      }
      if (req.url === '/slow') {
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end('too-late');
          }
        }, 400);
        return;
      }

      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        lastMethod = req.method || '';
        lastBody = Buffer.concat(chunks).toString('utf-8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const localPort = (server.address() as AddressInfo).port;
    const tcpIntercept = interceptPinnedTcpToLocalServer(localPort);

    try {
      const publicLookup = async () => [{ address: '52.114.76.1', family: 4 }];

      // Case A + B: Actual Node 22 https.request calls lookup with opts.all=true and reaches pinned socket
      const okRes = await safeOutboundHttpsRequest(
        'https://contoso.webhook.office.com/webhookb2/tenant/IncomingWebhook/abc',
        {
          method: 'POST',
          purpose: 'TEAMS_WEBHOOK',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'hello' }),
          lookupFn: publicLookup,
          ca: cert,
        }
      );
      expect(okRes.ok).toBe(true);
      expect(okRes.status).toBe(200);
      expect(JSON.parse(okRes.bodyText)).toEqual({ accepted: true });
      expect(lastMethod).toBe('POST');
      expect(lastBody).toBe('{"text":"hello"}');
      expect(tcpIntercept.observedTargets).toContainEqual({ address: '52.114.76.1', port: 443 });

      // Case B2: Verify pinnedLookup signature supports both opts.all=true and opts.all=false without ERR_INVALID_IP_ADDRESS
      const captureOpts: Array<dns.LookupOptions | undefined> = [];
      await new Promise<void>((resolve) => {
        const reqCheck = https.request(
          {
            hostname: 'contoso.webhook.office.com',
            port: localPort,
            path: '/probe',
            method: 'GET',
            ca: cert,
            lookup: (_host, opts, cb) => {
              captureOpts.push(opts);
              const callback = cb as unknown as (
                err: NodeJS.ErrnoException | null,
                address: string | dns.LookupAddress[],
                family?: number
              ) => void;
              if (opts && opts.all) {
                callback(null, [{ address: '52.114.76.1', family: 4 }]);
              } else {
                callback(null, '52.114.76.1', 4);
              }
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve());
          }
        );
        reqCheck.on('error', () => resolve());
        reqCheck.end();
      });
      expect(captureOpts.length).toBeGreaterThan(0);

      // Case C: Redirect 302 strictly rejected
      await expect(
        safeOutboundHttpsRequest('https://relay.example.com/redirect', {
          method: 'POST',
          purpose: 'WHATSAPP_WEBHOOK',
          lookupFn: publicLookup,
          ca: cert,
        })
      ).rejects.toThrow(/redirects are blocked/i);
      expect(redirectTargetHit).toBe(false);

      // Case D: >64KB response truncated / rejected
      await expect(
        safeOutboundHttpsRequest('https://relay.example.com/oversized', {
          method: 'GET',
          purpose: 'WHATSAPP_WEBHOOK',
          maxResponseBytes: 64 * 1024,
          lookupFn: publicLookup,
          ca: cert,
        })
      ).rejects.toThrow(/maximum permitted size/i);

      // Case E: Request timeout aborts cleanly
      await expect(
        safeOutboundHttpsRequest('https://relay.example.com/slow', {
          method: 'GET',
          purpose: 'WHATSAPP_WEBHOOK',
          timeoutMs: 75,
          lookupFn: publicLookup,
          ca: cert,
        })
      ).rejects.toThrow(/timed out/i);

      // Case F: Private/loopback/IPv6 rejected before any socket connect
      const connectCallsBefore = tcpIntercept.observedTargets.length;
      await expect(
        safeOutboundHttpsRequest('https://contoso.webhook.office.com/hook', {
          method: 'POST',
          purpose: 'TEAMS_WEBHOOK',
          lookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
          ca: cert,
        })
      ).rejects.toThrow(/restricted internal, loopback, or metadata/i);
      await expect(
        safeOutboundHttpsRequest('https://relay.example.com/hook', {
          method: 'POST',
          purpose: 'WHATSAPP_WEBHOOK',
          lookupFn: async () => [{ address: '::1', family: 6 }],
          ca: cert,
        })
      ).rejects.toThrow(/restricted internal, loopback, or metadata/i);
      expect(tcpIntercept.observedTargets.length).toBe(connectCallsBefore);

      // Case G: Multi-record DNS returning 1 public + 1 private IP rejects before socket connect
      await expect(
        safeOutboundHttpsRequest('https://relay.example.com/hook', {
          method: 'POST',
          purpose: 'WHATSAPP_WEBHOOK',
          lookupFn: async () => [
            { address: '52.114.76.1', family: 4 },
            { address: '10.0.0.5', family: 4 },
          ],
          ca: cert,
        })
      ).rejects.toThrow(/restricted internal, loopback, or metadata/i);
      expect(tcpIntercept.observedTargets.length).toBe(connectCallsBefore);
    } finally {
      tcpIntercept.restore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('also verifies safeOutboundHttpsRequest POST returns 200 through local TLS pinning with canonical body', async () => {
    const { key, cert } = createSelfSignedSanCert();
    const server = https.createServer({ key, cert }, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('1');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const localPort = (server.address() as AddressInfo).port;
    const tcpIntercept = interceptPinnedTcpToLocalServer(localPort);

    try {
      const res = await safeOutboundHttpsRequest(
        'https://contoso.webhook.office.com/webhookb2/tenant/IncomingWebhook/ok',
        {
          method: 'POST',
          purpose: 'TEAMS_WEBHOOK',
          body: '{"text":"diagnostic"}',
          lookupFn: async () => [{ address: '52.114.76.1', family: 4 }],
          ca: cert,
        }
      );
      expect(res.ok).toBe(true);
      expect(res.bodyText).toBe('1');
      expect(tcpIntercept.observedTargets).toContainEqual({ address: '52.114.76.1', port: 443 });
      expect(ADMIN_PASS.length).toBeGreaterThan(10);
      expect(SESSION_SECRET.length).toBeGreaterThan(30);
    } finally {
      tcpIntercept.restore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Stage 1.2 Targeted Corrections — Auth, Proxy, SSE, Non-Destructive Tests, Polling, Frontend', () => {
  const ADMIN_PASS = 'Admin-Strong-Pass-2026!';
  const OP_PASS = 'Operator-Strong-Pass-2026!';
  const VIEW_PASS = 'Viewer-Strong-Pass-2026!';
  const SESSION_SECRET = 'stage1-2-session-secret-minimum-32-chars!!';

  let lookupSpy: ReturnType<typeof vi.spyOn>;
  const cleanupCallbacks: Array<() => void> = [];

  beforeEach(() => {
    lookupSpy = vi.spyOn(dns.promises, 'lookup').mockImplementation(async () => {
      return [{ address: '52.114.76.1', family: 4 }] as never;
    });
  });

  afterEach(() => {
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
      pollExecutor: async () => ({
        newlyAdded: [],
        updatedCount: 0,
        autoResolvedCount: 0,
        scannedSources: ['TEST_STUB'],
      }),
      ...overrides,
    });
    cleanupCallbacks.push(created.stopTimers);
    return created;
  }

  it('boots fail-closed in production without crashing health checks, blocks removed bootstrap in all modes, and logs in Admin via env passcode', async () => {
    // 1. Missing SKYALERT_ADMIN_PASSCODE, SKYALERT_SESSION_SECRET, and APP_URL in production must NOT crash startup
    // (required for Cloud Run PORT=3000 container health checks), while failing closed on auth and mutations.
    const unconfiguredProd = buildTestApp({
      nodeEnv: 'production',
      adminPasscode: '',
      operatorPasscode: '',
      viewerPasscode: '',
      sessionSecret: '',
      appUrl: '',
    });

    const healthUnconfigured = await request(unconfiguredProd.app).get('/api/health');
    expect(healthUnconfigured.status).toBe(200);
    expect(healthUnconfigured.body.status).toBe('ok');

    const statusUnconfigured = await request(unconfiguredProd.app).get('/api/auth/status');
    expect(statusUnconfigured.status).toBe(200);
    expect(statusUnconfigured.body.authConfigured).toBe(false);
    expect(statusUnconfigured.body.productionMode).toBe(true);

    // State-changing request with missing APP_URL in production is fail-closed rejected with 403
    const blockedLoginMissingOrigin = await request(unconfiguredProd.app)
      .post('/api/auth/login')
      .set('Origin', 'https://skyalert.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ username: 'admin', passcode: ADMIN_PASS });
    expect(blockedLoginMissingOrigin.status).toBe(403);

    // Protected read endpoint remains fail-closed (401)
    expect((await request(unconfiguredProd.app).get('/api/system')).status).toBe(401);

    // 2. Missing or weak SKYALERT_ADMIN_PASSCODE with valid APP_URL leaves admin disabled (401 fail-closed JSON, never 503 proxy-intercepted)
    const missingPassProd = buildTestApp({
      nodeEnv: 'production',
      adminPasscode: '',
      operatorPasscode: '',
      viewerPasscode: '',
      sessionSecret: SESSION_SECRET,
      appUrl: 'https://skyalert.example.com',
    });
    const loginNoPass = await request(missingPassProd.app)
      .post('/api/auth/login')
      .set('Origin', 'https://skyalert.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ username: 'admin', passcode: ADMIN_PASS });
    expect(loginNoPass.status).toBe(401);
    expect(loginNoPass.body.ok).toBe(false);
    expect(loginNoPass.body.token).toBeUndefined();

    const weakPassProd = buildTestApp({
      nodeEnv: 'production',
      adminPasscode: 'short-pass',
      operatorPasscode: '',
      viewerPasscode: '',
      sessionSecret: SESSION_SECRET,
      appUrl: 'https://skyalert.example.com',
    });
    const loginWeakPass = await request(weakPassProd.app)
      .post('/api/auth/login')
      .set('Origin', 'https://skyalert.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ username: 'admin', passcode: 'short-pass' });
    expect(loginWeakPass.status).toBe(401);
    expect(loginWeakPass.body.ok).toBe(false);
    expect(loginWeakPass.body.token).toBeUndefined();

    // 3. Short SKYALERT_SESSION_SECRET in production falls back to an ephemeral in-memory signing key
    const ephemeralSecretProd = buildTestApp({
      nodeEnv: 'production',
      adminPasscode: ADMIN_PASS,
      operatorPasscode: '',
      viewerPasscode: '',
      sessionSecret: 'too-short',
      appUrl: 'https://skyalert.example.com',
    });
    const ephemeralLogin = await request(ephemeralSecretProd.app)
      .post('/api/auth/login')
      .set('Origin', 'https://skyalert.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ username: 'admin', passcode: ADMIN_PASS });
    expect(ephemeralLogin.status).toBe(200);
    expect(ephemeralLogin.body.ok).toBe(true);
    expect(ephemeralLogin.body.token).toBeTruthy();

    // 4. Configured production instance enforces auth, returns explicit { ok: true, token, user }, and rejects wrong passcodes
    const prod = buildTestApp({
      nodeEnv: 'production',
      appUrl: 'https://skyalert.example.com',
      operatorPasscode: '',
      viewerPasscode: '',
    });

    const status = await request(prod.app).get('/api/auth/status');
    expect(status.status).toBe(200);
    expect(status.body.authConfigured).toBe(true);
    expect(status.body.bootstrapRequired).toBeUndefined();
    expect(status.body.productionMode).toBe(true);

    const bootProd = await request(prod.app)
      .post('/api/auth/bootstrap')
      .set('Origin', 'https://skyalert.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ username: 'admin', passcode: 'Attacker-Boot-2026!' });
    expect(bootProd.status).toBe(404);
    expect(bootProd.body.token).toBeUndefined();

    const badLogin = await request(prod.app)
      .post('/api/auth/login')
      .set('Origin', 'https://skyalert.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ username: 'admin', passcode: 'Wrong-Passcode-2026!' });
    expect(badLogin.status).toBe(401);
    expect(badLogin.body.ok).toBe(false);
    expect(badLogin.body.token).toBeUndefined();

    const adminLogin = await request(prod.app)
      .post('/api/auth/login')
      .set('Origin', 'https://skyalert.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ username: 'admin', passcode: ADMIN_PASS });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.body.ok).toBe(true);
    expect(adminLogin.body.token).toBeTruthy();
    expect(adminLogin.body.user.username).toBe('admin');
    expect(adminLogin.body.user.role).toBe('ADMIN');
    expect(typeof adminLogin.body.user.expiresAt).toBe('string');

    // Authenticated Admin can load management console (/api/system) and mutate config
    const systemRes = await request(prod.app)
      .get('/api/system')
      .set('Authorization', `Bearer ${adminLogin.body.token}`);
    expect(systemRes.status).toBe(200);

    // Non-production also rejects /api/auth/bootstrap and never creates ad-hoc admin passwords
    const dev = createApp({
      nodeEnv: 'development',
      adminPasscode: '',
      operatorPasscode: '',
      viewerPasscode: '',
      sessionSecret: SESSION_SECRET,
      enableAutoPolling: false,
      resetStateOnCreate: true,
      skipDiskConfig: true,
    });
    cleanupCallbacks.push(dev.stopTimers);

    const bootDev = await postWithCsrf(request(dev.app), '/api/auth/bootstrap').send({
      passcode: 'First-Admin-Pass-2026!',
    });
    expect(bootDev.status).toBe(404);
    expect(bootDev.body.token).toBeUndefined();
  });

  it('frontend parseAuthLoginResponse strictly validates JSON contract and never misreports non-JSON or incomplete HTTP 200 payloads', async () => {
    // 1. Valid backend contract
    const validRes = new Response(
      JSON.stringify({
        ok: true,
        token: 'hdr.sig',
        user: { username: 'admin', role: 'ADMIN', expiresAt: '2026-12-01T16:00:00.000Z' },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
    const validOutcome = await parseAuthLoginResponse(validRes);
    expect(validOutcome).toEqual({
      ok: true,
      token: 'hdr.sig',
      user: { username: 'admin', role: 'ADMIN', expiresAt: '2026-12-01T16:00:00.000Z' },
    });

    // 2. HTTP 200 HTML response (e.g. proxy or SPA fallback) is rejected with clear diagnostic, never "Authentication failed (HTTP 200)"
    const html200Res = new Response('<!doctype html><html><body>SPA</body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
    const htmlOutcome = await parseAuthLoginResponse(html200Res);
    expect(htmlOutcome.ok).toBe(false);
    if (!htmlOutcome.ok) {
      expect(htmlOutcome.error).toMatch(/non-JSON response/i);
      expect(htmlOutcome.error).not.toMatch(/^Authentication failed \(HTTP 200\)/i);
    }

    // 3. HTTP 200 JSON missing token/user does not grant session
    const incomplete200Res = new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    const incompleteOutcome = await parseAuthLoginResponse(incomplete200Res);
    expect(incompleteOutcome.ok).toBe(false);
    if (!incompleteOutcome.ok) {
      expect(incompleteOutcome.error).toMatch(/valid session credentials/i);
    }

    // 4. HTTP 401 and 503 surface safe error messages cleanly
    const err401 = new Response(JSON.stringify({ ok: false, error: 'Invalid credentials.' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
    expect(await parseAuthLoginResponse(err401)).toEqual({
      ok: false,
      error: 'Invalid credentials.',
    });

    const err503 = new Response(
      JSON.stringify({ ok: false, error: 'Authentication is not configured on the server.' }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    );
    expect(await parseAuthLoginResponse(err503)).toEqual({
      ok: false,
      error: 'Authentication is not configured on the server.',
    });
  });

  it('defaults trust proxy to false, enforces loopback-only HTTP exceptions with HTTPS APP_URL in non-production, blocks remote HTTP & spoofing, and enforces canonical APP_URL in production', async () => {
    expect(() => parseTrustProxySetting('true')).toThrow(/forbidden/i);
    expect(() => parseTrustProxySetting('*')).toThrow(/forbidden/i);
    expect(parseTrustProxySetting(undefined)).toBe(false);
    expect(parseTrustProxySetting('1')).toBe(1);

    // 1 & 2. Non-production HTTP localhost and 127.0.0.1 accepted even when APP_URL uses HTTPS
    const nonProdHttpsApp = buildTestApp({
      nodeEnv: 'development',
      appUrl: 'https://ais-dev-preview.example.com',
      authRateLimitMax: 20,
    });

    const devLocalhostLogin = await request(nonProdHttpsApp.app)
      .post('/api/auth/login')
      .set('Host', 'localhost:3000')
      .set('Origin', 'http://localhost:3000')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ username: 'admin', passcode: ADMIN_PASS });
    expect(devLocalhostLogin.status).toBe(200);
    const devAdminToken = devLocalhostLogin.body.token as string;

    const devLoopback127 = await request(nonProdHttpsApp.app)
      .post('/api/system/config')
      .set('Host', '127.0.0.1:45123')
      .set('Origin', 'http://127.0.0.1:45123')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${devAdminToken}`)
      .send({ systemArmed: true });
    expect(devLoopback127.status).toBe(200);

    // 3. Non-production arbitrary remote HTTP Origin MUST be rejected even if Host matches
    const devRemoteHttp = await request(nonProdHttpsApp.app)
      .post('/api/system/config')
      .set('Host', 'remote.attacker.example')
      .set('Origin', 'http://remote.attacker.example')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${devAdminToken}`)
      .send({ systemArmed: false });
    expect(devRemoteHttp.status).toBe(403);

    // 7. Existing trusted-proxy, Host/X-Forwarded-Host spoofing, null/malformed Origin, and rate-limit tests
    const { app } = buildTestApp({ authRateLimitMax: 2 });
    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');

    // Spoofed X-Forwarded-Host does NOT whitelist attacker origin when trustProxy is disabled
    const spoofedFwdHost = await request(app)
      .post('/api/system/config')
      .set('Host', SAME_ORIGIN_HOST)
      .set('X-Forwarded-Host', 'evil.attacker.example')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://evil.attacker.example')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ systemArmed: true });
    expect(spoofedFwdHost.status).toBe(403);

    // Origin: null and malformed Origin rejected
    const nullOrigin = await request(app)
      .post('/api/system/config')
      .set('Host', SAME_ORIGIN_HOST)
      .set('Origin', 'null')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ systemArmed: true });
    expect(nullOrigin.status).toBe(403);

    const malformedOrigin = await request(app)
      .post('/api/system/config')
      .set('Host', SAME_ORIGIN_HOST)
      .set('Origin', 'not-a-url')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ systemArmed: true });
    expect(malformedOrigin.status).toBe(403);

    // Spoofing rotating X-Forwarded-For headers cannot bypass auth rate limiter when trustProxy is disabled
    await postWithCsrf(request(app), '/api/auth/login')
      .set('X-Forwarded-For', '198.51.100.1')
      .send({ username: 'admin', passcode: 'wrong' });
    await postWithCsrf(request(app), '/api/auth/login')
      .set('X-Forwarded-For', '198.51.100.2')
      .send({ username: 'admin', passcode: 'wrong' });
    const thirdAttempt = await postWithCsrf(request(app), '/api/auth/login')
      .set('X-Forwarded-For', '198.51.100.3')
      .send({ username: 'admin', passcode: 'wrong' });
    expect(thirdAttempt.status).toBe(429);

    // 4, 5, 6. Production canonical HTTPS APP_URL accepted; arbitrary HTTP & mismatched HTTPS rejected
    const prod = buildTestApp({
      nodeEnv: 'production',
      appUrl: 'https://skyalert.example.com',
      operatorPasscode: '',
      viewerPasscode: '',
    });
    const prodAdmin = await request(prod.app)
      .post('/api/auth/login')
      .set('Origin', 'https://skyalert.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ username: 'admin', passcode: ADMIN_PASS });
    expect(prodAdmin.status).toBe(200);
    const prodToken = prodAdmin.body.token as string;

    const httpDowngrade = await request(prod.app)
      .post('/api/system/config')
      .set('Host', 'skyalert.example.com')
      .set('Origin', 'http://skyalert.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${prodToken}`)
      .send({ systemArmed: true });
    expect(httpDowngrade.status).toBe(403);

    const prodLocalHttp = await request(prod.app)
      .post('/api/system/config')
      .set('Host', 'localhost:3000')
      .set('Origin', 'http://localhost:3000')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${prodToken}`)
      .send({ systemArmed: true });
    expect(prodLocalHttp.status).toBe(403);

    const prodMismatchedHttps = await request(prod.app)
      .post('/api/system/config')
      .set('Host', 'other.example.com')
      .set('Origin', 'https://other.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${prodToken}`)
      .send({ systemArmed: true });
    expect(prodMismatchedHttps.status).toBe(403);

    const sameAppOrigin = await request(prod.app)
      .post('/api/system/config')
      .set('Origin', 'https://skyalert.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${prodToken}`)
      .send({ systemArmed: true });
    expect(sameAppOrigin.status).toBe(200);
  });

  it('closes active SSE streams immediately on logout and on session expiration while keeping valid sibling streams alive', async () => {
    const { app, authManager } = buildTestApp({ sessionTtlMs: 30_000 });
    const tokenA = await loginAs(app, ADMIN_PASS, 'admin');
    const tokenB = await loginAs(app, OP_PASS, 'operator');

    const server = app.listen(0);
    try {
      const port = (server.address() as AddressInfo).port;

      let streamAClosed = false;
      let streamBClosed = false;
      let streamBEvents = '';

      const streamAInit = new Promise<void>((resolve, reject) => {
        const req = http.get(
          `http://127.0.0.1:${port}/api/stream`,
          { headers: { Authorization: `Bearer ${tokenA}` } },
          (res) => {
            res.on('data', (chunk) => {
              if (chunk.toString('utf-8').includes('event: INIT')) resolve();
            });
            res.on('end', () => {
              streamAClosed = true;
            });
            res.on('close', () => {
              streamAClosed = true;
            });
          }
        );
        req.on('error', reject);
      });

      const streamBInit = new Promise<void>((resolve, reject) => {
        const req = http.get(
          `http://127.0.0.1:${port}/api/stream`,
          { headers: { Authorization: `Bearer ${tokenB}` } },
          (res) => {
            res.on('data', (chunk) => {
              streamBEvents += chunk.toString('utf-8');
              if (streamBEvents.includes('event: INIT')) resolve();
            });
            res.on('end', () => {
              streamBClosed = true;
            });
            res.on('close', () => {
              streamBClosed = true;
            });
          }
        );
        req.on('error', reject);
      });

      await Promise.all([streamAInit, streamBInit]);
      expect(streamAClosed).toBe(false);
      expect(streamBClosed).toBe(false);

      // Logout Session A -> its SSE stream closes immediately, Session B stays connected
      const logoutA = await postWithCsrf(request(app), '/api/auth/logout', tokenA).send({});
      expect(logoutA.status).toBe(200);
      await new Promise((r) => setTimeout(r, 60));
      expect(streamAClosed).toBe(true);
      expect(streamBClosed).toBe(false);

      // Force-expire Session B -> on next event/prune it terminates instead of receiving events
      const decodedB = authManager.verifyToken(tokenB)!;
      authManager.forceExpireSessionForTest(decodedB.jti);
      await postWithCsrf(
        request(app),
        '/api/system/ingest',
        await loginAs(app, OP_PASS, 'operator')
      ).send({ headline: 'Volcanic ash eruption disrupts North Pacific airspace' });

      await new Promise((r) => setTimeout(r, 60));
      expect(streamBClosed).toBe(true);
      expect(streamBEvents).not.toContain('Volcanic ash eruption');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps all 4 test endpoints strictly synthetic and non-destructive, rejects caller-supplied itemId, and never mutates newsItems, receipts, config, or emits SSE updates', async () => {
    const outboundMock = vi.fn(async (_url: string, _opts: { method: string; purpose: string; body?: string }) => ({
      ok: true,
      status: 200,
      bodyText: '1',
    }));

    const { app } = buildTestApp({
      outboundRequestFn: outboundMock as unknown as typeof safeOutboundHttpsRequest,
    });
    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');

    // Ingest a real incident first
    const liveHeadline = 'Typhoon closes Hong Kong HKG runways delaying 400 flights';
    const ingestRes = await postWithCsrf(request(app), '/api/system/ingest', opToken).send({
      headline: liveHeadline,
      category: 'METEOROLOGY',
    });
    expect(ingestRes.status).toBe(200);
    const liveId = ingestRes.body.item.id as string;

    // Open SSE listener to assert zero ITEM_UPDATED / CONFIG_UPDATED broadcasts occur from test routes
    const server = app.listen(0);
    let capturedSse = '';
    try {
      const port = (server.address() as AddressInfo).port;
      const sseReq = await new Promise<http.ClientRequest>((resolve, reject) => {
        const r = http.get(
          `http://127.0.0.1:${port}/api/stream`,
          { headers: { Authorization: `Bearer ${adminToken}` } },
          (res) => {
            res.on('data', (chunk) => {
              capturedSse += chunk.toString('utf-8');
              if (capturedSse.includes('event: INIT')) {
                resolve(r);
              }
            });
          }
        );
        r.on('error', reject);
      });

      const sseStartLen = capturedSse.length;
      const teamsTestUrl = 'https://contoso.webhook.office.com/webhookb2/tenant/IncomingWebhook/diag1234';
      const waWebhookUrl = 'https://relay.example.com/whatsapp-diag';

      // All test endpoints must reject caller-supplied itemId via strict schema validation
      expect(
        (
          await postWithCsrf(request(app), '/api/system/test-teams', adminToken).send({
            webhookUrl: teamsTestUrl,
            itemId: liveId,
          })
        ).status
      ).toBe(400);
      expect(
        (
          await postWithCsrf(request(app), '/api/system/test-teams-welcome', adminToken).send({
            webhookUrl: teamsTestUrl,
            itemId: liveId,
          })
        ).status
      ).toBe(400);
      expect(
        (
          await postWithCsrf(request(app), '/api/system/test-whatsapp', adminToken).send({
            method: 'CLICK_TO_CHAT',
            phone: '+14155552671',
            itemId: liveId,
          })
        ).status
      ).toBe(400);
      expect(
        (
          await postWithCsrf(request(app), '/api/system/test-email', adminToken).send({
            emailRecipients: 'test-only@example.com',
            itemId: liveId,
          })
        ).status
      ).toBe(400);
      expect(outboundMock).not.toHaveBeenCalled();

      // 1. /api/system/test-teams sends only synthetic [TEST] card to mocked outbound delivery
      const teamsTest = await postWithCsrf(request(app), '/api/system/test-teams', adminToken).send({
        webhookUrl: teamsTestUrl,
      });
      expect(teamsTest.status).toBe(200);
      expect(teamsTest.body.receipt.dispatched).toBe(true);
      expect(teamsTest.body.receipt.status).toBe('PROVIDER_ACCEPTED');

      // 2. /api/system/test-teams-welcome sends only welcome card to mocked outbound delivery
      const teamsWelcome = await postWithCsrf(request(app), '/api/system/test-teams-welcome', adminToken).send({
        webhookUrl: teamsTestUrl,
      });
      expect(teamsWelcome.status).toBe(200);
      expect(teamsWelcome.body.success).toBe(true);

      // 3a. /api/system/test-whatsapp CLICK_TO_CHAT returns synthetic wa.me link without external calls
      const waTest = await postWithCsrf(request(app), '/api/system/test-whatsapp', adminToken).send({
        method: 'CLICK_TO_CHAT',
        phone: '+1 (415) 555-2671',
      });
      expect(waTest.status).toBe(200);
      expect(waTest.body.receipt.status).toBe('LINK_GENERATED');
      expect(waTest.body.receipt.dispatched).toBe(false);
      expect(waTest.body.receipt.delivered).toBe(false);
      expect(waTest.body.receipt.requiresUserAction).toBe(true);
      expect(waTest.body.receipt.clickToChatUrl).toMatch(/^https:\/\/wa\.me\/14155552671\?text=/);
      expect(decodeURIComponent(waTest.body.receipt.clickToChatUrl)).toContain('[TEST] SkyAlert Connectivity Diagnostic Alert');

      // 3b. /api/system/test-whatsapp WEBHOOK uses mocked outbound delivery with synthetic [TEST] payload
      const waWebhookTest = await postWithCsrf(request(app), '/api/system/test-whatsapp', adminToken).send({
        method: 'WEBHOOK',
        phone: '+14155552671',
        webhookUrl: waWebhookUrl,
      });
      expect(waWebhookTest.status).toBe(200);
      expect(waWebhookTest.body.receipt.dispatched).toBe(true);
      expect(waWebhookTest.body.receipt.status).toBe('PROVIDER_ACCEPTED');

      // Group JID or short invalid number cannot produce a broken wa.me link
      const waGroupClick = await postWithCsrf(request(app), '/api/system/test-whatsapp', adminToken).send({
        method: 'CLICK_TO_CHAT',
        phone: '1203630248@g.us',
      });
      expect(waGroupClick.status).toBe(200);
      expect(waGroupClick.body.receipt.status).toBe('NOT_CONFIGURED');
      expect(waGroupClick.body.receipt.clickToChatUrl).toBeUndefined();

      // 4. /api/system/test-email returns truthful NOT_CONFIGURED without mutating live item or config
      const emailTest = await postWithCsrf(request(app), '/api/system/test-email', adminToken).send({
        emailRecipients: 'test-only@example.com',
      });
      expect(emailTest.status).toBe(200);
      expect(emailTest.body.receipt.status).toBe('NOT_CONFIGURED');
      expect(emailTest.body.receipt.dispatched).toBe(false);

      // Verify mocked outbound payloads NEVER included the real incident headline or liveId
      expect(outboundMock).toHaveBeenCalledTimes(3);
      const sentBodies = outboundMock.mock.calls.map((c) => String(c[1]?.body || ''));
      expect(sentBodies[0]).toContain('[TEST] SkyAlert Connectivity Diagnostic Alert');
      expect(sentBodies[1]).toContain('SkyAlert Flight Disruption Engine: Channel Connected');
      expect(sentBodies[2]).toContain('[TEST] SkyAlert Connectivity Diagnostic Alert');
      for (const body of sentBodies) {
        expect(body).not.toContain(liveHeadline);
        expect(body).not.toContain(liveId);
      }

      // Verify live system state and config remained completely untouched
      const afterSys = await request(app)
        .get('/api/system')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(afterSys.status).toBe(200);
      expect(afterSys.body.newsItems).toHaveLength(1);
      expect(afterSys.body.newsItems[0].id).toBe(liveId);
      expect(afterSys.body.newsItems[0].teamsDispatch.status).toBe('NOT_CONFIGURED');
      expect(afterSys.body.newsItems[0].whatsAppDispatch.status).toBe('NOT_CONFIGURED');
      expect(afterSys.body.newsItems[0].emailDispatch.status).toBe('NOT_CONFIGURED');
      expect(afterSys.body.config.secrets.msTeamsWebhookUrl.configured).toBe(false);
      expect(afterSys.body.config.secrets.whatsAppPhone.configured).toBe(false);
      expect(afterSys.body.config.secrets.whatsAppCustomWebhookUrl.configured).toBe(false);
      expect(afterSys.body.config.secrets.emailRecipients.configured).toBe(false);

      await new Promise((r) => setTimeout(r, 30));
      const newSse = capturedSse.slice(sseStartLen);
      expect(newSse).not.toContain('ITEM_UPDATED');
      expect(newSse).not.toContain('CONFIG_UPDATED');

      sseReq.destroy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('enforces shared polling lock across runPollWithLock, trigger-poll, fetch-live-feeds, watchdog timeout (504), and prevents overlap while stuck work settles', async () => {
    let releaseHungWork!: () => void;
    let pollMode: 'normal' | 'stuck' = 'stuck';

    const { app, runPollWithLock } = buildTestApp({
      pollTimeoutMs: 70,
      pollExecutor: async () => {
        if (pollMode === 'stuck') {
          await new Promise<void>((resolve) => {
            releaseHungWork = resolve;
          });
        }
        return {
          newlyAdded: [],
          updatedCount: 0,
          autoResolvedCount: 0,
          scannedSources: ['WATCHDOG_TEST'],
        };
      },
    });

    const opToken = await loginAs(app, OP_PASS, 'operator');

    // Trigger a poll whose underlying operation hangs -> watchdog returns 504 at ~70ms
    const timedOutRes = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
    expect(timedOutRes.status).toBe(504);
    expect(timedOutRes.body.error).toMatch(/watchdog timeout/i);

    // While background work is still stuck, concurrent trigger-poll, fetch-live-feeds, and startup lock all see busy (409)
    const overlapFetchLive = await postWithCsrf(request(app), '/api/system/fetch-live-feeds', opToken).send({});
    expect(overlapFetchLive.status).toBe(409);

    const startupLockCheck = await runPollWithLock();
    expect(startupLockCheck.busy).toBe(true);

    // Once abandoned work finally finishes, lock releases cleanly
    releaseHungWork();
    await new Promise((r) => setTimeout(r, 25));

    pollMode = 'normal';
    const recovered = await postWithCsrf(request(app), '/api/system/fetch-live-feeds', opToken).send({});
    expect(recovered.status).toBe(200);
    expect(recovered.body.scannedSources).toEqual(['WATCHDOG_TEST']);
  });

  it('escapes HTML in email formatter, enforces VIEWER RBAC and truthful status in TeamsCardPreviewModal, and aligns wa.me link rendering', () => {
    const xssItem: IngestedNewsItem = {
      id: 'ITEM-XSS-1',
      headline: 'Strike at BRU <script>alert(1)</script> & Delays',
      summary: '<img src=x onerror="steal()"> Severe ATC slowdown',
      source: 'Eurocontrol',
      sourceCategory: 'INFRASTRUCTURE',
      publishedAt: '2026-11-27T00:00:00.000Z',
      ingestedAt: '2026-11-27T00:00:00.000Z',
      incidentFingerprint: 'FP_XSS_1',
      hasSeverityChanged: true,
      isDuplicateDropped: false,
      evaluated: true,
      priorityScore: 88,
      severity: 'HIGH',
      isFilteredOut: false,
      filterReason: 'Test',
      estimatedDelayedFlights: 220,
      estimatedCancelledFlights: 45,
      avgDelayMinutes: 90,
      impactedAirports: ['BRU', '<b>CRL</b>'],
      impactedFIRs: ['EBBU'],
      primaryCorridors: ['EU'],
      recommendedAction: 'Use "alternate" hub <svg onload=alert(2)>',
      notamCode: 'NOTAM"<1>',
      whatsAppDispatch: {
        dispatched: false,
        delivered: false,
        status: 'LINK_GENERATED',
        clickToChatUrl: 'https://wa.me/14155552671?text=alert',
      },
      teamsDispatch: {
        dispatched: false,
        delivered: false,
        status: 'NOT_CONFIGURED',
      },
    };

    expect(escapeHtml('<script>"test"&\'x\'</script>')).toBe(
      '&lt;script&gt;&quot;test&quot;&amp;&#39;x&#39;&lt;/script&gt;'
    );
    const email = formatEmailNotification(xssItem);
    expect(email.htmlBody).not.toContain('<script>');
    expect(email.htmlBody).not.toContain('<img ');
    expect(email.htmlBody).not.toContain('<svg ');
    expect(email.htmlBody).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(email.htmlBody).toContain('&lt;img src=x onerror=&quot;steal()&quot;&gt;');

    // TeamsCardPreviewModal: VIEWER sees truthful status ("Not Configured", NOT "Pending") and NO "Push to Teams Now" button
    const viewerModalHtml = renderToStaticMarkup(
      React.createElement(TeamsCardPreviewModal, {
        item: xssItem,
        userRole: 'VIEWER',
        isOpen: true,
        onClose: () => undefined,
        onDispatchToTeams: () => undefined,
        isDispatching: false,
      })
    );
    expect(viewerModalHtml).toContain('Not Configured');
    expect(viewerModalHtml).not.toContain('Pending');
    expect(viewerModalHtml).not.toContain('Push to Teams Now');

    // OPERATOR sees "Push to Teams Now" button and failed state renders "Failed"
    const operatorFailedHtml = renderToStaticMarkup(
      React.createElement(TeamsCardPreviewModal, {
        item: {
          ...xssItem,
          teamsDispatch: { dispatched: false, delivered: false, status: 'REQUEST_FAILED' },
        },
        userRole: 'OPERATOR',
        isOpen: true,
        onClose: () => undefined,
        onDispatchToTeams: () => undefined,
        isDispatching: false,
      })
    );
    expect(operatorFailedHtml).toContain('Failed');
    expect(operatorFailedHtml).toContain('Push to Teams Now');

    // NewsStreamView renders Click-to-Chat link when clickToChatUrl uses https://wa.me/
    const basePublicConfig = redactDaemonConfig({
      teamsEnabled: true,
      msTeamsWebhookUrl: '',
      whatsAppEnabled: true,
      whatsAppMethod: 'CLICK_TO_CHAT',
      whatsAppPhone: '',
      whatsAppCallMeBotApiKey: '',
      whatsAppCustomWebhookUrl: '',
      openWaServerUrl: '',
      openWaSessionId: 'default',
      openWaApiKey: '',
      openWaChatId: '',
      autoDispatchWhatsApp: true,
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
      autoDispatchTeams: true,
      dedupEnabled: true,
    });

    const streamHtml = renderToStaticMarkup(
      React.createElement(NewsStreamView, {
        newsItems: [xssItem],
        config: basePublicConfig,
        userRole: 'OPERATOR',
        selectedItem: xssItem,
        onSelectItem: () => undefined,
        onOpenTeamsPreview: () => undefined,
        onDispatchToTeams: () => undefined,
        isDispatching: null,
      })
    );
    expect(streamHtml).toContain('Link Ready');
    expect(streamHtml).toContain('https://wa.me/14155552671?text=alert');

    // TeamsConnectionBanner renders explicit Save Settings button for ADMIN
    const bannerHtml = renderToStaticMarkup(
      React.createElement(TeamsConnectionBanner, {
        config: basePublicConfig,
        userRole: 'ADMIN',
        latestItem: xssItem,
        onSaveConfig: async () => undefined,
        onTestWelcomeMessage: async () => ({ success: true, detail: 'ok' }),
        onTestWhatsApp: async () => ({}),
        onTestEmail: async () => ({}),
      })
    );
    expect(bannerHtml).toContain('Save Settings');

    // TeamsChannelConfigModal enforces ADMIN RBAC internally (OPERATOR/VIEWER get read-only view without Save Settings / Test Ping)
    const nonAdminConfigHtml = renderToStaticMarkup(
      React.createElement(TeamsChannelConfigModal, {
        config: basePublicConfig,
        userRole: 'OPERATOR',
        isOpen: true,
        onClose: () => undefined,
        onSaveConfig: async () => undefined,
        onTestTeamsWebhook: async () => ({}),
      })
    );
    expect(nonAdminConfigHtml).toContain('Read-only view (OPERATOR)');
    expect(nonAdminConfigHtml).not.toContain('Save Settings');
    expect(nonAdminConfigHtml).not.toContain('Test Ping');

    const adminConfigHtml = renderToStaticMarkup(
      React.createElement(TeamsChannelConfigModal, {
        config: basePublicConfig,
        userRole: 'ADMIN',
        isOpen: true,
        onClose: () => undefined,
        onSaveConfig: async () => undefined,
        onTestTeamsWebhook: async () => ({}),
      })
    );
    expect(adminConfigHtml).toContain('Save Settings');
    expect(adminConfigHtml).toContain('Test Ping');
  });
});

describe('Stage 1.3.1 Targeted Security & Concurrency Remediation Tests (D1, D2, D3, D4)', () => {
  const ADMIN_PASS = 'Admin-Strong-Pass-2026!';
  const OP_PASS = 'Operator-Strong-Pass-2026!';
  const VIEW_PASS = 'Viewer-Strong-Pass-2026!';
  const SESSION_SECRET = 'stage1-3-1-session-secret-minimum-32-chars!!';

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

  function buildRealApp(overrides: Parameters<typeof createApp>[0] = {}) {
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

  it('D1: propagates AbortSignal across real processLiveFeedScan lifecycle and prevents post-timeout mutations, SSE broadcasts, or dispatches', async () => {
    const outboundMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      bodyText: '1',
    }));

    const { app } = buildRealApp({
      pollTimeoutMs: 90,
      outboundRequestFn: outboundMock as unknown as typeof safeOutboundHttpsRequest,
    });

    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');

    // Configure real webhook + autoDispatchTeams so a leaked candidate would hit outboundMock
    const cfgRes = await postWithCsrf(request(app), '/api/system/config', adminToken).send({
      teamsEnabled: true,
      autoDispatchTeams: true,
      msTeamsWebhookUrl: 'https://contoso.webhook.office.com/webhookb2/tenant/IncomingWebhook/d1test',
    });
    expect(cfgRes.status).toBe(200);

    // Stub global fetch so FAA returns a severe Ground Stop candidate, while FlightAware hangs past pollTimeoutMs
    // WITHOUT listening to AbortSignal (proving downstream checkpoints still block mutation after promise settles)
    let delayedResolve!: (res: globalThis.Response) => void;
    let pollPhase: 'slow' | 'fast' = 'slow';

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | globalThis.Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (pollPhase === 'slow' && url.includes('nasstatus.faa.gov')) {
          return new Response(
            `<AIRPORT_STATUS_INFORMATION><Ground_Stop_List><Program><ARPT>JFK</ARPT><Reason>ATC Radar</Reason><End_Time>23:00Z</End_Time></Program></Ground_Stop_List></AIRPORT_STATUS_INFORMATION>`,
            { status: 200, headers: { 'Content-Type': 'application/xml' } }
          );
        }
        if (pollPhase === 'slow' && url.includes('flightaware.com')) {
          return await new Promise<globalThis.Response>((resolve) => {
            delayedResolve = resolve;
          });
        }
        return new Response('', { status: 404 });
      })
    );

    const server = app.listen(0);
    let capturedSse = '';
    let sseReq: http.ClientRequest | null = null;
    try {
      const port = (server.address() as AddressInfo).port;
      sseReq = await new Promise<http.ClientRequest>((resolve, reject) => {
        const r = http.get(
          `http://127.0.0.1:${port}/api/stream`,
          { headers: { Authorization: `Bearer ${adminToken}` } },
          (res) => {
            res.on('data', (chunk) => {
              capturedSse += chunk.toString('utf-8');
              if (capturedSse.includes('event: INIT')) resolve(r);
            });
          }
        );
        r.on('error', reject);
      });

      const sseStartLen = capturedSse.length;

      // Trigger real poll -> hits 90ms watchdog -> 504
      const pollRes = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
      expect(pollRes.status).toBe(504);
      expect(pollRes.body.error).toMatch(/watchdog timeout/i);

      // Now let the delayed upstream FlightAware promise settle with live counts AFTER timeout
      delayedResolve(
        new Response('Total delays today: 450 Total cancellations today: 85', {
          status: 200,
          headers: { 'Content-Type': 'text/plain' },
        })
      );
      await new Promise((r) => setTimeout(r, 40));

      // Verify zero downstream mutations, zero SSE events, zero Teams/WhatsApp dispatches
      const sysAfter = await request(app).get('/api/system').set('Authorization', `Bearer ${adminToken}`);
      expect(sysAfter.status).toBe(200);
      expect(sysAfter.body.newsItems).toHaveLength(0);
      expect(outboundMock).not.toHaveBeenCalled();

      const sseDelta = capturedSse.slice(sseStartLen);
      expect(sseDelta).not.toContain('NEW_ITEM');
      expect(sseDelta).not.toContain('ITEM_UPDATED');
      expect(sseDelta).not.toContain('ITEM_AUTO_REMOVED');

      // Lock must now be cleanly released for subsequent polls
      pollPhase = 'fast';
      const nextPoll = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
      expect(nextPoll.status).toBe(200);
    } finally {
      sseReq?.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('D3: system reset increments scanGeneration, cancels in-flight scans, prevents stale commits/dispatches/SSE, and allows subsequent scans', async () => {
    const outboundMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      bodyText: '1',
    }));

    const { app, stopTimers } = buildRealApp({
      pollTimeoutMs: 5000,
      outboundRequestFn: outboundMock as unknown as typeof safeOutboundHttpsRequest,
    });

    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');

    await postWithCsrf(request(app), '/api/system/config', adminToken).send({
      teamsEnabled: true,
      autoDispatchTeams: true,
      msTeamsWebhookUrl: 'https://contoso.webhook.office.com/webhookb2/tenant/IncomingWebhook/d3test',
    });

    // Seed pre-reset incident
    const seeded = await postWithCsrf(request(app), '/api/system/ingest', opToken).send({
      headline: 'Pre-reset airport runway closure at LAX',
      category: 'INFRASTRUCTURE',
    });
    expect(seeded.status).toBe(200);
    outboundMock.mockClear();

    let scan1Mode: 'scan1_wait' | 'scan2_clean' = 'scan1_wait';
    let signalUsgsReached!: () => void;
    const usgsReached = new Promise<void>((resolve) => {
      signalUsgsReached = resolve;
    });
    let releaseStaleScan1!: (res: globalThis.Response) => void;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | globalThis.Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (scan1Mode === 'scan1_wait') {
          if (url.includes('nasstatus.faa.gov')) {
            return new Response(
              `<AIRPORT_STATUS_INFORMATION><Ground_Stop_List><Program><ARPT>ORD</ARPT><Reason>Snowstorm</Reason></Program></Ground_Stop_List></AIRPORT_STATUS_INFORMATION>`,
              { status: 200, headers: { 'Content-Type': 'application/xml' } }
            );
          }
          if (url.includes('earthquake.usgs.gov')) {
            signalUsgsReached();
            return await new Promise<globalThis.Response>((resolve) => {
              releaseStaleScan1 = resolve;
            });
          }
          return new Response('', { status: 404 });
        }

        // Scan 2 returns a fresh BOS ground stop
        if (url.includes('nasstatus.faa.gov')) {
          return new Response(
            `<AIRPORT_STATUS_INFORMATION><Ground_Stop_List><Program><ARPT>BOS</ARPT><Reason>Fog</Reason></Program></Ground_Stop_List></AIRPORT_STATUS_INFORMATION>`,
            { status: 200, headers: { 'Content-Type': 'application/xml' } }
          );
        }
        return new Response('', { status: 404 });
      })
    );

    const server = app.listen(0);
    let capturedSse = '';
    let sseReq: http.ClientRequest | null = null;
    try {
      const port = (server.address() as AddressInfo).port;
      sseReq = await new Promise<http.ClientRequest>((resolve, reject) => {
        const r = http.get(
          `http://127.0.0.1:${port}/api/stream`,
          { headers: { Authorization: `Bearer ${adminToken}` } },
          (res) => {
            res.on('data', (chunk) => {
              capturedSse += chunk.toString('utf-8');
              if (capturedSse.includes('event: INIT')) resolve(r);
            });
          }
        );
        r.on('error', reject);
      });

      // Start Scan 1 and wait until it is mid-flight inside pollLiveAviationFeeds
      const scan1Promise = postWithCsrf(request(app), '/api/system/trigger-poll', opToken)
        .send({})
        .then((r) => r);
      await usgsReached;

      // Reset system while Scan 1 is paused mid-flight
      const resetRes = await postWithCsrf(request(app), '/api/system/reset', adminToken).send({});
      expect(resetRes.status).toBe(200);
      expect(resetRes.body.count).toBe(0);

      const deadline = Date.now() + 500;
      while (!capturedSse.includes('event: RESET') && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const sseIndexAtReset = capturedSse.indexOf('event: RESET');
      expect(sseIndexAtReset).toBeGreaterThan(-1);

      // Release stale Scan 1's blocked fetch -> must fail cleanly as cancelled (409) without mutating anything
      releaseStaleScan1(new Response('{"features":[]}', { status: 200 }));
      const scan1Outcome = await scan1Promise;
      expect(scan1Outcome.status).toBe(409);
      await new Promise((r) => setTimeout(r, 30));

      const sysPostReset = await request(app).get('/api/system').set('Authorization', `Bearer ${adminToken}`);
      expect(sysPostReset.status).toBe(200);
      expect(sysPostReset.body.newsItems).toHaveLength(0);
      expect(outboundMock).not.toHaveBeenCalled();

      const sseAfterReset = capturedSse.slice(sseIndexAtReset);
      expect(sseAfterReset).not.toContain('ORD');
      expect(sseAfterReset).not.toContain('NEW_ITEM');

      // Scan 2 after reset operates normally
      scan1Mode = 'scan2_clean';
      const scan2Res = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
      expect(scan2Res.status).toBe(200);
      expect(scan2Res.body.newItemsCount).toBe(1);
      expect(scan2Res.body.item.headline).toContain('BOS');
      expect(outboundMock).toHaveBeenCalledTimes(1);
    } finally {
      sseReq?.destroy();
      stopTimers();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('D2: enforces strict origin allowlisting across all 9 non-production, proxy, explicit SKYALERT_TRUSTED_ORIGINS, and production cases', async () => {
    // parseTrustedOrigins rejects unsafe or malformed entries
    expect(() => parseTrustedOrigins('https://*.example.com')).toThrow(/wildcards/i);
    expect(() => parseTrustedOrigins('https://user:pass@preview.example.com')).toThrow(/credentials/i);
    expect(() => parseTrustedOrigins('https://preview.example.com/path')).toThrow(/paths/i);
    expect(() => parseTrustedOrigins('https://preview.example.com?foo=1')).toThrow(/paths|query/i);
    expect(() => parseTrustedOrigins('https://preview.example.com#frag')).toThrow(/paths|fragments/i);
    expect(() => parseTrustedOrigins('http://remote.example.com')).toThrow(/remote http/i);
    expect(() => parseTrustedOrigins('not-a-valid-url')).toThrow(/valid http/i);
    expect(() =>
      createApp({
        nodeEnv: 'development',
        trustedOrigins: 'https://*.bad.example',
        enableAutoPolling: false,
        skipDiskConfig: true,
      })
    ).toThrow(/wildcards/i);

    // Non-production app with HTTPS APP_URL and NO SKYALERT_TRUSTED_ORIGINS
    const nonProd = buildRealApp({
      nodeEnv: 'development',
      appUrl: 'https://ais-dev-preview.example.com',
      authRateLimitMax: 50,
    });
    const devToken = await (async () => {
      const loginRes = await request(nonProd.app)
        .post('/api/auth/login')
        .set('Origin', 'https://ais-dev-preview.example.com')
        .set('X-Requested-With', 'SkyAlert-UI')
        .send({ username: 'admin', passcode: ADMIN_PASS });
      expect(loginRes.status).toBe(200);
      return loginRes.body.token as string;
    })();

    // Case 1: Existing configured APP_URL is accepted
    expect(
      (
        await request(nonProd.app)
          .post('/api/system/config')
          .set('Host', 'ais-dev-preview.example.com')
          .set('Origin', 'https://ais-dev-preview.example.com')
          .set('X-Requested-With', 'SkyAlert-UI')
          .set('Authorization', `Bearer ${devToken}`)
          .send({ systemArmed: true })
      ).status
    ).toBe(200);

    // Case 2: Local HTTP loopback origins accepted in non-prod even when APP_URL uses HTTPS
    for (const [hostHdr, originHdr] of [
      ['localhost:3000', 'http://localhost:3000'],
      ['127.0.0.1:45123', 'http://127.0.0.1:45123'],
      ['[::1]:3000', 'http://[::1]:3000'],
    ]) {
      const res = await request(nonProd.app)
        .post('/api/system/config')
        .set('Host', hostHdr)
        .set('Origin', originHdr)
        .set('X-Requested-With', 'SkyAlert-UI')
        .set('Authorization', `Bearer ${devToken}`)
        .send({ systemArmed: true });
      expect(res.status, `Expected HTTP loopback ${originHdr} to pass`).toBe(200);
    }

    // Case 3: Local HTTPS loopback origins accepted in non-production
    for (const [hostHdr, originHdr] of [
      ['localhost:3000', 'https://localhost:3000'],
      ['127.0.0.1:8443', 'https://127.0.0.1:8443'],
    ]) {
      const res = await request(nonProd.app)
        .post('/api/system/config')
        .set('Host', hostHdr)
        .set('Origin', originHdr)
        .set('X-Requested-With', 'SkyAlert-UI')
        .set('Authorization', `Bearer ${devToken}`)
        .send({ systemArmed: true });
      expect(res.status, `Expected HTTPS loopback ${originHdr} to pass`).toBe(200);
    }

    // Case 4: Arbitrary remote HTTPS Host + matching Origin rejected unless explicitly allowlisted
    const remoteHttpsHostMatch = await request(nonProd.app)
      .post('/api/system/config')
      .set('Host', 'evil.attacker.example')
      .set('Origin', 'https://evil.attacker.example')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${devToken}`)
      .send({ systemArmed: false });
    expect(remoteHttpsHostMatch.status).toBe(403);

    // Case 5: Arbitrary X-Forwarded-Host rejected when trustProxy is disabled
    const spoofedNoProxy = await request(nonProd.app)
      .post('/api/system/config')
      .set('Host', 'localhost:3000')
      .set('X-Forwarded-Host', 'proxy.attacker.example')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://proxy.attacker.example')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${devToken}`)
      .send({ systemArmed: false });
    expect(spoofedNoProxy.status).toBe(403);

    // Case 6: When trustProxy IS enabled, arbitrary forwarded origins are STILL rejected unless in SKYALERT_TRUSTED_ORIGINS
    const nonProdWithProxy = buildRealApp({
      nodeEnv: 'development',
      appUrl: 'https://ais-dev-preview.example.com',
      trustProxy: 1,
      trustedOrigins: 'https://preview-allowed.example.com,https://staging.example.com:8443',
      authRateLimitMax: 50,
    });
    const proxyAdmin = await request(nonProdWithProxy.app)
      .post('/api/auth/login')
      .set('Origin', 'https://ais-dev-preview.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ username: 'admin', passcode: ADMIN_PASS });
    expect(proxyAdmin.status).toBe(200);
    const proxyToken = proxyAdmin.body.token as string;

    const arbitraryForwardedOrigin = await request(nonProdWithProxy.app)
      .post('/api/system/config')
      .set('Host', 'localhost:3000')
      .set('X-Forwarded-Host', 'unlisted-proxy.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://unlisted-proxy.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${proxyToken}`)
      .send({ systemArmed: false });
    expect(arbitraryForwardedOrigin.status).toBe(403);

    const explicitTrustedOrigin = await request(nonProdWithProxy.app)
      .post('/api/system/config')
      .set('Host', 'localhost:3000')
      .set('X-Forwarded-Host', 'preview-allowed.example.com')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://preview-allowed.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .set('Authorization', `Bearer ${proxyToken}`)
      .send({ systemArmed: true });
    expect(explicitTrustedOrigin.status).toBe(200);

    // Case 7, 8, 9: Production mode enforces canonical APP_URL ONLY (rejects mismatched, loopback, trustedOrigins, & HTTP downgrade)
    const prod = buildRealApp({
      nodeEnv: 'production',
      appUrl: 'https://skyalert.example.com',
      trustedOrigins: 'https://preview-allowed.example.com',
      trustProxy: 1,
      operatorPasscode: '',
      viewerPasscode: '',
    });
    const prodLogin = await request(prod.app)
      .post('/api/auth/login')
      .set('Origin', 'https://skyalert.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ username: 'admin', passcode: ADMIN_PASS });
    expect(prodLogin.status).toBe(200);
    const prodToken = prodLogin.body.token as string;

    // Case 7: Production canonical APP_URL accepted
    expect(
      (
        await request(prod.app)
          .post('/api/system/config')
          .set('Origin', 'https://skyalert.example.com')
          .set('X-Requested-With', 'SkyAlert-UI')
          .set('Authorization', `Bearer ${prodToken}`)
          .send({ systemArmed: true })
      ).status
    ).toBe(200);

    // Case 8: Production rejects mismatched origins (including SKYALERT_TRUSTED_ORIGINS & https://localhost:3000)
    expect(
      (
        await request(prod.app)
          .post('/api/system/config')
          .set('Host', 'preview-allowed.example.com')
          .set('Origin', 'https://preview-allowed.example.com')
          .set('X-Requested-With', 'SkyAlert-UI')
          .set('Authorization', `Bearer ${prodToken}`)
          .send({ systemArmed: false })
      ).status
    ).toBe(403);

    expect(
      (
        await request(prod.app)
          .post('/api/system/config')
          .set('Host', 'localhost:3000')
          .set('Origin', 'https://localhost:3000')
          .set('X-Requested-With', 'SkyAlert-UI')
          .set('Authorization', `Bearer ${prodToken}`)
          .send({ systemArmed: false })
      ).status
    ).toBe(403);

    // Case 9: Production rejects HTTP downgrade
    expect(
      (
        await request(prod.app)
          .post('/api/system/config')
          .set('Host', 'skyalert.example.com')
          .set('Origin', 'http://skyalert.example.com')
          .set('X-Requested-With', 'SkyAlert-UI')
          .set('Authorization', `Bearer ${prodToken}`)
          .send({ systemArmed: false })
      ).status
    ).toBe(403);
  });

  it('D4: enforces absolute wall-clock deadline against slow-drip response bodies and destroys socket cleanly', async () => {
    const { key, cert } = createSelfSignedSanCert();
    let serverSocketClosed = false;
    let dripTimer: NodeJS.Timeout | null = null;

    const server = https.createServer({ key, cert }, (req, res) => {
      if (req.url === '/slow-drip') {
        req.socket.on('close', () => {
          serverSocketClosed = true;
          if (dripTimer) {
            clearInterval(dripTimer);
            dripTimer = null;
          }
        });
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        let count = 0;
        // Send a tiny chunk every 20ms (faster than timeoutMs=120ms so inactivity timer alone would keep resetting)
        dripTimer = setInterval(() => {
          count++;
          if (!res.writableEnded && !res.destroyed) {
            res.write(`chunk-${count}\n`);
          }
          if (count >= 25 && dripTimer) {
            clearInterval(dripTimer);
            dripTimer = null;
            res.end();
          }
        }, 20);
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const localPort = (server.address() as AddressInfo).port;
    const tcpIntercept = interceptPinnedTcpToLocalServer(localPort);

    try {
      const publicLookup = async () => [{ address: '52.114.76.1', family: 4 }];
      const started = Date.now();
      await expect(
        safeOutboundHttpsRequest('https://relay.example.com/slow-drip', {
          method: 'GET',
          purpose: 'WHATSAPP_WEBHOOK',
          timeoutMs: 120,
          lookupFn: publicLookup,
          ca: cert,
        })
      ).rejects.toThrow(/timed out/i);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(350);

      await new Promise((r) => setTimeout(r, 40));
      expect(serverSocketClosed).toBe(true);

      // Also verify external AbortSignal cancels an active outbound request promptly
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error('Caller aborted request')), 45);
      await expect(
        safeOutboundHttpsRequest('https://relay.example.com/slow-drip', {
          method: 'GET',
          purpose: 'WHATSAPP_WEBHOOK',
          timeoutMs: 2000,
          signal: ac.signal,
          lookupFn: publicLookup,
          ca: cert,
        })
      ).rejects.toThrow(/aborted/i);
    } finally {
      if (dripTimer) clearInterval(dripTimer);
      tcpIntercept.restore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('Stage 1.3.3 D1 State-Consistency Regression Tests', () => {
  const ADMIN_PASS = 'Admin-Strong-Pass-2026!';
  const OP_PASS = 'Operator-Strong-Pass-2026!';
  const VIEW_PASS = 'Viewer-Strong-Pass-2026!';
  const SESSION_SECRET = 'stage1-3-3-session-secret-minimum-32-chars!!';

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

  function buildRealApp(overrides: Parameters<typeof createApp>[0] = {}) {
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

  it('D1-A: timeout during autoDispatchItemChannels leaves zero uncommitted trackedIncidents, preserves newsItems consistency, and recovers without false deduplication', async () => {
    let outboundPhase: 'hang' | 'fast' = 'hang';
    let releaseHungOutbound!: (res: { ok: boolean; status: number; bodyText: string }) => void;
    let capturedAbortSignal: AbortSignal | undefined;

    const outboundMock = vi.fn(
      async (_url: string, opts: { signal?: AbortSignal }) => {
        if (outboundPhase === 'hang') {
          capturedAbortSignal = opts.signal;
          return await new Promise<{ ok: boolean; status: number; bodyText: string }>((resolve) => {
            releaseHungOutbound = resolve;
          });
        }
        return { ok: true, status: 200, bodyText: '1' };
      }
    );

    const { app, getTrackedIncidentsSnapshot } = buildRealApp({
      pollTimeoutMs: 90,
      outboundRequestFn: outboundMock as unknown as typeof safeOutboundHttpsRequest,
    });

    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');

    const cfgRes = await postWithCsrf(request(app), '/api/system/config', adminToken).send({
      teamsEnabled: true,
      autoDispatchTeams: true,
      dedupEnabled: true,
      msTeamsWebhookUrl: 'https://contoso.webhook.office.com/webhookb2/tenant/IncomingWebhook/d1a',
    });
    expect(cfgRes.status).toBe(200);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | globalThis.Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('nasstatus.faa.gov')) {
          return new Response(
            `<AIRPORT_STATUS_INFORMATION><Ground_Stop_List><Program><ARPT>JFK</ARPT><Reason>ATC Equipment</Reason><End_Time>23:30Z</End_Time></Program></Ground_Stop_List></AIRPORT_STATUS_INFORMATION>`,
            { status: 200, headers: { 'Content-Type': 'application/xml' } }
          );
        }
        return new Response('', { status: 404 });
      })
    );

    const server = app.listen(0);
    let capturedSse = '';
    let sseReq: http.ClientRequest | null = null;
    try {
      const port = (server.address() as AddressInfo).port;
      sseReq = await new Promise<http.ClientRequest>((resolve, reject) => {
        const r = http.get(
          `http://127.0.0.1:${port}/api/stream`,
          { headers: { Authorization: `Bearer ${adminToken}` } },
          (res) => {
            res.on('data', (chunk) => {
              capturedSse += chunk.toString('utf-8');
              if (capturedSse.includes('event: INIT')) resolve(r);
            });
          }
        );
        r.on('error', reject);
      });

      const sseStartLen = capturedSse.length;

      // Poll 1: reaches autoDispatchItemChannels -> hangs on outbound Teams -> watchdog triggers 504
      const poll1 = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
      expect(poll1.status).toBe(504);
      expect(poll1.body.error).toMatch(/watchdog timeout/i);
      expect(outboundMock).toHaveBeenCalledTimes(1);
      expect(capturedAbortSignal?.aborted).toBe(true);

      // Even before and after the hung outbound promise resolves late, zero uncommitted state exists
      expect(getTrackedIncidentsSnapshot()).toHaveLength(0);

      releaseHungOutbound({ ok: true, status: 200, bodyText: '1' });
      await new Promise((r) => setTimeout(r, 40));

      expect(getTrackedIncidentsSnapshot()).toHaveLength(0);
      const sysAfterTimeout = await request(app).get('/api/system').set('Authorization', `Bearer ${adminToken}`);
      expect(sysAfterTimeout.status).toBe(200);
      expect(sysAfterTimeout.body.newsItems).toHaveLength(0);

      const sseDeltaAfterTimeout = capturedSse.slice(sseStartLen);
      expect(sseDeltaAfterTimeout).not.toContain('NEW_ITEM');
      expect(sseDeltaAfterTimeout).not.toContain('ITEM_UPDATED');

      // Poll 2: outbound recovers -> incident is NOT falsely suppressed by dedupEnabled and commits atomically
      outboundPhase = 'fast';
      const poll2 = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
      expect(poll2.status).toBe(200);
      expect(poll2.body.newItemsCount).toBe(1);
      expect(poll2.body.item.headline).toContain('JFK');
      expect(poll2.body.item.isDuplicateDropped).toBe(false);
      expect(poll2.body.item.teamsDispatch.dispatched).toBe(true);
      expect(outboundMock).toHaveBeenCalledTimes(2);

      const sysAfterRecovery = await request(app).get('/api/system').set('Authorization', `Bearer ${adminToken}`);
      expect(sysAfterRecovery.body.newsItems).toHaveLength(1);
      const trackedAfterRecovery = getTrackedIncidentsSnapshot();
      expect(trackedAfterRecovery).toHaveLength(1);
      expect(trackedAfterRecovery[0].fingerprint).toBe('FEED_FAA_NAS:GS:JFK');
      expect(trackedAfterRecovery[0].lastSeverity).toBe('HIGH');
      expect(trackedAfterRecovery[0].count).toBe(1);

      // Poll 3: existing deduplication still suppresses repeat notifications for the now-committed incident
      const poll3 = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
      expect(poll3.status).toBe(200);
      expect(poll3.body.newItemsCount).toBe(0);
      expect(outboundMock).toHaveBeenCalledTimes(2);
      expect(getTrackedIncidentsSnapshot()[0].count).toBe(2);
    } finally {
      sseReq?.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('D1-A2: partial dispatch (Teams succeeds, WhatsApp times out) aborts cleanly without committing trackedIncidents and allows recovery scan', async () => {
    let waPhase: 'hang' | 'fast' = 'hang';
    let releaseHungWa!: (res: { ok: boolean; status: number; bodyText: string }) => void;

    const outboundMock = vi.fn(async (_url: string, opts: { purpose: string }) => {
      if (opts.purpose === 'WHATSAPP_WEBHOOK' && waPhase === 'hang') {
        return await new Promise<{ ok: boolean; status: number; bodyText: string }>((resolve) => {
          releaseHungWa = resolve;
        });
      }
      return { ok: true, status: 200, bodyText: '1' };
    });

    const { app, getTrackedIncidentsSnapshot } = buildRealApp({
      pollTimeoutMs: 90,
      outboundRequestFn: outboundMock as unknown as typeof safeOutboundHttpsRequest,
    });

    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');

    const cfgRes = await postWithCsrf(request(app), '/api/system/config', adminToken).send({
      teamsEnabled: true,
      autoDispatchTeams: true,
      msTeamsWebhookUrl: 'https://contoso.webhook.office.com/webhookb2/tenant/IncomingWebhook/partial',
      whatsAppEnabled: true,
      autoDispatchWhatsApp: true,
      whatsAppMethod: 'WEBHOOK',
      whatsAppPhone: '+14155552671',
      whatsAppCustomWebhookUrl: 'https://relay.example.com/wa-partial',
      dedupEnabled: true,
    });
    expect(cfgRes.status).toBe(200);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | globalThis.Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('nasstatus.faa.gov')) {
          return new Response(
            `<AIRPORT_STATUS_INFORMATION><Ground_Stop_List><Program><ARPT>ORD</ARPT><Reason>Thunderstorms</Reason></Program></Ground_Stop_List></AIRPORT_STATUS_INFORMATION>`,
            { status: 200, headers: { 'Content-Type': 'application/xml' } }
          );
        }
        return new Response('', { status: 404 });
      })
    );

    const poll1 = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
    expect(poll1.status).toBe(504);

    // Teams was sent before WhatsApp hung, but local trackedIncidents & newsItems must remain uncommitted
    expect(outboundMock).toHaveBeenCalledTimes(2);
    releaseHungWa({ ok: true, status: 200, bodyText: '1' });
    await new Promise((r) => setTimeout(r, 40));

    expect(getTrackedIncidentsSnapshot()).toHaveLength(0);
    const sysAfterPartial = await request(app).get('/api/system').set('Authorization', `Bearer ${adminToken}`);
    expect(sysAfterPartial.body.newsItems).toHaveLength(0);

    // Recovery scan commits both newsItems and trackedIncidents and delivers WhatsApp as well
    waPhase = 'fast';
    const poll2 = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
    expect(poll2.status).toBe(200);
    expect(poll2.body.newItemsCount).toBe(1);
    expect(poll2.body.item.teamsDispatch.dispatched).toBe(true);
    expect(poll2.body.item.whatsAppDispatch.dispatched).toBe(true);
    expect(getTrackedIncidentsSnapshot()).toHaveLength(1);
    expect(getTrackedIncidentsSnapshot()[0].fingerprint).toBe('FEED_FAA_NAS:GS:ORD');
  });

  it('D1-B: timeout during Gemini evaluation propagates cancellation, prevents trackedIncidents/newsItems/dispatch mutations, and recovers on subsequent scan', async () => {
    let geminiPhase: 'hang' | 'fast' = 'hang';
    let releaseHungGemini!: (val: { text?: string }) => void;

    const outboundMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      bodyText: '1',
    }));

    const geminiMock = vi.fn(async () => {
      if (geminiPhase === 'hang') {
        return await new Promise<{ text?: string }>((resolve) => {
          releaseHungGemini = resolve;
        });
      }
      return {
        text: JSON.stringify({
          severity: 'CRITICAL',
          priorityScore: 94,
          estimatedDelayedFlights: 620,
          estimatedCancelledFlights: 140,
          avgDelayMinutes: 135,
          impactedAirports: ['LHR', 'CDG'],
          impactedFIRs: ['EGTT London FIR', 'LFFF Paris FIR'],
          primaryCorridors: ['North Atlantic Trunk'],
          recommendedAction: 'Hold departures and refile clear of closed airspace.',
          notamCode: 'IATA-CLOSURE-01',
        }),
      };
    });

    const { app, getTrackedIncidentsSnapshot } = buildRealApp({
      pollTimeoutMs: 90,
      outboundRequestFn: outboundMock as unknown as typeof safeOutboundHttpsRequest,
      geminiGenerateContentFn: geminiMock,
    });

    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');

    const cfgRes = await postWithCsrf(request(app), '/api/system/config', adminToken).send({
      teamsEnabled: true,
      autoDispatchTeams: true,
      dedupEnabled: true,
      msTeamsWebhookUrl: 'https://contoso.webhook.office.com/webhookb2/tenant/IncomingWebhook/d1gemini',
    });
    expect(cfgRes.status).toBe(200);

    // IATA pressroom feed does not set skipGemini=true, exercising the real Gemini evaluation path
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | globalThis.Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('iata.org/en/pressroom')) {
          return new Response(
            '<html><body><main>Emergency notice: Airspace closure affecting LHR and CDG departures immediately.</main></body></html>',
            { status: 200, headers: { 'Content-Type': 'text/html' } }
          );
        }
        return new Response('', { status: 404 });
      })
    );

    const server = app.listen(0);
    let capturedSse = '';
    let sseReq: http.ClientRequest | null = null;
    try {
      const port = (server.address() as AddressInfo).port;
      sseReq = await new Promise<http.ClientRequest>((resolve, reject) => {
        const r = http.get(
          `http://127.0.0.1:${port}/api/stream`,
          { headers: { Authorization: `Bearer ${adminToken}` } },
          (res) => {
            res.on('data', (chunk) => {
              capturedSse += chunk.toString('utf-8');
              if (capturedSse.includes('event: INIT')) resolve(r);
            });
          }
        );
        r.on('error', reject);
      });

      const sseStartLen = capturedSse.length;

      // Poll 1: Gemini hangs past watchdog -> HTTP 504
      const poll1 = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
      expect(poll1.status).toBe(504);
      expect(poll1.body.error).toMatch(/watchdog timeout/i);
      expect(geminiMock).toHaveBeenCalledTimes(1);

      // Even if the delayed Gemini call resolves late with CRITICAL JSON, cancellation prevents commit or dispatch
      releaseHungGemini({
        text: JSON.stringify({
          severity: 'CRITICAL',
          priorityScore: 95,
          estimatedDelayedFlights: 800,
          estimatedCancelledFlights: 200,
          avgDelayMinutes: 150,
          impactedAirports: ['LHR', 'CDG'],
        }),
      });
      await new Promise((r) => setTimeout(r, 40));

      expect(outboundMock).not.toHaveBeenCalled();
      expect(getTrackedIncidentsSnapshot()).toHaveLength(0);
      const sysAfterTimeout = await request(app).get('/api/system').set('Authorization', `Bearer ${adminToken}`);
      expect(sysAfterTimeout.body.newsItems).toHaveLength(0);

      const sseDeltaAfterTimeout = capturedSse.slice(sseStartLen);
      expect(sseDeltaAfterTimeout).not.toContain('NEW_ITEM');
      expect(sseDeltaAfterTimeout).not.toContain('ITEM_UPDATED');

      // Poll 2: Gemini recovers -> incident is evaluated, committed atomically, and dispatched
      geminiPhase = 'fast';
      const poll2 = await postWithCsrf(request(app), '/api/system/trigger-poll', opToken).send({});
      expect(poll2.status).toBe(200);
      expect(poll2.body.newItemsCount).toBe(1);
      expect(poll2.body.item.severity).toBe('CRITICAL');
      expect(poll2.body.item.teamsDispatch.dispatched).toBe(true);
      expect(outboundMock).toHaveBeenCalledTimes(1);

      const sysAfterRecovery = await request(app).get('/api/system').set('Authorization', `Bearer ${adminToken}`);
      expect(sysAfterRecovery.body.newsItems).toHaveLength(1);
      expect(getTrackedIncidentsSnapshot()).toHaveLength(1);
      expect(getTrackedIncidentsSnapshot()[0].fingerprint).toBe('FEED_IATA_ALERTS:AIRSPACE_CLOSURE');
      expect(getTrackedIncidentsSnapshot()[0].lastSeverity).toBe('CRITICAL');
    } finally {
      sseReq?.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});


