import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { SkyAlertDb } from './index.ts';
import {
  broadcastAuditLogs,
  broadcastRecipients,
  broadcasts,
  departments,
} from './schema.ts';
import type {
  AlertSeverity,
  BroadcastAckStatus,
  BroadcastAuditEntry,
  BroadcastDeliveryStatus,
  BroadcastPriority,
  BroadcastRecipientRecord,
  BroadcastStatus,
  DepartmentGroup,
  InternalBroadcast,
  UserRole,
  WallboardBroadcastSummary,
} from '../types/alert.ts';

export class BroadcastStoreError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 500, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'BroadcastStoreError';
    this.statusCode = statusCode;
  }
}

export interface BroadcastActor {
  username: string;
  role: UserRole;
}

export interface IncidentSnapshotInput {
  id: string;
  headline: string;
  severity: AlertSeverity;
  airports: string[];
}

export interface BroadcastStore {
  listDepartments(includeInactive?: boolean): Promise<DepartmentGroup[]>;
  createDepartment(
    input: { code: string; name: string; description?: string },
    actor: BroadcastActor
  ): Promise<DepartmentGroup>;
  updateDepartment(
    id: number,
    input: { name?: string; description?: string; isActive?: boolean },
    actor: BroadcastActor
  ): Promise<DepartmentGroup>;
  listBroadcasts(options?: { redactForViewer?: boolean }): Promise<InternalBroadcast[]>;
  getBroadcastById(id: string, options?: { redactForViewer?: boolean }): Promise<InternalBroadcast | null>;
  createBroadcast(
    input: {
      title: string;
      message: string;
      priority: BroadcastPriority;
      departmentIds: number[];
      publishImmediately?: boolean;
    },
    incident: IncidentSnapshotInput,
    actor: BroadcastActor
  ): Promise<InternalBroadcast>;
  updateDraftBroadcast(
    id: string,
    input: {
      title?: string;
      message?: string;
      priority?: BroadcastPriority;
      departmentIds?: number[];
    },
    actor: BroadcastActor
  ): Promise<InternalBroadcast>;
  publishBroadcast(id: string, actor: BroadcastActor): Promise<InternalBroadcast>;
  cancelBroadcast(id: string, reason: string | undefined, actor: BroadcastActor): Promise<InternalBroadcast>;
  markBroadcastViewed(
    broadcastId: string,
    departmentId: number,
    actor: BroadcastActor
  ): Promise<InternalBroadcast>;
  acknowledgeBroadcast(
    broadcastId: string,
    input: { departmentId: number; responseNote?: string; markCompleted?: boolean },
    actor: BroadcastActor
  ): Promise<InternalBroadcast>;
  getBroadcastAuditLogs(broadcastId: string): Promise<BroadcastAuditEntry[]>;
  listWallboardBroadcasts(): Promise<WallboardBroadcastSummary[]>;
}

function getPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const rec = err as { code?: unknown; cause?: unknown };
  if (typeof rec.code === 'string') return rec.code;
  if (rec.cause && typeof rec.cause === 'object') {
    const causeCode = (rec.cause as { code?: unknown }).code;
    if (typeof causeCode === 'string') return causeCode;
  }
  return undefined;
}

function toIso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  if (typeof d === 'string') return d;
  return d.toISOString();
}

function mapDepartmentRow(row: typeof departments.$inferSelect): DepartmentGroup {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    isActive: row.isActive,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapRecipientRow(
  row: typeof broadcastRecipients.$inferSelect,
  redactForViewer: boolean
): BroadcastRecipientRecord {
  return {
    id: row.id,
    broadcastId: row.broadcastId,
    departmentId: row.departmentId,
    departmentCode: row.departmentCode,
    departmentName: row.departmentName,
    deliveryStatus: row.deliveryStatus as BroadcastDeliveryStatus,
    ackStatus: row.ackStatus as BroadcastAckStatus,
    viewedBy: redactForViewer ? null : row.viewedBy,
    viewedAt: toIso(row.viewedAt),
    acknowledgedBy: redactForViewer ? null : row.acknowledgedBy,
    acknowledgedByRole: redactForViewer ? null : row.acknowledgedByRole,
    acknowledgedAt: toIso(row.acknowledgedAt),
    completedBy: redactForViewer ? null : row.completedBy,
    completedAt: toIso(row.completedAt),
    responseNote: redactForViewer ? null : row.responseNote,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapBroadcastRow(
  row: typeof broadcasts.$inferSelect,
  recipientRows: Array<typeof broadcastRecipients.$inferSelect>,
  redactForViewer: boolean
): InternalBroadcast {
  const mappedRecipients = recipientRows
    .slice()
    .sort((a, b) => a.departmentName.localeCompare(b.departmentName))
    .map((r) => mapRecipientRow(r, redactForViewer));

  const viewedCount = mappedRecipients.filter((r) => r.deliveryStatus === 'VIEWED').length;
  const acknowledgedCount = mappedRecipients.filter(
    (r) => r.ackStatus === 'ACKNOWLEDGED' || r.ackStatus === 'COMPLETED'
  ).length;
  const completedCount = mappedRecipients.filter((r) => r.ackStatus === 'COMPLETED').length;
  const outstandingDepartments = mappedRecipients
    .filter((r) => r.ackStatus === 'PENDING')
    .map((r) => r.departmentName);

  const airports = row.linkedIncidentAirports
    ? row.linkedIncidentAirports
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean)
    : [];

  return {
    id: row.id,
    linkedIncidentId: row.linkedIncidentId,
    linkedIncidentHeadline: row.linkedIncidentHeadline,
    linkedIncidentSeverity: row.linkedIncidentSeverity as AlertSeverity,
    linkedIncidentAirports: airports,
    title: row.title,
    message: row.message,
    priority: row.priority as BroadcastPriority,
    status: row.status as BroadcastStatus,
    createdBy: redactForViewer ? 'Operations Management' : row.createdBy,
    createdByRole: row.createdByRole,
    publishedBy: redactForViewer ? null : row.publishedBy,
    publishedAt: toIso(row.publishedAt),
    cancelledBy: redactForViewer ? null : row.cancelledBy,
    cancelledAt: toIso(row.cancelledAt),
    cancelReason: redactForViewer ? null : row.cancelReason,
    completedAt: toIso(row.completedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    recipients: mappedRecipients,
    summary: {
      totalRecipients: mappedRecipients.length,
      viewedCount,
      acknowledgedCount,
      completedCount,
      outstandingCount: outstandingDepartments.length,
      outstandingDepartments,
    },
  };
}

const WALLBOARD_PRIORITY_ORDER: Record<BroadcastPriority, number> = {
  CRITICAL: 3,
  HIGH: 2,
  NORMAL: 1,
};

export function createPgBroadcastStore(db: SkyAlertDb): BroadcastStore {
  async function loadBroadcastInContext(
    tx: Pick<SkyAlertDb, 'select'>,
    id: string,
    redactForViewer = false
  ): Promise<InternalBroadcast | null> {
    const rows = await tx.select().from(broadcasts).where(eq(broadcasts.id, id));
    if (rows.length === 0) return null;
    const recRows = await tx
      .select()
      .from(broadcastRecipients)
      .where(eq(broadcastRecipients.broadcastId, id));
    return mapBroadcastRow(rows[0], recRows, redactForViewer);
  }

  function wrapDbError(actionLabel: string, error: unknown): never {
    if (error instanceof BroadcastStoreError) throw error;
    const code = getPgErrorCode(error);
    if (code === '23505') {
      throw new BroadcastStoreError('Duplicate record conflict while saving data.', 409, {
        cause: error,
      });
    }
    if (code === '23503') {
      throw new BroadcastStoreError('Referenced department or broadcast record does not exist.', 400, {
        cause: error,
      });
    }
    console.error(`[SkyAlert DB] ${actionLabel} failed:`, error instanceof Error ? error.message : String(error));
    throw new BroadcastStoreError('Database operation failed. Please try again later.', 500, {
      cause: error,
    });
  }

  return {
    async listDepartments(includeInactive = true): Promise<DepartmentGroup[]> {
      try {
        const rows = includeInactive
          ? await db.select().from(departments).orderBy(asc(departments.name))
          : await db
              .select()
              .from(departments)
              .where(eq(departments.isActive, true))
              .orderBy(asc(departments.name));
        return rows.map(mapDepartmentRow);
      } catch (error) {
        wrapDbError('listDepartments', error);
      }
    },

    async createDepartment(input, actor): Promise<DepartmentGroup> {
      try {
        const cleanCode = input.code.trim().toUpperCase();
        const cleanName = input.name.trim();
        const cleanDesc = (input.description ?? '').trim();

        return await db.transaction(async (tx) => {
          const [created] = await tx
            .insert(departments)
            .values({
              code: cleanCode,
              name: cleanName,
              description: cleanDesc,
              isActive: true,
              createdBy: actor.username,
            })
            .returning();

          await tx.insert(broadcastAuditLogs).values({
            broadcastId: null,
            departmentId: created.id,
            action: 'DEPARTMENT_CREATED',
            actorUsername: actor.username,
            actorRole: actor.role,
            details: `Created department group ${cleanCode} (${cleanName})`,
          });

          return mapDepartmentRow(created);
        });
      } catch (error) {
        if (getPgErrorCode(error) === '23505') {
          throw new BroadcastStoreError(`Department code "${input.code.trim().toUpperCase()}" already exists.`, 409, {
            cause: error,
          });
        }
        wrapDbError('createDepartment', error);
      }
    },

    async updateDepartment(id, input, actor): Promise<DepartmentGroup> {
      try {
        return await db.transaction(async (tx) => {
          const existingRows = await tx.select().from(departments).where(eq(departments.id, id));
          if (existingRows.length === 0) {
            throw new BroadcastStoreError('Department group not found.', 404);
          }

          const existing = existingRows[0];
          const nextName = input.name !== undefined ? input.name.trim() : existing.name;
          const nextDesc = input.description !== undefined ? input.description.trim() : existing.description;
          const nextActive = input.isActive !== undefined ? input.isActive : existing.isActive;

          const [updated] = await tx
            .update(departments)
            .set({
              name: nextName,
              description: nextDesc,
              isActive: nextActive,
              updatedAt: new Date(),
            })
            .where(eq(departments.id, id))
            .returning();

          await tx.insert(broadcastAuditLogs).values({
            broadcastId: null,
            departmentId: id,
            action: 'DEPARTMENT_UPDATED',
            actorUsername: actor.username,
            actorRole: actor.role,
            details: `Updated department ${updated.code}: active=${updated.isActive}, name=${updated.name}`,
          });

          return mapDepartmentRow(updated);
        });
      } catch (error) {
        wrapDbError('updateDepartment', error);
      }
    },

    async listBroadcasts(options): Promise<InternalBroadcast[]> {
      const redactForViewer = Boolean(options?.redactForViewer);
      try {
        const bRows = await db.select().from(broadcasts).orderBy(desc(broadcasts.createdAt));
        if (bRows.length === 0) return [];
        const ids = bRows.map((b) => b.id);
        const rRows = await db
          .select()
          .from(broadcastRecipients)
          .where(inArray(broadcastRecipients.broadcastId, ids));

        const byBroadcast = new Map<string, Array<typeof broadcastRecipients.$inferSelect>>();
        for (const r of rRows) {
          const list = byBroadcast.get(r.broadcastId) ?? [];
          list.push(r);
          byBroadcast.set(r.broadcastId, list);
        }

        return bRows.map((b) => mapBroadcastRow(b, byBroadcast.get(b.id) ?? [], redactForViewer));
      } catch (error) {
        wrapDbError('listBroadcasts', error);
      }
    },

    async getBroadcastById(id, options): Promise<InternalBroadcast | null> {
      try {
        return await loadBroadcastInContext(db, id, Boolean(options?.redactForViewer));
      } catch (error) {
        wrapDbError('getBroadcastById', error);
      }
    },

    async createBroadcast(input, incident, actor): Promise<InternalBroadcast> {
      const uniqueDeptIds = Array.from(new Set(input.departmentIds));
      try {
        return await db.transaction(async (tx) => {
          const deptRows = await tx
            .select()
            .from(departments)
            .where(and(inArray(departments.id, uniqueDeptIds), eq(departments.isActive, true)));

          if (deptRows.length !== uniqueDeptIds.length) {
            throw new BroadcastStoreError(
              'One or more selected target departments do not exist or are inactive.',
              400
            );
          }

          const now = new Date();
          const broadcastId = `BC-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
          const publishImmediately = Boolean(input.publishImmediately);
          const status: BroadcastStatus = publishImmediately ? 'PUBLISHED' : 'DRAFT';
          const deliveryStatus: BroadcastDeliveryStatus = publishImmediately
            ? 'PUBLISHED'
            : 'PENDING_PUBLICATION';

          await tx.insert(broadcasts).values({
            id: broadcastId,
            linkedIncidentId: incident.id,
            linkedIncidentHeadline: incident.headline,
            linkedIncidentSeverity: incident.severity,
            linkedIncidentAirports: incident.airports.join(','),
            title: input.title.trim(),
            message: input.message.trim(),
            priority: input.priority,
            status,
            createdBy: actor.username,
            createdByRole: actor.role,
            publishedBy: publishImmediately ? actor.username : null,
            publishedAt: publishImmediately ? now : null,
            createdAt: now,
            updatedAt: now,
          });

          await tx.insert(broadcastRecipients).values(
            deptRows.map((dept) => ({
              broadcastId,
              departmentId: dept.id,
              departmentCode: dept.code,
              departmentName: dept.name,
              deliveryStatus,
              ackStatus: 'PENDING',
              updatedAt: now,
            }))
          );

          await tx.insert(broadcastAuditLogs).values({
            broadcastId,
            action: 'BROADCAST_DRAFT_CREATED',
            actorUsername: actor.username,
            actorRole: actor.role,
            details: `Created broadcast "${input.title.trim()}" linked to ${incident.id} for ${deptRows.map((d) => d.code).join(', ')}`,
            createdAt: now,
          });

          if (publishImmediately) {
            await tx.insert(broadcastAuditLogs).values({
              broadcastId,
              action: 'BROADCAST_PUBLISHED',
              actorUsername: actor.username,
              actorRole: actor.role,
              details: `Published instruction to ${deptRows.map((d) => d.code).join(', ')}`,
              createdAt: now,
            });
          }

          const created = await loadBroadcastInContext(tx, broadcastId, false);
          if (!created) {
            throw new BroadcastStoreError('Broadcast creation verification failed.', 500);
          }
          return created;
        });
      } catch (error) {
        wrapDbError('createBroadcast', error);
      }
    },

    async updateDraftBroadcast(id, input, actor): Promise<InternalBroadcast> {
      try {
        return await db.transaction(async (tx) => {
          const existingRows = await tx.select().from(broadcasts).where(eq(broadcasts.id, id));
          if (existingRows.length === 0) {
            throw new BroadcastStoreError('Broadcast not found.', 404);
          }
          const existing = existingRows[0];
          if (existing.status !== 'DRAFT') {
            throw new BroadcastStoreError(
              `Broadcast ${id} is ${existing.status}; published, completed, or cancelled instructions cannot be overwritten.`,
              409
            );
          }

          const now = new Date();
          await tx
            .update(broadcasts)
            .set({
              title: input.title !== undefined ? input.title.trim() : existing.title,
              message: input.message !== undefined ? input.message.trim() : existing.message,
              priority: input.priority !== undefined ? input.priority : existing.priority,
              updatedAt: now,
            })
            .where(eq(broadcasts.id, id));

          if (input.departmentIds !== undefined) {
            const uniqueDeptIds = Array.from(new Set(input.departmentIds));
            const deptRows = await tx
              .select()
              .from(departments)
              .where(and(inArray(departments.id, uniqueDeptIds), eq(departments.isActive, true)));
            if (deptRows.length !== uniqueDeptIds.length) {
              throw new BroadcastStoreError(
                'One or more selected target departments do not exist or are inactive.',
                400
              );
            }

            await tx.delete(broadcastRecipients).where(eq(broadcastRecipients.broadcastId, id));
            await tx.insert(broadcastRecipients).values(
              deptRows.map((dept) => ({
                broadcastId: id,
                departmentId: dept.id,
                departmentCode: dept.code,
                departmentName: dept.name,
                deliveryStatus: 'PENDING_PUBLICATION',
                ackStatus: 'PENDING',
                updatedAt: now,
              }))
            );
          }

          await tx.insert(broadcastAuditLogs).values({
            broadcastId: id,
            action: 'BROADCAST_DRAFT_UPDATED',
            actorUsername: actor.username,
            actorRole: actor.role,
            details: `Updated draft broadcast "${input.title?.trim() ?? existing.title}"`,
            createdAt: now,
          });

          const updated = await loadBroadcastInContext(tx, id, false);
          if (!updated) throw new BroadcastStoreError('Broadcast not found.', 404);
          return updated;
        });
      } catch (error) {
        wrapDbError('updateDraftBroadcast', error);
      }
    },

    async publishBroadcast(id, actor): Promise<InternalBroadcast> {
      try {
        return await db.transaction(async (tx) => {
          const existingRows = await tx.select().from(broadcasts).where(eq(broadcasts.id, id));
          if (existingRows.length === 0) {
            throw new BroadcastStoreError('Broadcast not found.', 404);
          }
          const existing = existingRows[0];
          if (existing.status !== 'DRAFT') {
            throw new BroadcastStoreError(
              `Broadcast ${id} cannot be published from status ${existing.status}.`,
              409
            );
          }

          const recRows = await tx
            .select()
            .from(broadcastRecipients)
            .where(eq(broadcastRecipients.broadcastId, id));
          if (recRows.length === 0) {
            throw new BroadcastStoreError('Cannot publish a broadcast without target departments.', 400);
          }

          const now = new Date();
          await tx
            .update(broadcasts)
            .set({
              status: 'PUBLISHED',
              publishedBy: actor.username,
              publishedAt: now,
              updatedAt: now,
            })
            .where(eq(broadcasts.id, id));

          await tx
            .update(broadcastRecipients)
            .set({
              deliveryStatus: 'PUBLISHED',
              updatedAt: now,
            })
            .where(eq(broadcastRecipients.broadcastId, id));

          await tx.insert(broadcastAuditLogs).values({
            broadcastId: id,
            action: 'BROADCAST_PUBLISHED',
            actorUsername: actor.username,
            actorRole: actor.role,
            details: `Published broadcast to ${recRows.map((r) => r.departmentCode).join(', ')}`,
            createdAt: now,
          });

          const published = await loadBroadcastInContext(tx, id, false);
          if (!published) throw new BroadcastStoreError('Broadcast not found.', 404);
          return published;
        });
      } catch (error) {
        wrapDbError('publishBroadcast', error);
      }
    },

    async cancelBroadcast(id, reason, actor): Promise<InternalBroadcast> {
      try {
        return await db.transaction(async (tx) => {
          const existingRows = await tx.select().from(broadcasts).where(eq(broadcasts.id, id));
          if (existingRows.length === 0) {
            throw new BroadcastStoreError('Broadcast not found.', 404);
          }
          const existing = existingRows[0];
          if (existing.status === 'CANCELLED' || existing.status === 'COMPLETED') {
            throw new BroadcastStoreError(
              `Broadcast ${id} is already ${existing.status} and cannot be cancelled.`,
              409
            );
          }

          const now = new Date();
          const cleanReason = reason?.trim() || 'Cancelled by operations management';
          await tx
            .update(broadcasts)
            .set({
              status: 'CANCELLED',
              cancelledBy: actor.username,
              cancelledAt: now,
              cancelReason: cleanReason,
              updatedAt: now,
            })
            .where(eq(broadcasts.id, id));

          await tx.insert(broadcastAuditLogs).values({
            broadcastId: id,
            action: 'BROADCAST_CANCELLED',
            actorUsername: actor.username,
            actorRole: actor.role,
            details: `Cancelled broadcast from ${existing.status}: ${cleanReason}`,
            createdAt: now,
          });

          const cancelled = await loadBroadcastInContext(tx, id, false);
          if (!cancelled) throw new BroadcastStoreError('Broadcast not found.', 404);
          return cancelled;
        });
      } catch (error) {
        wrapDbError('cancelBroadcast', error);
      }
    },

    async markBroadcastViewed(broadcastId, departmentId, actor): Promise<InternalBroadcast> {
      try {
        return await db.transaction(async (tx) => {
          const bRows = await tx.select().from(broadcasts).where(eq(broadcasts.id, broadcastId));
          if (bRows.length === 0) {
            throw new BroadcastStoreError('Broadcast not found.', 404);
          }
          if (bRows[0].status !== 'PUBLISHED') {
            throw new BroadcastStoreError(
              `Broadcast ${broadcastId} is ${bRows[0].status}; only PUBLISHED broadcasts can be marked viewed.`,
              409
            );
          }

          const recRows = await tx
            .select()
            .from(broadcastRecipients)
            .where(
              and(
                eq(broadcastRecipients.broadcastId, broadcastId),
                eq(broadcastRecipients.departmentId, departmentId)
              )
            );
          if (recRows.length === 0) {
            throw new BroadcastStoreError('Target department record not found for this broadcast.', 404);
          }

          const rec = recRows[0];
          if (rec.deliveryStatus === 'PUBLISHED') {
            const now = new Date();
            await tx
              .update(broadcastRecipients)
              .set({
                deliveryStatus: 'VIEWED',
                viewedBy: actor.username,
                viewedAt: now,
                updatedAt: now,
              })
              .where(eq(broadcastRecipients.id, rec.id));

            await tx.insert(broadcastAuditLogs).values({
              broadcastId,
              departmentId,
              action: 'BROADCAST_VIEWED',
              actorUsername: actor.username,
              actorRole: actor.role,
              details: `Department ${rec.departmentCode} viewed instruction (awaiting acknowledgement)`,
              createdAt: now,
            });
          }

          const loaded = await loadBroadcastInContext(tx, broadcastId, false);
          if (!loaded) throw new BroadcastStoreError('Broadcast not found.', 404);
          return loaded;
        });
      } catch (error) {
        wrapDbError('markBroadcastViewed', error);
      }
    },

    async acknowledgeBroadcast(broadcastId, input, actor): Promise<InternalBroadcast> {
      try {
        return await db.transaction(async (tx) => {
          const bRows = await tx.select().from(broadcasts).where(eq(broadcasts.id, broadcastId));
          if (bRows.length === 0) {
            throw new BroadcastStoreError('Broadcast not found.', 404);
          }
          const broadcast = bRows[0];
          if (broadcast.status !== 'PUBLISHED') {
            throw new BroadcastStoreError(
              `Broadcast ${broadcastId} is ${broadcast.status} and cannot accept acknowledgements.`,
              409
            );
          }

          const recRows = await tx
            .select()
            .from(broadcastRecipients)
            .where(
              and(
                eq(broadcastRecipients.broadcastId, broadcastId),
                eq(broadcastRecipients.departmentId, input.departmentId)
              )
            );
          if (recRows.length === 0) {
            throw new BroadcastStoreError('Target department record not found for this broadcast.', 404);
          }

          const rec = recRows[0];
          const markCompleted = Boolean(input.markCompleted);
          const cleanNote = input.responseNote?.trim() || null;
          const now = new Date();

          if (rec.ackStatus === 'COMPLETED') {
            throw new BroadcastStoreError(
              `Department ${rec.departmentCode} has already completed response for broadcast ${broadcastId}.`,
              409
            );
          }

          if (rec.ackStatus === 'ACKNOWLEDGED' && !markCompleted) {
            throw new BroadcastStoreError(
              `Duplicate acknowledgement blocked: department ${rec.departmentCode} has already acknowledged broadcast ${broadcastId}.`,
              409
            );
          }

          if (rec.ackStatus === 'PENDING') {
            await tx
              .update(broadcastRecipients)
              .set({
                deliveryStatus: 'VIEWED',
                viewedBy: rec.viewedBy ?? actor.username,
                viewedAt: rec.viewedAt ?? now,
                ackStatus: markCompleted ? 'COMPLETED' : 'ACKNOWLEDGED',
                acknowledgedBy: actor.username,
                acknowledgedByRole: actor.role,
                acknowledgedAt: now,
                completedBy: markCompleted ? actor.username : null,
                completedAt: markCompleted ? now : null,
                responseNote: cleanNote,
                updatedAt: now,
              })
              .where(eq(broadcastRecipients.id, rec.id));

            await tx.insert(broadcastAuditLogs).values({
              broadcastId,
              departmentId: rec.departmentId,
              action: 'BROADCAST_ACKNOWLEDGED',
              actorUsername: actor.username,
              actorRole: actor.role,
              details: `Department ${rec.departmentCode} acknowledged instruction${cleanNote ? ` · Note: ${cleanNote}` : ''}`,
              createdAt: now,
            });

            if (markCompleted) {
              await tx.insert(broadcastAuditLogs).values({
                broadcastId,
                departmentId: rec.departmentId,
                action: 'BROADCAST_RESPONSE_COMPLETED',
                actorUsername: actor.username,
                actorRole: actor.role,
                details: `Department ${rec.departmentCode} marked response completed${cleanNote ? ` · Note: ${cleanNote}` : ''}`,
                createdAt: now,
              });
            }
          } else if (rec.ackStatus === 'ACKNOWLEDGED' && markCompleted) {
            const nextNote = cleanNote ?? rec.responseNote;
            await tx
              .update(broadcastRecipients)
              .set({
                ackStatus: 'COMPLETED',
                completedBy: actor.username,
                completedAt: now,
                responseNote: nextNote,
                updatedAt: now,
              })
              .where(eq(broadcastRecipients.id, rec.id));

            await tx.insert(broadcastAuditLogs).values({
              broadcastId,
              departmentId: rec.departmentId,
              action: 'BROADCAST_RESPONSE_COMPLETED',
              actorUsername: actor.username,
              actorRole: actor.role,
              details: `Department ${rec.departmentCode} marked response completed${nextNote ? ` · Note: ${nextNote}` : ''}`,
              createdAt: now,
            });
          }

          // Auto-complete broadcast once every target department reaches COMPLETED
          const allRecs = await tx
            .select()
            .from(broadcastRecipients)
            .where(eq(broadcastRecipients.broadcastId, broadcastId));
          const allCompleted = allRecs.length > 0 && allRecs.every((r) => r.ackStatus === 'COMPLETED');

          if (allCompleted) {
            await tx
              .update(broadcasts)
              .set({
                status: 'COMPLETED',
                completedAt: now,
                updatedAt: now,
              })
              .where(eq(broadcasts.id, broadcastId));

            await tx.insert(broadcastAuditLogs).values({
              broadcastId,
              action: 'BROADCAST_AUTO_COMPLETED',
              actorUsername: actor.username,
              actorRole: actor.role,
              details: 'All targeted departments completed response; broadcast marked COMPLETED.',
              createdAt: now,
            });
          } else {
            await tx
              .update(broadcasts)
              .set({ updatedAt: now })
              .where(eq(broadcasts.id, broadcastId));
          }

          const updated = await loadBroadcastInContext(tx, broadcastId, false);
          if (!updated) throw new BroadcastStoreError('Broadcast not found.', 404);
          return updated;
        });
      } catch (error) {
        wrapDbError('acknowledgeBroadcast', error);
      }
    },

    async getBroadcastAuditLogs(broadcastId): Promise<BroadcastAuditEntry[]> {
      try {
        const bRows = await db.select().from(broadcasts).where(eq(broadcasts.id, broadcastId));
        if (bRows.length === 0) {
          throw new BroadcastStoreError('Broadcast not found.', 404);
        }

        const rows = await db
          .select()
          .from(broadcastAuditLogs)
          .where(eq(broadcastAuditLogs.broadcastId, broadcastId))
          .orderBy(desc(broadcastAuditLogs.createdAt), desc(broadcastAuditLogs.id));

        return rows.map((row) => ({
          id: row.id,
          broadcastId: row.broadcastId,
          departmentId: row.departmentId,
          action: row.action,
          actorUsername: row.actorUsername,
          actorRole: row.actorRole,
          details: row.details,
          createdAt: row.createdAt.toISOString(),
        }));
      } catch (error) {
        wrapDbError('getBroadcastAuditLogs', error);
      }
    },

    async listWallboardBroadcasts(): Promise<WallboardBroadcastSummary[]> {
      try {
        const publishedRows = await db
          .select()
          .from(broadcasts)
          .where(eq(broadcasts.status, 'PUBLISHED'))
          .orderBy(desc(broadcasts.publishedAt));

        if (publishedRows.length === 0) return [];
        const ids = publishedRows.map((b) => b.id);
        const recRows = await db
          .select()
          .from(broadcastRecipients)
          .where(inArray(broadcastRecipients.broadcastId, ids));

        const byBroadcast = new Map<string, Array<typeof broadcastRecipients.$inferSelect>>();
        for (const r of recRows) {
          const list = byBroadcast.get(r.broadcastId) ?? [];
          list.push(r);
          byBroadcast.set(r.broadcastId, list);
        }

        return publishedRows
          .map((row): WallboardBroadcastSummary => {
            const recs = (byBroadcast.get(row.id) ?? []).sort((a, b) =>
              a.departmentName.localeCompare(b.departmentName)
            );
            const acknowledgedCount = recs.filter(
              (r) => r.ackStatus === 'ACKNOWLEDGED' || r.ackStatus === 'COMPLETED'
            ).length;
            const completedCount = recs.filter((r) => r.ackStatus === 'COMPLETED').length;
            const outstandingDepartments = recs
              .filter((r) => r.ackStatus === 'PENDING')
              .map((r) => r.departmentName);

            return {
              id: row.id,
              linkedIncidentId: row.linkedIncidentId,
              linkedIncidentHeadline: row.linkedIncidentHeadline,
              linkedIncidentSeverity: row.linkedIncidentSeverity as AlertSeverity,
              linkedIncidentAirports: row.linkedIncidentAirports
                ? row.linkedIncidentAirports
                    .split(',')
                    .map((c) => c.trim())
                    .filter(Boolean)
                : [],
              title: row.title,
              message: row.message,
              priority: row.priority as BroadcastPriority,
              publishedAt: (row.publishedAt ?? row.createdAt).toISOString(),
              targetDepartments: recs.map((r) => r.departmentName),
              acknowledgedCount,
              completedCount,
              totalDepartments: recs.length,
              outstandingDepartments,
            };
          })
          .sort((a, b) => {
            const prioDiff =
              WALLBOARD_PRIORITY_ORDER[b.priority] - WALLBOARD_PRIORITY_ORDER[a.priority];
            if (prioDiff !== 0) return prioDiff;
            return Date.parse(b.publishedAt) - Date.parse(a.publishedAt);
          });
      } catch (error) {
        wrapDbError('listWallboardBroadcasts', error);
      }
    },
  };
}
