import {
  boolean,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const departments = pgTable('departments', {
  id: serial('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  isActive: boolean('is_active').notNull().default(true),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const broadcasts = pgTable('broadcasts', {
  id: text('id').primaryKey(),
  linkedIncidentId: text('linked_incident_id').notNull(),
  linkedIncidentHeadline: text('linked_incident_headline').notNull(),
  linkedIncidentSeverity: text('linked_incident_severity').notNull(),
  linkedIncidentAirports: text('linked_incident_airports').notNull().default(''),
  title: text('title').notNull(),
  message: text('message').notNull(),
  priority: text('priority').notNull(),
  status: text('status').notNull().default('DRAFT'),
  createdBy: text('created_by').notNull(),
  createdByRole: text('created_by_role').notNull(),
  publishedBy: text('published_by'),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  cancelledBy: text('cancelled_by'),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  cancelReason: text('cancel_reason'),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const broadcastRecipients = pgTable(
  'broadcast_recipients',
  {
    id: serial('id').primaryKey(),
    broadcastId: text('broadcast_id')
      .notNull()
      .references(() => broadcasts.id, { onDelete: 'cascade' }),
    departmentId: integer('department_id')
      .notNull()
      .references(() => departments.id, { onDelete: 'restrict' }),
    departmentCode: text('department_code').notNull(),
    departmentName: text('department_name').notNull(),
    deliveryStatus: text('delivery_status').notNull().default('PENDING_PUBLICATION'),
    ackStatus: text('ack_status').notNull().default('PENDING'),
    viewedBy: text('viewed_by'),
    viewedAt: timestamp('viewed_at', { withTimezone: true }),
    acknowledgedBy: text('acknowledged_by'),
    acknowledgedByRole: text('acknowledged_by_role'),
    acknowledgedAt: timestamp('acknowledged_at', { withTimezone: true }),
    completedBy: text('completed_by'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    responseNote: text('response_note'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('broadcast_recipients_broadcast_dept_uniq').on(
      table.broadcastId,
      table.departmentId
    ),
  ]
);

export const broadcastAuditLogs = pgTable('broadcast_audit_logs', {
  id: serial('id').primaryKey(),
  broadcastId: text('broadcast_id').references(() => broadcasts.id, { onDelete: 'cascade' }),
  departmentId: integer('department_id'),
  action: text('action').notNull(),
  actorUsername: text('actor_username').notNull(),
  actorRole: text('actor_role').notNull(),
  details: text('details').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const opsUsers = pgTable('ops_users', {
  id: serial('id').primaryKey(),
  userKey: text('user_key').notNull().unique(),
  displayName: text('display_name').notNull(),
  role: text('role').notNull(),
  pinSalt: text('pin_salt').notNull(),
  pinHash: text('pin_hash').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
});
