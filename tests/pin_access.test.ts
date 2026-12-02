import 'dotenv/config';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inArray } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, mountFrontendRoutes } from '../server.js';
import { db, isSqlConfigured } from '../src/db/index.js';
import { createPgBroadcastStore } from '../src/db/broadcastStore.js';
import { broadcastAuditLogs, opsUsers } from '../src/db/schema.js';
import { createInMemoryUserStore, createPgUserStore } from '../src/db/userStore.js';
import { parseAuthLoginResponse } from '../src/utils/authClient.js';
import { WallboardView } from '../src/components/WallboardView.js';
import { UserManagementPanel } from '../src/components/UserManagementPanel.js';
import type { OpsUserAccount, WallboardPayload } from '../src/types/alert.js';

const SAME_ORIGIN_HOST = 'localhost:3000';
const SAME_ORIGIN = 'http://localhost:3000';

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

describe('SkyAlert Simplified Operations Access, Individual PIN Auth & Public TV Wallboard', () => {
  const ADMIN_PASS = 'Admin-PinOps-Pass-2026!';
  const SESSION_SECRET = 'pin-access-session-secret-min-32-chars!!';

  const cleanupCallbacks: Array<() => void> = [];
  const createdSqlUserKeys: string[] = [];

  afterEach(async () => {
    while (cleanupCallbacks.length > 0) {
      cleanupCallbacks.pop()?.();
    }
    if (isSqlConfigured() && createdSqlUserKeys.length > 0) {
      const keys = createdSqlUserKeys.splice(0, createdSqlUserKeys.length);
      await db.delete(opsUsers).where(inArray(opsUsers.userKey, keys));
      await db.delete(broadcastAuditLogs).where(inArray(broadcastAuditLogs.actorUsername, keys));
    }
  });

  function buildIsolatedApp(overrides: Parameters<typeof createApp>[0] = {}) {
    const userStore = createInMemoryUserStore();
    const created = createApp({
      adminPasscode: ADMIN_PASS,
      sessionSecret: SESSION_SECRET,
      enableAutoPolling: false,
      resetStateOnCreate: true,
      skipDiskConfig: true,
      broadcastStore: null,
      userStore,
      ...overrides,
    });
    cleanupCallbacks.push(created.stopTimers);
    return { ...created, userStore };
  }

  it('allows login-free read-only /api/wallboard and renders public WallboardView with Operations Sign In', async () => {
    const { app } = buildIsolatedApp();

    const wbRes = await request(app).get('/api/wallboard');
    expect(wbRes.status).toBe(200);
    expect(Array.isArray(wbRes.body.incidents)).toBe(true);

    // Unauthenticated users remain blocked from console and all mutations
    expect((await request(app).get('/api/system')).status).toBe(401);
    expect((await request(app).get('/api/stream')).status).toBe(401);
    expect((await request(app).get('/api/users')).status).toBe(401);
    expect(
      (
        await withCsrf(request(app).post('/api/system/ingest')).send({
          headline: 'Unauthorized test alert',
        })
      ).status
    ).toBe(401);
    expect(
      (
        await withCsrf(request(app).patch('/api/system/items/missing-id')).send({
          headline: 'Unauthorized edit',
        })
      ).status
    ).toBe(401);

    const payload: WallboardPayload = wbRes.body;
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
    expect(html).toContain('BCD Global Operations');
    expect(html).toContain('Operations Sign In');
    expect(html).not.toContain('>Sign Out<');
    expect(html).not.toContain('>Console<');
  });

  it('supports individual PIN login for Supervisor (OPERATOR) and Manager (ADMIN), immediate session revocation on deactivation/PIN reset, and strict role boundaries', async () => {
    const { app } = buildIsolatedApp();

    // 1. Manager logs in with root admin passcode as PIN (no username field required)
    const adminLogin = await withCsrf(request(app).post('/api/auth/login')).send({
      pin: ADMIN_PASS,
    });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.body.ok).toBe(true);
    expect(adminLogin.body.user.role).toBe('ADMIN');
    const adminToken = adminLogin.body.token as string;

    // 2. Admin provisions Supervisor (OPERATOR) and Manager (ADMIN) accounts with individual PINs
    const supPin = '849203';
    const mgrPin = '739154';
    const inactivePin = '592841';

    const createSup = await withCsrf(request(app).post('/api/users'), adminToken).send({
      userKey: 'sarah.ops',
      displayName: 'Sarah Chen',
      role: 'OPERATOR',
      pin: supPin,
    });
    expect(createSup.status).toBe(201);
    expect(createSup.body.user.userKey).toBe('sarah.ops');
    expect(createSup.body.user.pinHash).toBeUndefined();
    expect(createSup.body.user.pinSalt).toBeUndefined();

    const createMgr = await withCsrf(request(app).post('/api/users'), adminToken).send({
      userKey: 'david.mgr',
      displayName: 'David Patel',
      role: 'ADMIN',
      pin: mgrPin,
    });
    expect(createMgr.status).toBe(201);

    const createInactive = await withCsrf(request(app).post('/api/users'), adminToken).send({
      userKey: 'former.sup',
      displayName: 'Former Supervisor',
      role: 'OPERATOR',
      pin: inactivePin,
      isActive: false,
    });
    expect(createInactive.status).toBe(201);

    // Reject duplicate PINs
    const dupPin = await withCsrf(request(app).post('/api/users'), adminToken).send({
      userKey: 'copy.cat',
      displayName: 'Copy Cat',
      role: 'OPERATOR',
      pin: supPin,
    });
    expect(dupPin.status).toBe(409);

    // Reject invalid PIN and inactive user PIN
    const badPinRes = await withCsrf(request(app).post('/api/auth/login')).send({ pin: '999999' });
    expect(badPinRes.status).toBe(401);
    expect(badPinRes.body.ok).toBe(false);

    const inactiveLoginRes = await withCsrf(request(app).post('/api/auth/login')).send({
      pin: inactivePin,
    });
    expect(inactiveLoginRes.status).toBe(401);
    expect(inactiveLoginRes.body.ok).toBe(false);
    expect(inactiveLoginRes.body.error).toContain('inactive');

    // 3. Supervisor logs in with PIN -> immediate console + alert creation + incident update access
    const supLogin = await withCsrf(request(app).post('/api/auth/login')).send({ pin: supPin });
    expect(supLogin.status).toBe(200);
    expect(supLogin.body.user.username).toBe('sarah.ops');
    expect(supLogin.body.user.displayName).toBe('Sarah Chen');
    expect(supLogin.body.user.role).toBe('OPERATOR');
    const supToken = supLogin.body.token as string;

    // Preserve ADMIN vs OPERATOR permission boundary
    expect(
      (await request(app).get('/api/users').set('Authorization', `Bearer ${supToken}`)).status
    ).toBe(403);
    expect(
      (
        await withCsrf(request(app).post('/api/system/config'), supToken).send({
          systemArmed: false,
        })
      ).status
    ).toBe(403);
    expect(
      (await withCsrf(request(app).post('/api/system/reset'), supToken).send({})).status
    ).toBe(403);

    // Create alert card as Sarah Chen
    const ingestRes = await withCsrf(request(app).post('/api/system/ingest'), supToken).send({
      headline: 'Sudden runway closure at LHR following hydraulic spill',
      summary: 'Northern runway closed temporarily for emergency inspection.',
      source: 'London Tower Ops',
      category: 'INFRASTRUCTURE',
      severity: 'HIGH',
      impactedAirports: ['LHR'],
      recommendedAction: 'Hold outbound LHR departures and prepare diversion slots at LGW.',
    });
    expect(ingestRes.status).toBe(200);
    const createdItem = ingestRes.body.item;
    expect(createdItem.severity).toBe('HIGH');
    expect(createdItem.impactedAirports).toEqual(['LHR']);
    expect(createdItem.createdBy).toBe('sarah.ops');
    expect(createdItem.createdByDisplayName).toBe('Sarah Chen');
    expect(createdItem.createdByRole).toBe('OPERATOR');
    expect(createdItem.auditHistory[0].action).toBe('ALERT_CREATED');

    // Manager logs in and edits the incident -> updatedBy records manager identity
    const mgrLogin = await withCsrf(request(app).post('/api/auth/login')).send({ pin: mgrPin });
    expect(mgrLogin.status).toBe(200);
    const mgrToken = mgrLogin.body.token as string;

    const patchRes = await withCsrf(
      request(app).patch(`/api/system/items/${encodeURIComponent(createdItem.id)}`),
      mgrToken
    ).send({
      severity: 'CRITICAL',
      impactedAirports: ['LHR', 'LGW'],
      recommendedAction: 'Activate Heathrow disruption protocol immediately.',
    });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.item.severity).toBe('CRITICAL');
    expect(patchRes.body.item.impactedAirports).toEqual(['LHR', 'LGW']);
    expect(patchRes.body.item.createdBy).toBe('sarah.ops');
    expect(patchRes.body.item.updatedBy).toBe('david.mgr');
    expect(patchRes.body.item.updatedByDisplayName).toBe('David Patel');
    expect(patchRes.body.item.auditHistory.map((e: { action: string }) => e.action)).toEqual([
      'ALERT_CREATED',
      'ALERT_UPDATED',
    ]);

    // Wallboard shows the updated incident publicly without leaking audit history or user IDs
    const publicWb = await request(app).get('/api/wallboard');
    expect(publicWb.status).toBe(200);
    expect(publicWb.body.incidents).toHaveLength(1);
    expect(publicWb.body.incidents[0].severity).toBe('CRITICAL');
    const wbRaw = JSON.stringify(publicWb.body);
    expect(wbRaw).not.toContain('sarah.ops');
    expect(wbRaw).not.toContain('david.mgr');
    expect(wbRaw).not.toContain('auditHistory');

    // Supervisor resolves alert -> resolvedBy records sarah.ops
    const resolveRes = await withCsrf(request(app).post('/api/system/resolve-item'), supToken).send({
      itemId: createdItem.id,
      resolutionNote: 'Runway swept and cleared for normal arrivals.',
    });
    expect(resolveRes.status).toBe(200);
    expect(resolveRes.body.item.resolvedBy).toBe('sarah.ops');
    expect(resolveRes.body.item.resolvedByDisplayName).toBe('Sarah Chen');

    // Admin resets Sarah's PIN -> existing supToken immediately invalidated
    const newSupPin = '619482';
    const resetRes = await withCsrf(
      request(app).post(`/api/users/${createSup.body.user.id}/reset-pin`),
      mgrToken
    ).send({ pin: newSupPin });
    expect(resetRes.status).toBe(200);

    expect(
      (await request(app).get('/api/system').set('Authorization', `Bearer ${supToken}`)).status
    ).toBe(401);

    // Old PIN no longer signs in; new PIN signs in immediately
    expect(
      (await withCsrf(request(app).post('/api/auth/login')).send({ pin: supPin })).status
    ).toBe(401);
    const supLogin2 = await withCsrf(request(app).post('/api/auth/login')).send({ pin: newSupPin });
    expect(supLogin2.status).toBe(200);
    const supToken2 = supLogin2.body.token as string;

    // Deactivating user revokes active session immediately and rejects new login
    const deactivateRes = await withCsrf(
      request(app).patch(`/api/users/${createSup.body.user.id}`),
      mgrToken
    ).send({ isActive: false });
    expect(deactivateRes.status).toBe(200);
    expect(deactivateRes.body.user.isActive).toBe(false);

    expect(
      (await request(app).get('/api/system').set('Authorization', `Bearer ${supToken2}`)).status
    ).toBe(401);
    expect(
      (await withCsrf(request(app).post('/api/auth/login')).send({ pin: newSupPin })).status
    ).toBe(401);

    // Manager logout revokes token
    const logoutRes = await withCsrf(request(app).post('/api/auth/logout'), mgrToken).send({});
    expect(logoutRes.status).toBe(200);
    expect(
      (await request(app).get('/api/system').set('Authorization', `Bearer ${mgrToken}`)).status
    ).toBe(401);
  });

  it('permits paired AI Studio ais-pre origin and same-project Cloud Run HTTPS hosts in production while blocking untrusted origins', async () => {
    const devOrigin = 'https://ais-dev-hk6cue4kaxiewrp5v2h4nr-151530803240.asia-east1.run.app';
    const preOrigin = 'https://ais-pre-hk6cue4kaxiewrp5v2h4nr-151530803240.asia-east1.run.app';
    const prodCloudRunHost = 'skyalert-flight-151530803240.asia-east1.run.app';
    const prodCloudRunOrigin = `https://${prodCloudRunHost}`;

    const { app } = buildIsolatedApp({
      nodeEnv: 'production',
      appUrl: devOrigin,
      trustProxy: 1,
    });

    // Shared app origin (ais-pre-...) succeeds when APP_URL is ais-dev-...
    const sharedRes = await request(app)
      .post('/api/auth/login')
      .set('Host', 'ais-pre-hk6cue4kaxiewrp5v2h4nr-151530803240.asia-east1.run.app')
      .set('Origin', preOrigin)
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ pin: ADMIN_PASS });
    expect(sharedRes.status).toBe(200);
    expect(sharedRes.body.ok).toBe(true);

    // Same-project published Cloud Run service origin succeeds
    const cloudRunRes = await request(app)
      .post('/api/auth/login')
      .set('Host', prodCloudRunHost)
      .set('Origin', prodCloudRunOrigin)
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ pin: ADMIN_PASS });
    expect(cloudRunRes.status).toBe(200);
    expect(cloudRunRes.body.ok).toBe(true);

    // Foreign / evil origin is strictly rejected
    const evilRes = await request(app)
      .post('/api/auth/login')
      .set('Host', prodCloudRunHost)
      .set('Origin', 'https://attacker.example.com')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ pin: ADMIN_PASS });
    expect(evilRes.status).toBe(403);
    expect(evilRes.body.error).toContain('Cross-origin');

    // Missing CSRF header is rejected
    const noCsrf = await request(app)
      .post('/api/auth/login')
      .set('Host', prodCloudRunHost)
      .set('Origin', preOrigin)
      .send({ pin: ADMIN_PASS });
    expect(noCsrf.status).toBe(403);
  });

  it('reports authConfigured=true when active Cloud SQL PIN users exist even without env passcodes and persists across restarts', async () => {
    expect(isSqlConfigured()).toBe(true);
    const pgUserStore = createPgUserStore(db);
    const pgBroadcastStore = createPgBroadcastStore(db);

    const uniqueKey = `sql.sup.${Date.now().toString(36)}`;
    const uniquePin = `P${Math.random().toString(36).slice(2, 8)}9`;
    createdSqlUserKeys.push(uniqueKey);

    // Instance 1 creates Cloud SQL PIN user via Admin
    const app1 = createApp({
      adminPasscode: ADMIN_PASS,
      sessionSecret: SESSION_SECRET,
      enableAutoPolling: false,
      resetStateOnCreate: true,
      skipDiskConfig: true,
      broadcastStore: pgBroadcastStore,
      userStore: pgUserStore,
    });
    cleanupCallbacks.push(app1.stopTimers);

    const adminLogin = await withCsrf(request(app1.app).post('/api/auth/login')).send({
      pin: ADMIN_PASS,
    });
    expect(adminLogin.status).toBe(200);

    const createdRes = await withCsrf(
      request(app1.app).post('/api/users'),
      adminLogin.body.token
    ).send({
      userKey: uniqueKey,
      displayName: 'Cloud SQL Supervisor',
      role: 'OPERATOR',
      pin: uniquePin,
    });
    expect(createdRes.status).toBe(201);

    // Instance 2 starts WITHOUT env passcodes — active Cloud SQL user alone allows PIN sign-in!
    const app2 = createApp({
      adminPasscode: '',
      operatorPasscode: '',
      viewerPasscode: '',
      sessionSecret: SESSION_SECRET,
      enableAutoPolling: false,
      resetStateOnCreate: true,
      skipDiskConfig: true,
      broadcastStore: pgBroadcastStore,
      userStore: pgUserStore,
    });
    cleanupCallbacks.push(app2.stopTimers);

    const statusRes = await request(app2.app).get('/api/auth/status');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.authConfigured).toBe(true);

    const pinLogin = await withCsrf(request(app2.app).post('/api/auth/login')).send({
      pin: uniquePin,
    });
    expect(pinLogin.status).toBe(200);
    expect(pinLogin.body.user.username).toBe(uniqueKey);
    expect(pinLogin.body.user.displayName).toBe('Cloud SQL Supervisor');
    expect(pinLogin.body.user.role).toBe('OPERATOR');
  });

  it('preserves displayName in parseAuthLoginResponse and renders UserManagementPanel cleanly', async () => {
    const fakeRes = new Response(
      JSON.stringify({
        ok: true,
        token: 'tok.sig',
        user: {
          username: 'sarah.ops',
          displayName: 'Sarah Chen',
          role: 'OPERATOR',
          expiresAt: '2026-12-01T18:00:00.000Z',
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
    const parsed = await parseAuthLoginResponse(fakeRes);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.user.displayName).toBe('Sarah Chen');
      expect(parsed.user.role).toBe('OPERATOR');
    }

    const sampleUsers: OpsUserAccount[] = [
      {
        id: 1,
        userKey: 'sarah.ops',
        displayName: 'Sarah Chen',
        role: 'OPERATOR',
        isActive: true,
        createdBy: 'admin',
        createdAt: '2026-12-01T08:00:00.000Z',
        updatedAt: '2026-12-01T08:00:00.000Z',
        lastLoginAt: null,
      },
    ];
    const html = renderToStaticMarkup(
      React.createElement(UserManagementPanel, {
        users: sampleUsers,
        currentUsername: 'admin',
        loading: false,
        error: null,
        onRefresh: async () => undefined,
        onCreateUser: async () => undefined,
        onUpdateUser: async () => undefined,
        onResetPin: async () => undefined,
      })
    );
    expect(html).toContain('Operations User &amp; PIN Access Directory');
    expect(html).toContain('Sarah Chen');
    expect(html).toContain('@sarah.ops');
    expect(html).toContain('OPERATOR');
  });

  it('serves API routes as strict JSON (never SPA HTML and never proxy-hijacked 503) with production SPA fallback isolation', async () => {
    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'skyalert-dist-'));
    fs.writeFileSync(
      path.join(tmpDist, 'index.html'),
      '<!doctype html><html><body><div id="root">SPA</div></body></html>',
      'utf-8'
    );
    cleanupCallbacks.push(() => {
      fs.rmSync(tmpDist, { recursive: true, force: true });
    });

    // 1. Unconfigured auth in production mode returns HTTP 401 JSON (never 503, which upstream reverse proxies rewrite to 200 HTML)
    const unconfigured = buildIsolatedApp({
      nodeEnv: 'production',
      adminPasscode: '',
      operatorPasscode: '',
      viewerPasscode: '',
      appUrl: 'https://ais-dev-hk6cue4kaxiewrp5v2h4nr-151530803240.asia-east1.run.app',
    });
    await mountFrontendRoutes(unconfigured.app, true, tmpDist);

    const statusUnconf = await request(unconfigured.app).get('/api/auth/status');
    expect(statusUnconf.status).toBe(200);
    expect(statusUnconf.headers['content-type']).toMatch(/application\/json/i);
    expect(statusUnconf.body.authConfigured).toBe(false);

    const loginUnconf = await request(unconfigured.app)
      .post('/api/auth/login')
      .set('Origin', 'https://ais-pre-hk6cue4kaxiewrp5v2h4nr-151530803240.asia-east1.run.app')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ pin: '1234' });
    expect(loginUnconf.status).toBe(401);
    expect(loginUnconf.headers['content-type']).toMatch(/application\/json/i);
    expect(loginUnconf.body.ok).toBe(false);
    expect(loginUnconf.body.error).toMatch(/SKYALERT_ADMIN_PASSCODE/i);

    // 2. Unknown /api/* endpoints always return JSON 404 (never SPA index.html), while / and /wallboard serve SPA HTML
    const missingGet = await request(unconfigured.app).get('/api/nonexistent-route');
    expect(missingGet.status).toBe(404);
    expect(missingGet.headers['content-type']).toMatch(/application\/json/i);
    expect(missingGet.body.error).toBe('API endpoint not found.');

    const missingPost = await request(unconfigured.app)
      .post('/api/nonexistent-route')
      .send({ test: true });
    expect(missingPost.status).toBe(404);
    expect(missingPost.headers['content-type']).toMatch(/application\/json/i);

    const rootHtml = await request(unconfigured.app).get('/');
    expect(rootHtml.status).toBe(200);
    expect(rootHtml.headers['content-type']).toMatch(/text\/html/i);

    const wallboardHtml = await request(unconfigured.app).get('/wallboard');
    expect(wallboardHtml.status).toBe(200);
    expect(wallboardHtml.headers['content-type']).toMatch(/text\/html/i);

    // 3. Paired ais-pre origin works even in non-production when APP_URL is ais-dev
    const devPaired = buildIsolatedApp({
      nodeEnv: 'development',
      appUrl: 'https://ais-dev-hk6cue4kaxiewrp5v2h4nr-151530803240.asia-east1.run.app',
    });
    const preOriginLogin = await request(devPaired.app)
      .post('/api/auth/login')
      .set('Origin', 'https://ais-pre-hk6cue4kaxiewrp5v2h4nr-151530803240.asia-east1.run.app')
      .set('X-Requested-With', 'SkyAlert-UI')
      .send({ pin: ADMIN_PASS });
    expect(preOriginLogin.status).toBe(200);
    expect(preOriginLogin.headers['content-type']).toMatch(/application\/json/i);
    expect(preOriginLogin.body.ok).toBe(true);
    expect(preOriginLogin.body.token).toBeTruthy();
  });
});
