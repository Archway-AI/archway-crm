import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { normalizeEmail } from '@archwayai/crm-contracts';
import { withOrgReadQuery, withOrgTx, withOrgWriteQuery } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';

export type LocalUserRole = 'admin' | 'manager' | 'rep' | 'read_only';

export interface LocalUserRow {
  id: string;
  org_id: string;
  email: string;
  email_norm: string;
  display_name: string;
  role: LocalUserRole;
  password_scrypt_hash: string;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

export type PublicLocalUser = Omit<LocalUserRow, 'password_scrypt_hash'>;

export type LocalWarrantStatus = 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired';

export interface LocalWarrantRow {
  id: string;
  org_id: string;
  action_id: string;
  action: string;
  target: string;
  subject: string;
  input_digest_sha256: string;
  status: LocalWarrantStatus;
  warrant_sha256: string | null;
  requested_by: string;
  requested_actor_kind: string;
  approved_by: string | null;
  summary: string | null;
  reason: string | null;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
  updated_at: string;
}

export type PublicLocalWarrant = Omit<LocalWarrantRow, 'warrant_sha256'>;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SCRYPT_STORED_RE = /^scrypt\$N=(\d+),r=(\d+),p=(\d+)\$([0-9a-f]{32,128})\$([0-9a-f]{128})$/;

export function hashPasswordScrypt(password: string): string {
  const saltHex = randomBytes(16).toString('hex');
  const derived = scryptSync(password, saltHex, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  }).toString('hex');
  return `scrypt$N=${SCRYPT_N},r=${SCRYPT_R},p=${SCRYPT_P}$${saltHex}$${derived}`;
}

export function verifyPasswordScrypt(password: string, storedHash: string): boolean {
  const m = SCRYPT_STORED_RE.exec(storedHash);
  if (!m) return false;
  const N = Number(m[1]);
  const r = Number(m[2]);
  const p = Number(m[3]);
  const saltHex = m[4]!;
  const expectedHex = m[5]!;
  if (!Number.isInteger(N) || N < 1024 || N > 65536 || (N & (N - 1)) !== 0) return false;
  if (!Number.isInteger(r) || r < 1 || r > 16) return false;
  if (!Number.isInteger(p) || p < 1 || p > 4) return false;
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (expectedBuf.length !== SCRYPT_KEYLEN) return false;
  try {
    const actualBuf = scryptSync(password, saltHex, expectedBuf.length, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    });
    return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
  } catch {
    return false;
  }
}

export function mapLocalRoleToActorRole(role: LocalUserRole): ActorContext['role'] {
  if (role === 'admin') return 'admin';
  if (role === 'read_only') return 'read_only';
  return 'rep';
}

function toIso(val: unknown): string {
  return val instanceof Date ? val.toISOString() : new Date(String(val)).toISOString();
}

function toIsoOrNull(val: unknown): string | null {
  return val == null ? null : toIso(val);
}

function mapLocalUserRow(r: Record<string, unknown>): LocalUserRow {
  return {
    id: String(r.id),
    org_id: String(r.org_id),
    email: String(r.email),
    email_norm: String(r.email_norm),
    display_name: String(r.display_name),
    role: String(r.role) as LocalUserRole,
    password_scrypt_hash: String(r.password_scrypt_hash),
    is_active: Boolean(r.is_active),
    last_login_at: toIsoOrNull(r.last_login_at),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

export function toPublicLocalUser(row: LocalUserRow): PublicLocalUser {
  const { password_scrypt_hash: _omit, ...pub } = row;
  return pub;
}

function mapLocalWarrantRow(r: Record<string, unknown>): LocalWarrantRow {
  return {
    id: String(r.id),
    org_id: String(r.org_id),
    action_id: String(r.action_id),
    action: String(r.action),
    target: String(r.target),
    subject: String(r.subject),
    input_digest_sha256: String(r.input_digest_sha256),
    status: String(r.status) as LocalWarrantStatus,
    warrant_sha256: r.warrant_sha256 == null ? null : String(r.warrant_sha256),
    requested_by: String(r.requested_by),
    requested_actor_kind: String(r.requested_actor_kind ?? 'human'),
    approved_by: r.approved_by == null ? null : String(r.approved_by),
    summary: r.summary == null ? null : String(r.summary),
    reason: r.reason == null ? null : String(r.reason),
    expires_at: toIso(r.expires_at),
    consumed_at: toIsoOrNull(r.consumed_at),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

export function toPublicLocalWarrant(row: LocalWarrantRow): PublicLocalWarrant {
  const { warrant_sha256: _omit, ...pub } = row;
  return pub;
}

export class CrmStandaloneAuthRepository {
  constructor(readonly pool: Pool) {}

  async getSetupStatus(orgId: string): Promise<{ userCount: number; setupRequired: boolean }> {
    const res = await withOrgReadQuery<{ cnt: number }>(
      this.pool,
      orgId,
      `SELECT count(*)::int AS cnt FROM public.crm_local_users WHERE org_id = $1`,
      [orgId],
    );
    const userCount = Number(res.rows[0]?.cnt ?? 0);
    return { userCount, setupRequired: userCount === 0 };
  }

  async setupInitialAdmin(
    orgId: string,
    input: { email: string; displayName: string; passwordHash: string },
  ): Promise<PublicLocalUser> {
    const emailNorm = normalizeEmail(input.email);
    return withOrgTx(this.pool, orgId, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('crm_local_setup'), hashtext($1))`, [orgId]);
      const existing = await client.query<{ one: number }>(
        `SELECT 1 AS one FROM public.crm_local_users WHERE org_id = $1 LIMIT 1`,
        [orgId],
      );
      if (existing.rows.length > 0) {
        throw new CrmDomainError(
          409,
          'ALREADY_INITIALIZED',
          'Workspace already has an initial administrator; sign in instead.',
        );
      }
      const inserted = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_local_users (
           org_id, email, email_norm, display_name, role, password_scrypt_hash, is_active, last_login_at
         ) VALUES ($1, $2, $3, $4, 'admin', $5, true, now())
         RETURNING *`,
        [orgId, input.email.trim(), emailNorm, input.displayName.trim(), input.passwordHash],
      );
      return toPublicLocalUser(mapLocalUserRow(inserted.rows[0]!));
    });
  }

  async createLocalUser(
    orgId: string,
    input: { email: string; displayName: string; role: LocalUserRole; passwordHash: string },
  ): Promise<PublicLocalUser> {
    const emailNorm = normalizeEmail(input.email);
    try {
      const res = await withOrgWriteQuery<Record<string, unknown>>(
        this.pool,
        orgId,
        `INSERT INTO public.crm_local_users (
           org_id, email, email_norm, display_name, role, password_scrypt_hash, is_active
         ) VALUES ($1, $2, $3, $4, $5, $6, true)
         RETURNING *`,
        [orgId, input.email.trim(), emailNorm, input.displayName.trim(), input.role, input.passwordHash],
      );
      return toPublicLocalUser(mapLocalUserRow(res.rows[0]!));
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        throw new CrmDomainError(409, 'USER_EXISTS', 'A user with that email already exists in this workspace.');
      }
      throw err;
    }
  }

  async findUserByEmailForAuth(
    orgId: string,
    email: string,
  ): Promise<{ user: LocalUserRow; scimDeactivated: boolean } | null> {
    const emailNorm = normalizeEmail(email);
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `SELECT
         u.*,
         EXISTS (
           SELECT 1 FROM public.crm_scim_users s
           WHERE s.org_id = u.org_id
             AND lower(trim(s.email)) = u.email_norm
             AND s.active = false
         ) AS scim_deactivated
       FROM public.crm_local_users u
       WHERE u.org_id = $1 AND u.email_norm = $2
       LIMIT 1`,
      [orgId, emailNorm],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      user: mapLocalUserRow(row),
      scimDeactivated: Boolean(row.scim_deactivated),
    };
  }

  async findUserByIdForAuth(
    orgId: string,
    userId: string,
  ): Promise<{ user: PublicLocalUser; scimDeactivated: boolean } | null> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `SELECT
         u.*,
         EXISTS (
           SELECT 1 FROM public.crm_scim_users s
           WHERE s.org_id = u.org_id
             AND lower(trim(s.email)) = u.email_norm
             AND s.active = false
         ) AS scim_deactivated
       FROM public.crm_local_users u
       WHERE u.org_id = $1 AND u.id = $2::uuid
       LIMIT 1`,
      [orgId, userId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      user: toPublicLocalUser(mapLocalUserRow(row)),
      scimDeactivated: Boolean(row.scim_deactivated),
    };
  }

  async touchLastLogin(orgId: string, userId: string): Promise<void> {
    await withOrgWriteQuery(
      this.pool,
      orgId,
      `UPDATE public.crm_local_users
       SET last_login_at = now(), updated_at = now()
       WHERE org_id = $1 AND id = $2::uuid`,
      [orgId, userId],
    );
  }

  async listLocalUsers(orgId: string): Promise<PublicLocalUser[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `SELECT * FROM public.crm_local_users WHERE org_id = $1 ORDER BY created_at ASC`,
      [orgId],
    );
    return res.rows.map((r) => toPublicLocalUser(mapLocalUserRow(r)));
  }

  async setLocalUserActive(orgId: string, userId: string, isActive: boolean): Promise<PublicLocalUser | null> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `UPDATE public.crm_local_users
       SET is_active = $3, updated_at = now()
       WHERE org_id = $1 AND id = $2::uuid
       RETURNING *`,
      [orgId, userId, isActive],
    );
    return res.rows[0] ? toPublicLocalUser(mapLocalUserRow(res.rows[0])) : null;
  }
}

export class CrmLocalWarrantRepository {
  constructor(readonly pool: Pool) {}

  async findByActionId(orgId: string, actionId: string): Promise<LocalWarrantRow | null> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `SELECT * FROM public.crm_local_warrants WHERE org_id = $1 AND action_id = $2 LIMIT 1`,
      [orgId, actionId],
    );
    return res.rows[0] ? mapLocalWarrantRow(res.rows[0]) : null;
  }

  async insertWarrant(
    orgId: string,
    input: {
      actionId: string;
      action: string;
      target: string;
      subject: string;
      inputDigestSha256: string;
      status: LocalWarrantStatus;
      warrantSha256?: string | null;
      requestedBy: string;
      requestedActorKind: string;
      approvedBy?: string | null;
      summary?: string | null;
      reason?: string | null;
      expiresAt: Date;
    },
  ): Promise<LocalWarrantRow> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `INSERT INTO public.crm_local_warrants (
         org_id, action_id, action, target, subject, input_digest_sha256, status,
         warrant_sha256, requested_by, requested_actor_kind, approved_by, summary, reason, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING *`,
      [
        orgId,
        input.actionId,
        input.action,
        input.target,
        input.subject,
        input.inputDigestSha256,
        input.status,
        input.warrantSha256 ?? null,
        input.requestedBy,
        input.requestedActorKind,
        input.approvedBy ?? null,
        input.summary ?? null,
        input.reason ?? null,
        input.expiresAt.toISOString(),
      ],
    );
    return mapLocalWarrantRow(res.rows[0]!);
  }

  async approvePendingWarrant(
    orgId: string,
    actionId: string,
    input: { approvedBy: string; warrantSha256: string; expiresAt?: Date },
  ): Promise<LocalWarrantRow> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const foundRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_local_warrants WHERE org_id = $1 AND action_id = $2 FOR UPDATE`,
        [orgId, actionId],
      );
      const existing = foundRes.rows[0] ? mapLocalWarrantRow(foundRes.rows[0]) : null;
      if (!existing) {
        throw new CrmDomainError(404, 'WARRANT_NOT_FOUND', `Local warrant '${actionId}' not found`);
      }
      if (existing.status !== 'pending') {
        throw new CrmDomainError(
          409,
          'WARRANT_NOT_PENDING',
          `Local warrant '${actionId}' cannot be approved from status '${existing.status}'`,
        );
      }
      if (Date.parse(existing.expires_at) <= Date.now()) {
        await client.query(
          `UPDATE public.crm_local_warrants SET status = 'expired', updated_at = now()
           WHERE id = $1 AND org_id = $2`,
          [existing.id, orgId],
        );
        throw new CrmDomainError(409, 'WARRANT_EXPIRED', `Local warrant '${actionId}' has expired`);
      }
      const nextExpiresAt = input.expiresAt ? input.expiresAt.toISOString() : existing.expires_at;
      const updatedRes = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_local_warrants
         SET status = 'approved',
             approved_by = $3,
             warrant_sha256 = $4,
             expires_at = $5,
             updated_at = now()
         WHERE id = $1 AND org_id = $2 AND status = 'pending'
         RETURNING *`,
        [existing.id, orgId, input.approvedBy, input.warrantSha256, nextExpiresAt],
      );
      return mapLocalWarrantRow(updatedRes.rows[0]!);
    });
  }

  async rejectPendingWarrant(
    orgId: string,
    actionId: string,
    input: { rejectedBy: string; reason?: string },
  ): Promise<LocalWarrantRow> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const foundRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_local_warrants WHERE org_id = $1 AND action_id = $2 FOR UPDATE`,
        [orgId, actionId],
      );
      const existing = foundRes.rows[0] ? mapLocalWarrantRow(foundRes.rows[0]) : null;
      if (!existing) {
        throw new CrmDomainError(404, 'WARRANT_NOT_FOUND', `Local warrant '${actionId}' not found`);
      }
      if (existing.status !== 'pending') {
        throw new CrmDomainError(
          409,
          'WARRANT_NOT_PENDING',
          `Local warrant '${actionId}' cannot be rejected from status '${existing.status}'`,
        );
      }
      const updatedRes = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_local_warrants
         SET status = 'rejected',
             approved_by = $3,
             reason = $4,
             updated_at = now()
         WHERE id = $1 AND org_id = $2 AND status = 'pending'
         RETURNING *`,
        [existing.id, orgId, input.rejectedBy, input.reason?.trim() || 'Rejected by administrator'],
      );
      return mapLocalWarrantRow(updatedRes.rows[0]!);
    });
  }

  async verifyAndConsumeWarrant(
    orgId: string,
    input: {
      actionId: string;
      warrantSha256: string;
      expectedAction: string;
      target?: string;
      subject?: string;
      inputDigest?: string;
    },
  ): Promise<{ valid: true; row: LocalWarrantRow } | { valid: false; reason: string; actionId: string }> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const foundRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_local_warrants
         WHERE org_id = $1 AND action_id = $2
         FOR UPDATE`,
        [orgId, input.actionId],
      );
      const row = foundRes.rows[0] ? mapLocalWarrantRow(foundRes.rows[0]) : null;
      if (!row) {
        return { valid: false, actionId: input.actionId, reason: 'Warrant not found' };
      }
      if (!row.warrant_sha256) {
        return { valid: false, actionId: row.action_id, reason: `Warrant is ${row.status}` };
      }
      const expectedBuf = Buffer.from(row.warrant_sha256, 'utf8');
      const actualBuf = Buffer.from(input.warrantSha256, 'utf8');
      if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
        return { valid: false, actionId: row.action_id, reason: 'Warrant digest mismatch' };
      }
      if (row.status === 'consumed') {
        return { valid: false, actionId: row.action_id, reason: 'Warrant already consumed' };
      }
      if (row.status !== 'approved') {
        return { valid: false, actionId: row.action_id, reason: `Warrant status is '${row.status}'` };
      }
      if (Date.parse(row.expires_at) <= Date.now()) {
        await client.query(
          `UPDATE public.crm_local_warrants SET status = 'expired', updated_at = now()
           WHERE id = $1 AND org_id = $2 AND status = 'approved'`,
          [row.id, orgId],
        );
        return { valid: false, actionId: row.action_id, reason: 'Warrant expired' };
      }
      if (row.action !== input.expectedAction) {
        return {
          valid: false,
          actionId: row.action_id,
          reason: `Warrant action mismatch: expected ${input.expectedAction}, got ${row.action}`,
        };
      }
      if (input.target && row.target !== input.target) {
        return {
          valid: false,
          actionId: row.action_id,
          reason: `Warrant target mismatch: expected ${input.target}, got ${row.target}`,
        };
      }
      if (input.subject && row.subject !== input.subject) {
        return {
          valid: false,
          actionId: row.action_id,
          reason: `Warrant subject mismatch: expected ${input.subject}, got ${row.subject}`,
        };
      }
      if (input.inputDigest && row.input_digest_sha256 !== input.inputDigest) {
        return {
          valid: false,
          actionId: row.action_id,
          reason: 'Warrant input digest mismatch',
        };
      }

      const consumedRes = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_local_warrants
         SET status = 'consumed', consumed_at = now(), updated_at = now()
         WHERE id = $1 AND org_id = $2 AND status = 'approved' AND expires_at > now()
         RETURNING *`,
        [row.id, orgId],
      );
      if (consumedRes.rows.length === 0) {
        return { valid: false, actionId: row.action_id, reason: 'Warrant already consumed or expired' };
      }
      return { valid: true, row: mapLocalWarrantRow(consumedRes.rows[0]!) };
    });
  }

  async recordReceipt(
    orgId: string,
    actionId: string,
    input: { outcome: 'succeeded' | 'failed' | 'unknown'; providerRef?: string },
  ): Promise<LocalWarrantRow | null> {
    const receiptNote = input.providerRef
      ? `receipt:${input.outcome}:${input.providerRef}`
      : `receipt:${input.outcome}`;
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `UPDATE public.crm_local_warrants
       SET status = CASE WHEN status = 'approved' THEN 'consumed' ELSE status END,
           consumed_at = COALESCE(consumed_at, now()),
           reason = $3,
           updated_at = now()
       WHERE org_id = $1 AND action_id = $2
       RETURNING *`,
      [orgId, actionId, receiptNote],
    );
    return res.rows[0] ? mapLocalWarrantRow(res.rows[0]) : null;
  }

  async listWarrants(
    orgId: string,
    opts: { status?: LocalWarrantStatus | 'all'; limit?: number } = {},
  ): Promise<PublicLocalWarrant[]> {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    if (!opts.status || opts.status === 'all') {
      const res = await withOrgReadQuery<Record<string, unknown>>(
        this.pool,
        orgId,
        `SELECT * FROM public.crm_local_warrants
         WHERE org_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [orgId, limit],
      );
      return res.rows.map((r) => toPublicLocalWarrant(mapLocalWarrantRow(r)));
    }
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `SELECT * FROM public.crm_local_warrants
       WHERE org_id = $1 AND status = $2
       ORDER BY created_at DESC
       LIMIT $3`,
      [orgId, opts.status, limit],
    );
    return res.rows.map((r) => toPublicLocalWarrant(mapLocalWarrantRow(r)));
  }
}
