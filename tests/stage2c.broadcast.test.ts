import 'dotenv/config';
import { inArray } from 'drizzle-orm';
import type { Express } from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../server.js';
import { db, isSqlConfigured } from '../src/db/index.js';
import { createPgBroadcastStore } from '../src/db/broadcastStore.js';
import {
  broadcastAuditLogs,
  broadcasts,
  departments,
} from '../src/db/schema.js';
import { BroadcastManagementPanel } from '../src/components/BroadcastManagementPanel.js';
import { DepartmentResponsePanel } from '../src/components/DepartmentResponsePanel.js';
import { WallboardView } from '../src/components/WallboardView.js';
import type {
  DepartmentGroup,
  IngestedNewsItem,
  InternalBroadcast,
  WallboardPayload,
} from '../src/types/alert.js';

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

async function loginAs(app: Express, passcode: string, username: string): Promise<string> {
  const res = await withCsrf(request(app).post('/api/auth/login')).send({
    username,
    passcode,
  });
  expect(res.status).toBe(200);
  expect(res.body.token).toBeTruthy();
  return res.body.token as string;
}

function uniqueCode(suffix: string): string {
  const rand = Math.random().toString(36).slice(2, 7).toUpperCase();
  return `T2C_${rand}_${suffix}`;
}

describe('Stage 2C Internal Incident Broadcasting & Cloud SQL Persistence', () => {
  const ADMIN_PASS = 'Admin-Stage2C-Pass-2026!';
  const OP_PASS = 'Operator-Stage2C-Pass-2026!';
  const VIEW_PASS = 'Viewer-Stage2C-Pass-2026!';
  const SESSION_SECRET = 'stage2c-broadcast-session-secret-32chars!';

  const cleanupCallbacks: Array<() => void> = [];
  const createdBroadcastIds: string[] = [];
  const createdDepartmentIds: number[] = [];

  afterEach(async () => {
    while (cleanupCallbacks.length > 0) {
      cleanupCallbacks.pop()?.();
    }

    if (isSqlConfigured()) {
      if (createdBroadcastIds.length > 0) {
        const bIds = createdBroadcastIds.splice(0, createdBroadcastIds.length);
        await db.delete(broadcasts).where(inArray(broadcasts.id, bIds));
      }
      if (createdDepartmentIds.length > 0) {
        const dIds = createdDepartmentIds.splice(0, createdDepartmentIds.length);
        await db
          .delete(broadcastAuditLogs)
          .where(inArray(broadcastAuditLogs.departmentId, dIds));
        await db.delete(departments).where(inArray(departments.id, dIds));
      }
    }
  });

  function buildTestApp() {
    const store = createPgBroadcastStore(db);
    const created = createApp({
      adminPasscode: ADMIN_PASS,
      operatorPasscode: OP_PASS,
      viewerPasscode: VIEW_PASS,
      sessionSecret: SESSION_SECRET,
      enableAutoPolling: false,
      resetStateOnCreate: true,
      skipDiskConfig: true,
      broadcastStore: store,
    });
    cleanupCallbacks.push(created.stopTimers);
    return created;
  }

  async function ingestOperationalIncident(app: Express, opToken: string): Promise<IngestedNewsItem> {
    const res = await withCsrf(request(app).post('/api/system/ingest'), opToken).send({
      headline: 'Severe Ground Stop at Frankfurt Airport due to ATC radar outage',
      summary: 'DFS issues ground stop at FRA impacting Lufthansa long-haul departures.',
      source: 'Operations Desk',
      category: 'INFRASTRUCTURE',
    });
    expect(res.status).toBe(200);
    expect(res.body.item.isFilteredOut).toBe(false);
    return res.body.item as IngestedNewsItem;
  }

  it('requires Cloud SQL configuration and enforces Admin-only department CRUD + CSRF + duplicate code rejection', async () => {
    expect(isSqlConfigured()).toBe(true);
    const { app } = buildTestApp();

    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');
    const viewerToken = await loginAs(app, VIEW_PASS, 'viewer');

    // Missing CSRF/Origin blocked
    const noCsrf = await request(app)
      .post('/api/departments')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ code: uniqueCode('NOCSRF'), name: 'No CSRF Dept' });
    expect(noCsrf.status).toBe(403);

    // Operator & Viewer cannot create departments
    const opCreate = await withCsrf(request(app).post('/api/departments'), opToken).send({
      code: uniqueCode('OPBLOCK'),
      name: 'Operator Blocked Dept',
    });
    expect(opCreate.status).toBe(403);

    const viewerCreate = await withCsrf(request(app).post('/api/departments'), viewerToken).send({
      code: uniqueCode('VWBLOCK'),
      name: 'Viewer Blocked Dept',
    });
    expect(viewerCreate.status).toBe(403);

    // Admin creates department
    const deptCode = uniqueCode('OPS');
    const createRes = await withCsrf(request(app).post('/api/departments'), adminToken).send({
      code: deptCode,
      name: 'Global Operations Control',
      description: '24/7 duty desk coordination',
    });
    expect(createRes.status).toBe(201);
    const createdDept = createRes.body.department as DepartmentGroup;
    createdDepartmentIds.push(createdDept.id);
    expect(createdDept.code).toBe(deptCode);
    expect(createdDept.isActive).toBe(true);

    // Duplicate code returns 409
    const dupRes = await withCsrf(request(app).post('/api/departments'), adminToken).send({
      code: deptCode,
      name: 'Duplicate Group',
    });
    expect(dupRes.status).toBe(409);

    // Admin deactivates department; Operator cannot update
    const opPatch = await withCsrf(
      request(app).patch(`/api/departments/${createdDept.id}`),
      opToken
    ).send({ isActive: false });
    expect(opPatch.status).toBe(403);

    const adminPatch = await withCsrf(
      request(app).patch(`/api/departments/${createdDept.id}`),
      adminToken
    ).send({ isActive: false, description: 'Temporarily paused' });
    expect(adminPatch.status).toBe(200);
    expect(adminPatch.body.department.isActive).toBe(false);

    // Viewer cannot query inactive departments
    const viewerList = await request(app)
      .get('/api/departments?includeInactive=true')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(viewerList.status).toBe(200);
    expect(
      (viewerList.body.departments as DepartmentGroup[]).some((d) => d.id === createdDept.id)
    ).toBe(false);

    // Admin can query inactive departments
    const adminList = await request(app)
      .get('/api/departments?includeInactive=true')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminList.status).toBe(200);
    expect(
      (adminList.body.departments as DepartmentGroup[]).some((d) => d.id === createdDept.id)
    ).toBe(true);
  });

  it('supports draft -> edit -> publish lifecycle, blocks linking noise incidents, and enforces post-publish immutability', async () => {
    const { app } = buildTestApp();
    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');

    const deptRes = await withCsrf(request(app).post('/api/departments'), adminToken).send({
      code: uniqueCode('DUTY'),
      name: 'Duty Travel Desk',
    });
    expect(deptRes.status).toBe(201);
    const dept = deptRes.body.department as DepartmentGroup;
    createdDepartmentIds.push(dept.id);

    const activeIncident = await ingestOperationalIncident(app, opToken);

    // Filtered noise incident cannot be linked
    const noiseRes = await withCsrf(request(app).post('/api/system/ingest'), opToken).send({
      headline: 'Airline celebrates frequent flyer dining loyalty rewards award',
      summary: 'Marketing promotion for lounge menu.',
      source: 'Wire',
      category: 'NEWS_WIRE',
    });
    expect(noiseRes.status).toBe(200);
    expect(noiseRes.body.item.isFilteredOut).toBe(true);

    const invalidLink = await withCsrf(request(app).post('/api/broadcasts'), opToken).send({
      linkedIncidentId: noiseRes.body.item.id,
      title: 'Invalid noise broadcast',
      message: 'Should be rejected because incident is filtered noise.',
      priority: 'HIGH',
      departmentIds: [dept.id],
    });
    expect(invalidLink.status).toBe(404);

    // Create draft
    const draftRes = await withCsrf(request(app).post('/api/broadcasts'), opToken).send({
      linkedIncidentId: activeIncident.id,
      title: 'Draft FRA Contingency',
      message: 'Prepare diversion rebooking queue for FRA arrivals.',
      priority: 'HIGH',
      departmentIds: [dept.id],
      publishImmediately: false,
    });
    expect(draftRes.status).toBe(201);
    const draft = draftRes.body.broadcast as InternalBroadcast;
    createdBroadcastIds.push(draft.id);
    expect(draft.status).toBe('DRAFT');
    expect(draft.recipients[0].deliveryStatus).toBe('PENDING_PUBLICATION');
    expect(draft.recipients[0].ackStatus).toBe('PENDING');

    // Edit draft
    const editRes = await withCsrf(request(app).patch(`/api/broadcasts/${draft.id}`), opToken).send({
      title: 'Updated FRA Contingency',
      priority: 'CRITICAL',
    });
    expect(editRes.status).toBe(200);
    expect(editRes.body.broadcast.title).toBe('Updated FRA Contingency');
    expect(editRes.body.broadcast.priority).toBe('CRITICAL');

    // Publish draft
    const pubRes = await withCsrf(
      request(app).post(`/api/broadcasts/${draft.id}/publish`),
      opToken
    ).send({});
    expect(pubRes.status).toBe(200);
    expect(pubRes.body.broadcast.status).toBe('PUBLISHED');
    expect(pubRes.body.broadcast.recipients[0].deliveryStatus).toBe('PUBLISHED');

    // Published broadcast is immutable (no silent overwrite)
    const overwriteAttempt = await withCsrf(
      request(app).patch(`/api/broadcasts/${draft.id}`),
      opToken
    ).send({ title: 'Silent overwrite attempt' });
    expect(overwriteAttempt.status).toBe(409);

    // Republish blocked
    const republishAttempt = await withCsrf(
      request(app).post(`/api/broadcasts/${draft.id}/publish`),
      opToken
    ).send({});
    expect(republishAttempt.status).toBe(409);
  });

  it('distinguishes viewed from acknowledged, blocks duplicate acknowledgements, and auto-completes when all departments finish', async () => {
    const { app } = buildTestApp();
    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');

    const d1Res = await withCsrf(request(app).post('/api/departments'), adminToken).send({
      code: uniqueCode('SUP'),
      name: 'Traveler Support',
    });
    const d2Res = await withCsrf(request(app).post('/api/departments'), adminToken).send({
      code: uniqueCode('ACCT'),
      name: 'Account Management',
    });
    const d1 = d1Res.body.department as DepartmentGroup;
    const d2 = d2Res.body.department as DepartmentGroup;
    createdDepartmentIds.push(d1.id, d2.id);

    const incident = await ingestOperationalIncident(app, opToken);
    const pubRes = await withCsrf(request(app).post('/api/broadcasts'), opToken).send({
      linkedIncidentId: incident.id,
      title: 'Activate Frankfurt Disruption Desk',
      message: 'Stand up proactive rerouting and notify account leads.',
      priority: 'CRITICAL',
      departmentIds: [d1.id, d2.id],
      publishImmediately: true,
    });
    expect(pubRes.status).toBe(201);
    const bc = pubRes.body.broadcast as InternalBroadcast;
    createdBroadcastIds.push(bc.id);

    // 1. Mark viewed only -> viewedCount=1, acknowledgedCount=0
    const viewRes = await withCsrf(
      request(app).post(`/api/broadcasts/${bc.id}/view`),
      opToken
    ).send({ departmentId: d1.id });
    expect(viewRes.status).toBe(200);
    expect(viewRes.body.broadcast.summary.viewedCount).toBe(1);
    expect(viewRes.body.broadcast.summary.acknowledgedCount).toBe(0);
    const d1RecAfterView = (viewRes.body.broadcast as InternalBroadcast).recipients.find(
      (r) => r.departmentId === d1.id
    )!;
    expect(d1RecAfterView.deliveryStatus).toBe('VIEWED');
    expect(d1RecAfterView.ackStatus).toBe('PENDING');

    // 2. First acknowledgement (with note, not yet completed)
    const ackRes = await withCsrf(
      request(app).post(`/api/broadcasts/${bc.id}/acknowledge`),
      opToken
    ).send({
      departmentId: d1.id,
      responseNote: 'Night desk briefed and queue opened',
      markCompleted: false,
    });
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.broadcast.summary.acknowledgedCount).toBe(1);
    expect(ackRes.body.broadcast.summary.completedCount).toBe(0);
    expect(ackRes.body.broadcast.summary.outstandingDepartments).toEqual([d2.name]);

    // 3. Duplicate acknowledgement blocked with 409
    const dupAck = await withCsrf(
      request(app).post(`/api/broadcasts/${bc.id}/acknowledge`),
      opToken
    ).send({
      departmentId: d1.id,
      responseNote: 'Duplicate click',
      markCompleted: false,
    });
    expect(dupAck.status).toBe(409);

    // 4. Complete d1, then acknowledge & complete d2 -> broadcast auto-completes
    const comp1 = await withCsrf(
      request(app).post(`/api/broadcasts/${bc.id}/acknowledge`),
      opToken
    ).send({
      departmentId: d1.id,
      markCompleted: true,
    });
    expect(comp1.status).toBe(200);
    expect(comp1.body.broadcast.status).toBe('PUBLISHED');

    const comp2 = await withCsrf(
      request(app).post(`/api/broadcasts/${bc.id}/acknowledge`),
      opToken
    ).send({
      departmentId: d2.id,
      responseNote: 'Key clients notified',
      markCompleted: true,
    });
    expect(comp2.status).toBe(200);
    expect(comp2.body.broadcast.status).toBe('COMPLETED');
    expect(comp2.body.broadcast.summary.completedCount).toBe(2);
    expect(comp2.body.broadcast.summary.outstandingCount).toBe(0);

    // Subsequent ack on COMPLETED broadcast rejected
    const postCompleteAck = await withCsrf(
      request(app).post(`/api/broadcasts/${bc.id}/acknowledge`),
      opToken
    ).send({ departmentId: d2.id, markCompleted: true });
    expect(postCompleteAck.status).toBe(409);
  });

  it('enforces Viewer read-only restrictions, redacts private notes for Viewer, and preserves audit history on cancel', async () => {
    const { app } = buildTestApp();
    const adminToken = await loginAs(app, ADMIN_PASS, 'admin');
    const opToken = await loginAs(app, OP_PASS, 'operator');
    const viewerToken = await loginAs(app, VIEW_PASS, 'viewer');

    const dRes = await withCsrf(request(app).post('/api/departments'), adminToken).send({
      code: uniqueCode('RISK'),
      name: 'Travel Risk Unit',
    });
    const dept = dRes.body.department as DepartmentGroup;
    createdDepartmentIds.push(dept.id);

    const incident = await ingestOperationalIncident(app, opToken);
    const pubRes = await withCsrf(request(app).post('/api/broadcasts'), opToken).send({
      linkedIncidentId: incident.id,
      title: 'Hold Non-Essential FRA Departures',
      message: 'Advise travelers to delay travel until radar capacity recovers.',
      priority: 'HIGH',
      departmentIds: [dept.id],
      publishImmediately: true,
    });
    const bc = pubRes.body.broadcast as InternalBroadcast;
    createdBroadcastIds.push(bc.id);

    // Unauthenticated blocked
    expect((await request(app).get('/api/broadcasts')).status).toBe(401);
    expect((await request(app).get('/api/departments')).status).toBe(401);

    // Viewer blocked from all mutating endpoints and audit logs
    expect(
      (
        await withCsrf(request(app).post('/api/broadcasts'), viewerToken).send({
          linkedIncidentId: incident.id,
          title: 'Unauthorized',
          message: 'Viewer should not publish',
          priority: 'NORMAL',
          departmentIds: [dept.id],
        })
      ).status
    ).toBe(403);
    expect(
      (
        await withCsrf(request(app).post(`/api/broadcasts/${bc.id}/acknowledge`), viewerToken).send({
          departmentId: dept.id,
        })
      ).status
    ).toBe(403);
    expect(
      (
        await withCsrf(request(app).post(`/api/broadcasts/${bc.id}/cancel`), viewerToken).send({
          reason: 'Unauthorized',
        })
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/broadcasts/${bc.id}/audit`)
          .set('Authorization', `Bearer ${viewerToken}`)
      ).status
    ).toBe(403);

    // Operator acknowledges with private response note
    await withCsrf(request(app).post(`/api/broadcasts/${bc.id}/acknowledge`), opToken).send({
      departmentId: dept.id,
      responseNote: 'Internal staffing note — do not show on public wallboard',
      markCompleted: false,
    });

    // Viewer GET /api/broadcasts receives redacted note & usernames
    const viewerList = await request(app)
      .get('/api/broadcasts')
      .set('Authorization', `Bearer ${viewerToken}`);
    expect(viewerList.status).toBe(200);
    const viewerBc = (viewerList.body.broadcasts as InternalBroadcast[]).find((b) => b.id === bc.id)!;
    expect(viewerBc.createdBy).toBe('Operations Management');
    expect(viewerBc.recipients[0].responseNote).toBeNull();
    expect(viewerBc.recipients[0].acknowledgedBy).toBeNull();

    // Operator cancels broadcast -> prior acknowledgement preserved, audit entry appended
    const cancelRes = await withCsrf(
      request(app).post(`/api/broadcasts/${bc.id}/cancel`),
      opToken
    ).send({ reason: 'FRA radar restored early' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.broadcast.status).toBe('CANCELLED');
    expect(cancelRes.body.broadcast.summary.acknowledgedCount).toBe(1);

    const auditRes = await request(app)
      .get(`/api/broadcasts/${bc.id}/audit`)
      .set('Authorization', `Bearer ${opToken}`);
    expect(auditRes.status).toBe(200);
    const actions = (auditRes.body.auditLogs as Array<{ action: string }>).map((a) => a.action);
    expect(actions).toContain('BROADCAST_DRAFT_CREATED');
    expect(actions).toContain('BROADCAST_PUBLISHED');
    expect(actions).toContain('BROADCAST_ACKNOWLEDGED');
    expect(actions).toContain('BROADCAST_CANCELLED');
  });

  it('persists broadcasts, incident snapshots, acknowledgements, and audit history across server restarts in Cloud SQL and exposes Viewer-safe wallboard summaries', async () => {
    // --- Server Instance 1 ---
    const app1 = buildTestApp();
    const adminToken1 = await loginAs(app1.app, ADMIN_PASS, 'admin');
    const opToken1 = await loginAs(app1.app, OP_PASS, 'operator');

    const d1Res = await withCsrf(request(app1.app).post('/api/departments'), adminToken1).send({
      code: uniqueCode('RST1'),
      name: 'Emergency Operations Desk',
    });
    const d2Res = await withCsrf(request(app1.app).post('/api/departments'), adminToken1).send({
      code: uniqueCode('RST2'),
      name: 'Client Liaison Team',
    });
    const d1 = d1Res.body.department as DepartmentGroup;
    const d2 = d2Res.body.department as DepartmentGroup;
    createdDepartmentIds.push(d1.id, d2.id);

    const incident = await ingestOperationalIncident(app1.app, opToken1);

    const pubRes = await withCsrf(request(app1.app).post('/api/broadcasts'), opToken1).send({
      linkedIncidentId: incident.id,
      title: 'Restart-Durable FRA Instruction',
      message: 'Coordinate emergency hotel and rerouting protection for FRA departures.',
      priority: 'CRITICAL',
      departmentIds: [d1.id, d2.id],
      publishImmediately: true,
    });
    expect(pubRes.status).toBe(201);
    const publishedBc = pubRes.body.broadcast as InternalBroadcast;
    createdBroadcastIds.push(publishedBc.id);

    // Also create a DRAFT that must NOT appear on /api/wallboard
    const draftRes = await withCsrf(request(app1.app).post('/api/broadcasts'), opToken1).send({
      linkedIncidentId: incident.id,
      title: 'Unpublished Draft Instruction',
      message: 'Must remain hidden from /api/wallboard.',
      priority: 'NORMAL',
      departmentIds: [d1.id],
      publishImmediately: false,
    });
    expect(draftRes.status).toBe(201);
    const draftBc = draftRes.body.broadcast as InternalBroadcast;
    createdBroadcastIds.push(draftBc.id);

    // Acknowledge d1 on instance 1
    await withCsrf(
      request(app1.app).post(`/api/broadcasts/${publishedBc.id}/acknowledge`),
      opToken1
    ).send({
      departmentId: d1.id,
      responseNote: 'Private team shift lead note',
      markCompleted: false,
    });

    // Shut down server instance 1 timers (simulating process restart)
    app1.stopTimers();

    // --- Server Instance 2 (fresh in-memory newsItems cleared) ---
    const app2 = buildTestApp();
    const opToken2 = await loginAs(app2.app, OP_PASS, 'operator');
    const viewerToken2 = await loginAs(app2.app, VIEW_PASS, 'viewer');

    // Operator queries broadcasts after restart
    const postRestartList = await request(app2.app)
      .get('/api/broadcasts')
      .set('Authorization', `Bearer ${opToken2}`);
    expect(postRestartList.status).toBe(200);
    const reloaded = (postRestartList.body.broadcasts as InternalBroadcast[]).find(
      (b) => b.id === publishedBc.id
    )!;
    expect(reloaded).toBeTruthy();
    expect(reloaded.status).toBe('PUBLISHED');
    expect(reloaded.linkedIncidentId).toBe(incident.id);
    expect(reloaded.linkedIncidentHeadline).toContain('Frankfurt');
    expect(reloaded.linkedIncidentAirports).toContain('FRA');
    expect(reloaded.summary.acknowledgedCount).toBe(1);
    expect(reloaded.summary.outstandingDepartments).toEqual([d2.name]);
    const reloadedD1 = reloaded.recipients.find((r) => r.departmentId === d1.id)!;
    expect(reloadedD1.ackStatus).toBe('ACKNOWLEDGED');
    expect(reloadedD1.responseNote).toBe('Private team shift lead note');

    // Audit trail survives restart
    const postRestartAudit = await request(app2.app)
      .get(`/api/broadcasts/${publishedBc.id}/audit`)
      .set('Authorization', `Bearer ${opToken2}`);
    expect(postRestartAudit.status).toBe(200);
    expect(postRestartAudit.body.auditLogs.length).toBeGreaterThanOrEqual(3);

    // Viewer accesses /api/wallboard after restart -> published broadcast visible, draft excluded, private notes stripped
    const wallboardRes = await request(app2.app)
      .get('/api/wallboard')
      .set('Authorization', `Bearer ${viewerToken2}`);
    expect(wallboardRes.status).toBe(200);
    const wbPayload = wallboardRes.body as WallboardPayload;
    const wbBroadcasts = wbPayload.broadcasts ?? [];
    const wbMatch = wbBroadcasts.find((b) => b.id === publishedBc.id);
    expect(wbMatch).toBeTruthy();
    expect(wbMatch?.title).toBe('Restart-Durable FRA Instruction');
    expect(wbMatch?.acknowledgedCount).toBe(1);
    expect(wbMatch?.totalDepartments).toBe(2);
    expect(wbMatch?.outstandingDepartments).toEqual([d2.name]);
    expect(wbBroadcasts.some((b) => b.id === draftBc.id)).toBe(false);

    const rawWbJson = JSON.stringify(wbPayload);
    expect(rawWbJson).not.toContain('Private team shift lead note');
    expect(rawWbJson).not.toContain('Unpublished Draft Instruction');
    expect(rawWbJson).not.toContain('SQL_PASSWORD');
  });

  it('renders Stage 2C UI components cleanly with proper role isolation and wallboard broadcast visibility', () => {
    const sampleDept: DepartmentGroup = {
      id: 1,
      code: 'OPS_CTRL',
      name: 'Operations Control',
      description: 'Global duty desk',
      isActive: true,
      createdBy: 'admin',
      createdAt: '2026-11-30T10:00:00.000Z',
      updatedAt: '2026-11-30T10:00:00.000Z',
    };

    const sampleBroadcast: InternalBroadcast = {
      id: 'BC-UI1234',
      linkedIncidentId: 'INC-1',
      linkedIncidentHeadline: 'Frankfurt ATC Radar Outage',
      linkedIncidentSeverity: 'CRITICAL',
      linkedIncidentAirports: ['FRA'],
      title: 'Stand Up Frankfurt Rerouting Desk',
      message: 'Coordinate alternate routings via MUC and ZRH.',
      priority: 'CRITICAL',
      status: 'PUBLISHED',
      createdBy: 'operator',
      createdByRole: 'OPERATOR',
      publishedBy: 'operator',
      publishedAt: '2026-11-30T10:05:00.000Z',
      cancelledBy: null,
      cancelledAt: null,
      cancelReason: null,
      completedAt: null,
      createdAt: '2026-11-30T10:04:00.000Z',
      updatedAt: '2026-11-30T10:05:00.000Z',
      recipients: [
        {
          id: 10,
          broadcastId: 'BC-UI1234',
          departmentId: 1,
          departmentCode: 'OPS_CTRL',
          departmentName: 'Operations Control',
          deliveryStatus: 'VIEWED',
          ackStatus: 'PENDING',
          viewedBy: 'operator',
          viewedAt: '2026-11-30T10:06:00.000Z',
          acknowledgedBy: null,
          acknowledgedByRole: null,
          acknowledgedAt: null,
          completedBy: null,
          completedAt: null,
          responseNote: null,
          updatedAt: '2026-11-30T10:06:00.000Z',
        },
      ],
      summary: {
        totalRecipients: 1,
        viewedCount: 1,
        acknowledgedCount: 0,
        completedCount: 0,
        outstandingCount: 1,
        outstandingDepartments: ['Operations Control'],
      },
    };

    const adminMgmtHtml = renderToStaticMarkup(
      React.createElement(BroadcastManagementPanel, {
        userRole: 'ADMIN',
        incidents: [],
        departments: [sampleDept],
        broadcasts: [sampleBroadcast],
        loading: false,
        error: null,
        onCreateDepartment: async () => undefined,
        onUpdateDepartment: async () => undefined,
        onCreateBroadcast: async () => undefined,
        onUpdateDraftBroadcast: async () => undefined,
        onPublishBroadcast: async () => undefined,
        onCancelBroadcast: async () => undefined,
        onFetchAuditLogs: async () => [],
      })
    );
    expect(adminMgmtHtml).toContain('Configure Recipient Groups');
    expect(adminMgmtHtml).toContain('Create Internal Instruction');
    expect(adminMgmtHtml).toContain('Stand Up Frankfurt Rerouting Desk');
    expect(adminMgmtHtml).toContain('VIEWED · UNACKNOWLEDGED');

    const viewerMgmtHtml = renderToStaticMarkup(
      React.createElement(BroadcastManagementPanel, {
        userRole: 'VIEWER',
        incidents: [],
        departments: [sampleDept],
        broadcasts: [sampleBroadcast],
        loading: false,
        error: null,
        onCreateDepartment: async () => undefined,
        onUpdateDepartment: async () => undefined,
        onCreateBroadcast: async () => undefined,
        onUpdateDraftBroadcast: async () => undefined,
        onPublishBroadcast: async () => undefined,
        onCancelBroadcast: async () => undefined,
        onFetchAuditLogs: async () => [],
      })
    );
    expect(viewerMgmtHtml).not.toContain('Create Internal Instruction');
    expect(viewerMgmtHtml).not.toContain('Publish Instruction');

    const opInboxHtml = renderToStaticMarkup(
      React.createElement(DepartmentResponsePanel, {
        userRole: 'OPERATOR',
        departments: [sampleDept],
        broadcasts: [sampleBroadcast],
        incidents: [],
        onMarkViewed: async () => undefined,
        onAcknowledge: async () => undefined,
      })
    );
    expect(opInboxHtml).toContain('Department Response Inbox');
    expect(opInboxHtml).toContain('VIEWED · NOT ACKNOWLEDGED');
    expect(opInboxHtml).toContain('Acknowledge');

    const viewerInboxHtml = renderToStaticMarkup(
      React.createElement(DepartmentResponsePanel, {
        userRole: 'VIEWER',
        departments: [sampleDept],
        broadcasts: [sampleBroadcast],
        incidents: [],
        onMarkViewed: async () => undefined,
        onAcknowledge: async () => undefined,
      })
    );
    expect(viewerInboxHtml).not.toContain('Acknowledge &amp; Complete');

    const wbPayload: WallboardPayload = {
      generatedAt: '2026-11-30T10:10:00.000Z',
      lastSuccessfulRefreshAt: '2026-11-30T10:09:50.000Z',
      lastScanAttemptAt: '2026-11-30T10:09:50.000Z',
      lastScanError: null,
      isPolling: false,
      systemArmed: true,
      pollingIntervalSeconds: 20,
      isStale: false,
      incidents: [],
      broadcasts: [
        {
          id: 'BC-UI1234',
          linkedIncidentId: 'INC-1',
          linkedIncidentHeadline: 'Frankfurt ATC Radar Outage',
          linkedIncidentSeverity: 'CRITICAL',
          linkedIncidentAirports: ['FRA'],
          title: 'Stand Up Frankfurt Rerouting Desk',
          message: 'Coordinate alternate routings via MUC and ZRH.',
          priority: 'CRITICAL',
          publishedAt: '2026-11-30T10:05:00.000Z',
          targetDepartments: ['Operations Control'],
          acknowledgedCount: 0,
          completedCount: 0,
          totalDepartments: 1,
          outstandingDepartments: ['Operations Control'],
        },
      ],
    };

    const wallboardHtml = renderToStaticMarkup(
      React.createElement(WallboardView, {
        payload: wbPayload,
        loading: false,
        error: null,
        lastClientSyncAt: '2026-11-30T10:10:00.000Z',
        canAccessConsole: false,
        onRefresh: () => undefined,
        onNavigateToConsole: () => undefined,
        onLogout: () => undefined,
      })
    );
    expect(wallboardHtml).toContain('Internal Management Instructions');
    expect(wallboardHtml).toContain('Stand Up Frankfurt Rerouting Desk');
    expect(wallboardHtml).toContain('0/1 Acknowledged');
    expect(wallboardHtml).toContain('Outstanding: Operations Control');
  });
});
