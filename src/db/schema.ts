import type { IssuedEventDesign } from '../lib/event-design';
import type { EmailSettings, MailBatchItemStatus, MailBatchStatus, PersistedMailStatus } from '../types';
import { sql } from 'drizzle-orm';
import { DEFAULT_MAILS_PER_MINUTE, DEFAULT_MAILS_PER_SECOND, MAX_MAILS_PER_MINUTE, MAX_MAILS_PER_SECOND } from '../lib/mail-limits';
import {
  pgTable,
  uuid,
  text,
  integer,
  bigint,
  check,
  boolean,
  jsonb,
  timestamp,
  uniqueIndex,
  index,
} from 'drizzle-orm/pg-core';

/**
 * One account per person. Google sign-in creates the row; the address in
 * ADMIN_EMAIL is the admin and may also sign in with AUTH_PASSWORD.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: text('email').notNull(),
    name: text('name').notNull(),
    issuedByName: text('issued_by_name'),
    picture: text('picture'),
    googleSubject: text('google_subject').unique(),
    role: text('role').notNull().default('user'), // 'user' | 'admin'
    emailVerified: boolean('email_verified').notNull().default(false),
    // Sessions created before this instant are rejected (logout-everywhere).
    sessionsValidAfter: timestamp('sessions_valid_after', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('users_email_idx').on(table.email)]
);

/** Better Auth browser sessions. The cookie holds a signed copy of `token`. */
export const sessions = pgTable(
  'session',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    token: text('token').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
  },
  (table) => [
    uniqueIndex('session_token_idx').on(table.token),
    index('session_user_id_idx').on(table.userId),
  ]
);

/** Better Auth linked sign-in methods. Login still uses the existing Google and admin password routes. */
export const accounts = pgTable(
  'account',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at', { withTimezone: true }),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at', { withTimezone: true }),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('account_user_id_idx').on(table.userId)]
);

/** Better Auth short-lived verification records. */
export const verifications = pgTable(
  'verification',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)]
);

/**
 * One row per issued certificate. The public UUID embedded in the QR code is
 * the primary key; public verification looks rows up by its SHA-256 hash.
 * `userId` is the issuing account. Every private query must filter on it.
 */
export const certificates = pgTable(
  'certificates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id').references(() => events.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    eventName: text('event_name'),
    recordFingerprint: text('record_fingerprint'),
    recipientName: text('recipient_name').notNull(),
    publicNameHidden: boolean('public_name_hidden').notNull().default(false),
    recipientEmail: text('recipient_email'),
    templateName: text('template_name'),
    status: text('status').notNull().default('issued'), // 'issued' | 'revoked' | 'static'
    rowData: jsonb('row_data'),
    renderFields: jsonb('render_fields').$type<Record<string, string>>(),
    mailStatus: text('mail_status').$type<PersistedMailStatus>().notNull().default('unknown'),
    mailAttemptId: uuid('mail_attempt_id'),
    mailUpdatedAt: timestamp('mail_updated_at', { withTimezone: true }),
    mailGmailId: text('mail_gmail_id'),
    mailPriorAccepted: boolean('mail_prior_accepted').notNull().default(false),
    mailDetail: text('mail_detail'),
    // Aggregate verification counters (opt-in per event; see events.track_scans).
    scanCount: integer('scan_count').notNull().default(0),
    lastScannedAt: timestamp('last_scanned_at', { withTimezone: true }),
    issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('certificates_token_hash_idx').on(table.tokenHash),
    // The idempotency key for batch registration. Unique at the database level
    // so two overlapping batch requests can never insert duplicate rows for
    // the same (account, person) — the arbiter is the index, not request timing.
    uniqueIndex('certificates_user_fingerprint_idx').on(table.userId, table.recordFingerprint),
    index('certificates_user_id_idx').on(table.userId),
    index('certificates_event_id_idx').on(table.userId, table.eventId),
    index('certificates_event_name_idx').on(table.eventName),
    index('certificates_issued_at_idx').on(table.issuedAt),
    check('certificates_mail_status_check', sql`${table.mailStatus} in ('pending', 'sending', 'accepted', 'failed', 'unknown')`),
  ]
);

/**
 * Reusable certificate templates. Names are unique per account, so two
 * organizations can both keep a template called "Sample Data".
 */
export const templates = pgTable(
  'templates',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    imageData: text('image_data').notNull(),
    // SHA-256 of imageData; when a save arrives with a matching hash the image
    // column is left untouched, avoiding multi-MB row rewrites for layout-only edits.
    imageHash: text('image_hash'),
    width: integer('width'),
    height: integer('height'),
    layoutConfig: jsonb('layout_config').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('templates_user_name_idx').on(table.userId, table.name),
    index('templates_user_id_idx').on(table.userId),
  ]
);

/**
 * An event (a batch context like "Hackathon 2026") is a first-class anchor:
 * certificates reference it by id, so renaming, summarizing, and deleting an
 * event never depend on string-matching certificate rows.
 */
export const events = pgTable(
  'events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    label: text('label'),
    issuedDesign: jsonb('issued_design').$type<IssuedEventDesign>(),
    mailPreferences: jsonb('mail_preferences').$type<EmailSettings>(),
    // Opt-in verification counting: aggregate counters only, never scan logs.
    trackScans: boolean('track_scans').notNull().default(false),
    // Optional expiry for the whole event; public verify shows an expired
    // banner past this instant (details remain; revocation stays the hard kill).
    validThrough: timestamp('valid_through', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('events_user_display_name_idx').on(table.userId, table.name),
    index('events_user_id_idx').on(table.userId),
  ]
);

/** Audit trail: one row per executed registration batch. */
export const registrationBatches = pgTable(
  'registration_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    rowCount: integer('row_count').notNull(),
    insertedCount: integer('inserted_count').notNull().default(0),
    reusedCount: integer('reused_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('registration_batches_event_idx').on(table.eventId)]
);

/**
 * Layout snapshots written on every template save (kept to the last 10 per
 * template) so risky edits can be rolled back.
 */
export const templateVersions = pgTable(
  'template_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    templateId: uuid('template_id')
      .notNull()
      .references(() => templates.id, { onDelete: 'cascade' }),
    layoutConfig: jsonb('layout_config').notNull(),
    imageHash: text('image_hash'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('template_versions_template_idx').on(table.templateId, table.createdAt.desc().nullsFirst())]
);

/**
 * Per-account autosaved session (CSV roster, layout, email copy) so a closed
 * tab is recoverable. One row per user.
 */
export const workspaceDrafts = pgTable('workspace_drafts', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  state: jsonb('state').notNull(),
  revision: uuid('revision').notNull().defaultRandom(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Sign-in allowlist: only emails added by an admin can access the platform.
 * Roles: 'user' | 'admin' | 'super_admin' — the ADMIN_EMAIL account
 * bootstraps as super_admin at sign-in time.
 */
export const platformAccess = pgTable('platform_access', {
  email: text('email').primaryKey(),
  role: text('role').notNull().default('user'),
  canIssueCertificates: boolean('can_issue_certificates').notNull().default(false),
  mailsPerMinute: integer('mails_per_minute').notNull().default(DEFAULT_MAILS_PER_MINUTE),
  mailsPerSecond: integer('mails_per_second').notNull().default(DEFAULT_MAILS_PER_SECOND),
  mailAttempts: timestamp('mail_attempts', { withTimezone: true }).array().notNull().default(sql`'{}'`),
  addedBy: uuid('added_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  check('platform_access_mails_per_minute_check', sql`${table.mailsPerMinute} BETWEEN 1 AND ${sql.raw(String(MAX_MAILS_PER_MINUTE))}`),
  check('platform_access_mails_per_second_check', sql`${table.mailsPerSecond} BETWEEN 1 AND ${sql.raw(String(MAX_MAILS_PER_SECOND))}`),
]);

/**
 * Gmail OAuth credentials per account. Persisted in Postgres (not memory) so
 * they survive restarts and are shared across instances. The refresh token is
 * long-lived and sensitive; treat the table like a password store.
 */
export const googleCredentials = pgTable('google_credentials', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  expiryDate: bigint('expiry_date', { mode: 'number' }),
  scope: text('scope'),
  tokenType: text('token_type'),
  email: text('email'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Background certificate mailing batches executed by the worker process.
 * Access tokens NEVER live here (RAM-only in the claiming worker).
 */
export const mailBatches = pgTable(
  'mail_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    senderEmail: text('sender_email').notNull(),
    senderName: text('sender_name').notNull(),
    status: text('status').$type<MailBatchStatus>().notNull().default('awaiting_auth'),
    mailPreferences: jsonb('mail_preferences').$type<EmailSettings>().notNull(),
    totalItems: integer('total_items').notNull(),
    intentHash: text('intent_hash'),
    authorizationId: uuid('authorization_id'),
    noticeOrigin: text('notice_origin'),
    verificationOrigin: text('verification_origin'),
    leaseOwner: text('lease_owner'),
    leaseToken: uuid('lease_token'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    attemptCount: integer('attempt_count').notNull().default(0),
    authExpiresAt: timestamp('auth_expires_at', { withTimezone: true }),
    statusReason: text('status_reason'),
    peakMemoryMb: integer('peak_memory_mb'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'mail_batches_status_check',
      sql`${table.status} in ('awaiting_auth', 'queued', 'running', 'paused_auth', 'paused_rate_limit', 'cancelling', 'cancelled', 'completed', 'failed')`
    ),
    index('mail_batches_user_event_idx').on(table.userId, table.eventId, table.createdAt.desc().nullsFirst()),
    index('mail_batches_queue_idx').on(table.status, table.nextAttemptAt, table.leaseExpiresAt),
    uniqueIndex('mail_batches_active_event_idx')
      .on(table.eventId)
      .where(sql`${table.status} in ('awaiting_auth', 'queued', 'running', 'paused_auth', 'paused_rate_limit', 'cancelling')`),
  ]
);

/**
 * Per-recipient queue row inside a background mail batch.
 */
export const mailBatchItems = pgTable(
  'mail_batch_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id')
      .notNull()
      .references(() => mailBatches.id, { onDelete: 'cascade' }),
    certificateId: uuid('certificate_id')
      .notNull()
      .references(() => certificates.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    recipientOrder: integer('recipient_order').notNull(),
    status: text('status').$type<MailBatchItemStatus>().notNull().default('queued'),
    resendVersion: uuid('resend_version'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lockedBy: text('locked_by'),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    submittedToGmailAt: timestamp('submitted_to_gmail_at', { withTimezone: true }),
    dispatchAttemptId: uuid('dispatch_attempt_id'),
    errorCode: text('error_code'),
    errorDetail: text('error_detail'),
    gmailMessageId: text('gmail_message_id'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'mail_batch_items_status_check',
      sql`${table.status} in ('queued', 'rendering', 'sending', 'accepted', 'failed', 'unknown', 'skipped', 'cancelled')`
    ),
    uniqueIndex('mail_batch_items_batch_cert_idx').on(table.batchId, table.certificateId),
    index('mail_batch_items_claim_idx').on(table.batchId, table.status, table.nextAttemptAt, table.recipientOrder),
  ]
);

/**
 * OAuth handoff bound to one (user, batch) pair.
 * The authorization code is exchanged immediately and replaced with an encrypted refresh token.
 * That token stays until the batch finishes or the 7-day grant expires.
 */
export const mailBatchOauthHandoffs = pgTable(
  'mail_batch_oauth_handoffs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    batchId: uuid('batch_id')
      .notNull()
      .references(() => mailBatches.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    stateHash: text('state_hash').notNull(),
    encryptedVerifier: text('encrypted_verifier'),
    encryptedCode: text('encrypted_code'),
    encryptedRefreshToken: text('encrypted_refresh_token'),
    redirectUri: text('redirect_uri').notNull(),
    callbackReceivedAt: timestamp('callback_received_at', { withTimezone: true }),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('mail_batch_oauth_handoffs_state_idx').on(table.stateHash),
    index('mail_batch_oauth_handoffs_batch_idx').on(table.batchId, table.createdAt.desc().nullsFirst()),
    index('mail_batch_oauth_handoffs_expiring_idx').on(table.expiresAt).where(sql`${table.encryptedVerifier} is not null or ${table.encryptedCode} is not null or ${table.encryptedRefreshToken} is not null`),
    index('mail_handoff_retention_idx').on(table.expiresAt),
  ]
);

/**
 * Platform notices (access changes and batch status). Retried until Mailtrap accepts them.
 * Certificate mail stays on the issuer's Gmail and does not use this table.
 */
export const platformNotices = pgTable(
  'platform_notices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    toEmail: text('to_email').notNull(),
    subject: text('subject').notNull(),
    body: text('body').notNull(),
    status: text('status').notNull().default('queued'),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('platform_notices_status_check', sql`${table.status} in ('queued', 'sent', 'held')`),
    index('platform_notices_due_idx').on(table.status, table.nextAttemptAt),
    index('platform_notices_sent_idx').on(table.sentAt).where(sql`${table.status}='sent'`),
  ]
);

export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export const moderationAudit = pgTable('moderation_audit', {
  id: uuid('id').primaryKey().defaultRandom(),
  actorId: uuid('actor_id').notNull(),
  action: text('action').notNull(),
  subjectHash: text('subject_hash').notNull(),
  before: jsonb('before'),
  after: jsonb('after'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const requestWindows = pgTable('request_windows', {
  key: text('key').primaryKey(),
  used: integer('used').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, table => [index('request_windows_expiry_idx').on(table.expiresAt)]);
export type CertificateRow = typeof certificates.$inferSelect;
export type TemplateRow = typeof templates.$inferSelect;
export type EventRow = typeof events.$inferSelect;
export type GoogleCredentialRow = typeof googleCredentials.$inferSelect;
export type MailBatchRow = typeof mailBatches.$inferSelect;
export type MailBatchItemRow = typeof mailBatchItems.$inferSelect;
export type MailBatchOauthHandoffRow = typeof mailBatchOauthHandoffs.$inferSelect;
