import crypto from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import type { SkyAlertDb } from './index.ts';
import { broadcastAuditLogs, opsUsers } from './schema.ts';
import type { OpsUserAccount, UserRole } from '../types/alert.ts';

export class UserStoreError extends Error {
  public readonly statusCode: number;

  constructor(message: string, statusCode = 500, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UserStoreError';
    this.statusCode = statusCode;
  }
}

export interface UserActor {
  username: string;
  role: UserRole;
}

export type PinAuthResult =
  | { status: 'ACTIVE'; user: OpsUserAccount }
  | { status: 'INACTIVE'; user: OpsUserAccount }
  | { status: 'NOT_FOUND' };

export interface UserStore {
  listUsers(): Promise<OpsUserAccount[]>;
  hasAnyActiveUser(): Promise<boolean>;
  hasActiveAdmin(): Promise<boolean>;
  authenticateByPin(pin: string, username?: string): Promise<PinAuthResult>;
  isPinInUse(pin: string, excludeUserId?: number): Promise<boolean>;
  createUser(
    input: {
      userKey: string;
      displayName: string;
      role: UserRole;
      pin: string;
      isActive?: boolean;
    },
    actor: UserActor
  ): Promise<OpsUserAccount>;
  updateUser(
    id: number,
    input: {
      displayName?: string;
      role?: UserRole;
      isActive?: boolean;
    },
    actor: UserActor,
    options?: { hasEnvAdminFallback?: boolean }
  ): Promise<{ user: OpsUserAccount; previousUserKey: string }>;
  resetUserPin(
    id: number,
    newPin: string,
    actor: UserActor
  ): Promise<OpsUserAccount>;
}

function hashPin(pin: string, saltHex?: string): { salt: string; hashHex: string } {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pin, salt, 64);
  return { salt, hashHex: derived.toString('hex') };
}

function verifyPinHash(pin: string, salt: string, expectedHex: string): boolean {
  try {
    const derived = crypto.scryptSync(pin, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function mapUserRow(row: typeof opsUsers.$inferSelect): OpsUserAccount {
  return {
    id: row.id,
    userKey: row.userKey,
    displayName: row.displayName,
    role: row.role as UserRole,
    isActive: row.isActive,
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastLoginAt: row.lastLoginAt ? row.lastLoginAt.toISOString() : null,
  };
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

export function createPgUserStore(db: SkyAlertDb): UserStore {
  function wrapDbError(actionLabel: string, error: unknown): never {
    if (error instanceof UserStoreError) throw error;
    const code = getPgErrorCode(error);
    if (code === '23505') {
      throw new UserStoreError('A user with that identity already exists.', 409, {
        cause: error,
      });
    }
    console.error(
      `[SkyAlert UserDB] ${actionLabel} failed:`,
      error instanceof Error ? error.message : String(error)
    );
    throw new UserStoreError('User directory database error. Please try again later.', 500, {
      cause: error,
    });
  }

  return {
    async listUsers(): Promise<OpsUserAccount[]> {
      try {
        const rows = await db
          .select()
          .from(opsUsers)
          .orderBy(asc(opsUsers.role), asc(opsUsers.displayName), asc(opsUsers.userKey));
        return rows.map(mapUserRow);
      } catch (error) {
        wrapDbError('listUsers', error);
      }
    },

    async hasAnyActiveUser(): Promise<boolean> {
      try {
        const rows = await db
          .select({ id: opsUsers.id })
          .from(opsUsers)
          .where(eq(opsUsers.isActive, true))
          .limit(1);
        return rows.length > 0;
      } catch (error) {
        console.warn(
          '[SkyAlert UserDB] hasAnyActiveUser notice:',
          error instanceof Error ? error.message : String(error)
        );
        return false;
      }
    },

    async hasActiveAdmin(): Promise<boolean> {
      try {
        const rows = await db.select().from(opsUsers).where(eq(opsUsers.isActive, true));
        return rows.some((r) => r.role === 'ADMIN');
      } catch {
        return false;
      }
    },

    async authenticateByPin(pin: string, username?: string): Promise<PinAuthResult> {
      try {
        const cleanUser = username?.trim().toLowerCase();
        const rows = cleanUser
          ? await db.select().from(opsUsers).where(eq(opsUsers.userKey, cleanUser))
          : await db.select().from(opsUsers);

        let inactiveMatch: OpsUserAccount | null = null;
        for (const row of rows) {
          if (verifyPinHash(pin, row.pinSalt, row.pinHash)) {
            const mapped = mapUserRow(row);
            if (!row.isActive) {
              inactiveMatch = mapped;
              continue;
            }
            const now = new Date();
            await db
              .update(opsUsers)
              .set({ lastLoginAt: now })
              .where(eq(opsUsers.id, row.id));
            return {
              status: 'ACTIVE',
              user: { ...mapped, lastLoginAt: now.toISOString() },
            };
          }
        }

        if (inactiveMatch) {
          return { status: 'INACTIVE', user: inactiveMatch };
        }
        return { status: 'NOT_FOUND' };
      } catch (error) {
        wrapDbError('authenticateByPin', error);
      }
    },

    async isPinInUse(pin: string, excludeUserId?: number): Promise<boolean> {
      try {
        const rows = await db.select().from(opsUsers);
        for (const row of rows) {
          if (excludeUserId !== undefined && row.id === excludeUserId) continue;
          if (verifyPinHash(pin, row.pinSalt, row.pinHash)) {
            return true;
          }
        }
        return false;
      } catch (error) {
        wrapDbError('isPinInUse', error);
      }
    },

    async createUser(input, actor): Promise<OpsUserAccount> {
      try {
        const cleanKey = input.userKey.trim().toLowerCase();
        const cleanName = input.displayName.trim();
        const isActive = input.isActive !== false;
        const { salt, hashHex } = hashPin(input.pin);
        const now = new Date();

        return await db.transaction(async (tx) => {
          const allExisting = await tx.select().from(opsUsers);
          for (const row of allExisting) {
            if (row.userKey.toLowerCase() === cleanKey) {
              throw new UserStoreError(`User identity "${cleanKey}" already exists.`, 409);
            }
            if (verifyPinHash(input.pin, row.pinSalt, row.pinHash)) {
              throw new UserStoreError(
                'That PIN is already assigned to another account. Choose a unique individual PIN.',
                409
              );
            }
          }

          const [created] = await tx
            .insert(opsUsers)
            .values({
              userKey: cleanKey,
              displayName: cleanName,
              role: input.role,
              pinSalt: salt,
              pinHash: hashHex,
              isActive,
              createdBy: actor.username,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          await tx.insert(broadcastAuditLogs).values({
            broadcastId: null,
            action: 'USER_CREATED',
            actorUsername: actor.username,
            actorRole: actor.role,
            details: `Created user ${cleanKey} (${cleanName}) with role ${input.role} [active=${isActive}]`,
            createdAt: now,
          });

          return mapUserRow(created);
        });
      } catch (error) {
        wrapDbError('createUser', error);
      }
    },

    async updateUser(id, input, actor, options): Promise<{ user: OpsUserAccount; previousUserKey: string }> {
      try {
        return await db.transaction(async (tx) => {
          const rows = await tx.select().from(opsUsers).where(eq(opsUsers.id, id));
          if (rows.length === 0) {
            throw new UserStoreError('User account not found.', 404);
          }
          const existing = rows[0];
          const nextName = input.displayName !== undefined ? input.displayName.trim() : existing.displayName;
          const nextRole = input.role !== undefined ? input.role : (existing.role as UserRole);
          const nextActive = input.isActive !== undefined ? input.isActive : existing.isActive;

          const removingAdminPrivilege =
            existing.role === 'ADMIN' &&
            existing.isActive &&
            (!nextActive || nextRole !== 'ADMIN');

          if (removingAdminPrivilege && !options?.hasEnvAdminFallback) {
            const activeAdmins = await tx
              .select()
              .from(opsUsers)
              .where(eq(opsUsers.isActive, true));
            const remainingAdmins = activeAdmins.filter((u) => u.id !== id && u.role === 'ADMIN');
            if (remainingAdmins.length === 0) {
              throw new UserStoreError(
                'Cannot deactivate or demote the last active administrator account.',
                409
              );
            }
          }

          const now = new Date();
          const [updated] = await tx
            .update(opsUsers)
            .set({
              displayName: nextName,
              role: nextRole,
              isActive: nextActive,
              updatedAt: now,
            })
            .where(eq(opsUsers.id, id))
            .returning();

          await tx.insert(broadcastAuditLogs).values({
            broadcastId: null,
            action: nextActive === false && existing.isActive ? 'USER_DEACTIVATED' : 'USER_UPDATED',
            actorUsername: actor.username,
            actorRole: actor.role,
            details: `Updated user ${updated.userKey} (${updated.displayName}): role=${updated.role}, active=${updated.isActive}`,
            createdAt: now,
          });

          return {
            user: mapUserRow(updated),
            previousUserKey: existing.userKey,
          };
        });
      } catch (error) {
        wrapDbError('updateUser', error);
      }
    },

    async resetUserPin(id, newPin, actor): Promise<OpsUserAccount> {
      try {
        const { salt, hashHex } = hashPin(newPin);
        const now = new Date();

        return await db.transaction(async (tx) => {
          const allUsers = await tx.select().from(opsUsers);
          const target = allUsers.find((u) => u.id === id);
          if (!target) {
            throw new UserStoreError('User account not found.', 404);
          }

          for (const row of allUsers) {
            if (row.id !== id && verifyPinHash(newPin, row.pinSalt, row.pinHash)) {
              throw new UserStoreError(
                'That PIN is already assigned to another account. Choose a unique individual PIN.',
                409
              );
            }
          }

          const [updated] = await tx
            .update(opsUsers)
            .set({
              pinSalt: salt,
              pinHash: hashHex,
              updatedAt: now,
            })
            .where(eq(opsUsers.id, id))
            .returning();

          await tx.insert(broadcastAuditLogs).values({
            broadcastId: null,
            action: 'USER_PIN_RESET',
            actorUsername: actor.username,
            actorRole: actor.role,
            details: `Reset PIN for user ${updated.userKey} (${updated.displayName})`,
            createdAt: now,
          });

          return mapUserRow(updated);
        });
      } catch (error) {
        wrapDbError('resetUserPin', error);
      }
    },
  };
}

interface MemoryUserRecord {
  id: number;
  userKey: string;
  displayName: string;
  role: UserRole;
  pinSalt: string;
  pinHash: string;
  isActive: boolean;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  lastLoginAt: Date | null;
}

export function createInMemoryUserStore(): UserStore {
  const users: MemoryUserRecord[] = [];
  let seq = 1;

  const toPublic = (r: MemoryUserRecord): OpsUserAccount => ({
    id: r.id,
    userKey: r.userKey,
    displayName: r.displayName,
    role: r.role,
    isActive: r.isActive,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    lastLoginAt: r.lastLoginAt ? r.lastLoginAt.toISOString() : null,
  });

  return {
    async listUsers() {
      return users.map(toPublic);
    },
    async hasAnyActiveUser() {
      return users.some((u) => u.isActive);
    },
    async hasActiveAdmin() {
      return users.some((u) => u.isActive && u.role === 'ADMIN');
    },
    async authenticateByPin(pin, username) {
      const cleanUser = username?.trim().toLowerCase();
      const candidates = cleanUser ? users.filter((u) => u.userKey === cleanUser) : users;
      let inactiveMatch: OpsUserAccount | null = null;
      for (const u of candidates) {
        if (verifyPinHash(pin, u.pinSalt, u.pinHash)) {
          if (!u.isActive) {
            inactiveMatch = toPublic(u);
            continue;
          }
          u.lastLoginAt = new Date();
          return { status: 'ACTIVE', user: toPublic(u) };
        }
      }
      if (inactiveMatch) return { status: 'INACTIVE', user: inactiveMatch };
      return { status: 'NOT_FOUND' };
    },
    async isPinInUse(pin, excludeUserId) {
      return users.some(
        (u) => u.id !== excludeUserId && verifyPinHash(pin, u.pinSalt, u.pinHash)
      );
    },
    async createUser(input) {
      const cleanKey = input.userKey.trim().toLowerCase();
      if (users.some((u) => u.userKey === cleanKey)) {
        throw new UserStoreError(`User identity "${cleanKey}" already exists.`, 409);
      }
      if (users.some((u) => verifyPinHash(input.pin, u.pinSalt, u.pinHash))) {
        throw new UserStoreError(
          'That PIN is already assigned to another account. Choose a unique individual PIN.',
          409
        );
      }
      const { salt, hashHex } = hashPin(input.pin);
      const now = new Date();
      const rec: MemoryUserRecord = {
        id: seq++,
        userKey: cleanKey,
        displayName: input.displayName.trim(),
        role: input.role,
        pinSalt: salt,
        pinHash: hashHex,
        isActive: input.isActive !== false,
        createdBy: 'system',
        createdAt: now,
        updatedAt: now,
        lastLoginAt: null,
      };
      users.push(rec);
      return toPublic(rec);
    },
    async updateUser(id, input, _actor, options) {
      const rec = users.find((u) => u.id === id);
      if (!rec) throw new UserStoreError('User account not found.', 404);
      const nextRole = input.role ?? rec.role;
      const nextActive = input.isActive ?? rec.isActive;
      const removingAdmin =
        rec.role === 'ADMIN' && rec.isActive && (!nextActive || nextRole !== 'ADMIN');
      if (removingAdmin && !options?.hasEnvAdminFallback) {
        const remaining = users.filter((u) => u.id !== id && u.isActive && u.role === 'ADMIN');
        if (remaining.length === 0) {
          throw new UserStoreError(
            'Cannot deactivate or demote the last active administrator account.',
            409
          );
        }
      }
      const prevKey = rec.userKey;
      if (input.displayName !== undefined) rec.displayName = input.displayName.trim();
      rec.role = nextRole;
      rec.isActive = nextActive;
      rec.updatedAt = new Date();
      return { user: toPublic(rec), previousUserKey: prevKey };
    },
    async resetUserPin(id, newPin) {
      const rec = users.find((u) => u.id === id);
      if (!rec) throw new UserStoreError('User account not found.', 404);
      if (users.some((u) => u.id !== id && verifyPinHash(newPin, u.pinSalt, u.pinHash))) {
        throw new UserStoreError(
          'That PIN is already assigned to another account. Choose a unique individual PIN.',
          409
        );
      }
      const { salt, hashHex } = hashPin(newPin);
      rec.pinSalt = salt;
      rec.pinHash = hashHex;
      rec.updatedAt = new Date();
      return toPublic(rec);
    },
  };
}
