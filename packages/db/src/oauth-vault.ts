import type { Pool } from 'pg';
import { withOrgRead, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';

export interface OAuthStateRow {
  id: string;
  org_id: string;
  owner_id: string;
  state_sha256: string;
  provider: 'google' | 'microsoft';
  scope_preset: 'mail_and_calendar' | 'mail_only' | 'calendar_only';
  return_to: string;
  key_version: string;
  pkce_iv: string;
  pkce_tag: string;
  pkce_ciphertext: string;
  expires_at: string;
  consumed_at: string | null;
}

export interface SealedOAuthBindingRow {
  id: string;
  org_id: string;
  owner_id: string;
  binding_ref: string;
  provider: 'google' | 'microsoft' | 'imap_smtp';
  account_email: string;
  scopes_json: string[];
  key_version: string;
  sealed_iv: string;
  sealed_tag: string;
  sealed_ciphertext: string;
  token_expires_at: string | null;
  status: 'active' | 'revoked' | 'error';
  last_refreshed_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface OAuthBindingMetadata {
  id: string;
  owner_id: string;
  binding_ref: string;
  provider: 'google' | 'microsoft' | 'imap_smtp';
  account_email: string;
  scopes_json: string[];
  token_expires_at: string | null;
  status: 'active' | 'revoked' | 'error';
  last_refreshed_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export class CrmOAuthVaultRepository {
  constructor(private readonly pool: Pool) {}

  async saveOAuthState(
    ctx: ActorContext,
    input: {
      stateSha256: string;
      provider: 'google' | 'microsoft';
      scopePreset: 'mail_and_calendar' | 'mail_only' | 'calendar_only';
      returnTo: string;
      keyVersion: string;
      pkceIv: string;
      pkceTag: string;
      pkceCiphertext: string;
      expiresAt: string;
    },
  ): Promise<{ id: string; expires_at: string }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<{ id: string; expires_at: string }>(
        `INSERT INTO public.crm_oauth_states
          (org_id, owner_id, state_sha256, provider, scope_preset, return_to,
           key_version, pkce_iv, pkce_tag, pkce_ciphertext, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::timestamptz)
         RETURNING id, expires_at::text`,
        [
          ctx.orgId,
          ctx.actorId,
          input.stateSha256,
          input.provider,
          input.scopePreset,
          input.returnTo,
          input.keyVersion,
          input.pkceIv,
          input.pkceTag,
          input.pkceCiphertext,
          input.expiresAt,
        ],
      );
      return res.rows[0]!;
    });
  }

  async consumeOAuthState(orgId: string, stateSha256: string): Promise<OAuthStateRow | null> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const res = await client.query<OAuthStateRow>(
        `UPDATE public.crm_oauth_states
         SET consumed_at = now()
         WHERE state_sha256 = $1
           AND consumed_at IS NULL
           AND expires_at > now()
         RETURNING id, org_id, owner_id, state_sha256, provider, scope_preset, return_to,
                   key_version, pkce_iv, pkce_tag, pkce_ciphertext,
                   expires_at::text, consumed_at::text`,
        [stateSha256],
      );
      return res.rows[0] ?? null;
    });
  }

  async upsertSealedBinding(
    ctx: ActorContext,
    input: {
      bindingRef: string;
      provider: 'google' | 'microsoft' | 'imap_smtp';
      accountEmail: string;
      scopes: string[];
      keyVersion: string;
      sealedIv: string;
      sealedTag: string;
      sealedCiphertext: string;
      tokenExpiresAt: string;
    },
  ): Promise<OAuthBindingMetadata> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<OAuthBindingMetadata>(
        `INSERT INTO public.crm_oauth_sealed_bindings
          (org_id, owner_id, binding_ref, provider, account_email, scopes_json,
           key_version, sealed_iv, sealed_tag, sealed_ciphertext, token_expires_at,
           status, last_refreshed_at, last_error)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11::timestamptz, 'active', now(), NULL)
         ON CONFLICT (org_id, binding_ref) DO UPDATE SET
           owner_id = EXCLUDED.owner_id,
           scopes_json = EXCLUDED.scopes_json,
           key_version = EXCLUDED.key_version,
           sealed_iv = EXCLUDED.sealed_iv,
           sealed_tag = EXCLUDED.sealed_tag,
           sealed_ciphertext = EXCLUDED.sealed_ciphertext,
           token_expires_at = EXCLUDED.token_expires_at,
           status = 'active',
           last_refreshed_at = now(),
           last_error = NULL,
           updated_at = now()
         RETURNING id, owner_id, binding_ref, provider, account_email, scopes_json,
                   token_expires_at::text, status, last_refreshed_at::text, last_error,
                   created_at::text, updated_at::text`,
        [
          ctx.orgId,
          ctx.actorId,
          input.bindingRef,
          input.provider,
          input.accountEmail.toLowerCase(),
          JSON.stringify(input.scopes),
          input.keyVersion,
          input.sealedIv,
          input.sealedTag,
          input.sealedCiphertext,
          input.tokenExpiresAt,
        ],
      );
      return res.rows[0]!;
    });
  }

  async getSealedBindingByRef(orgId: string, bindingRef: string): Promise<SealedOAuthBindingRow | null> {
    return withOrgRead(this.pool, orgId, async (client) => {
      const res = await client.query<SealedOAuthBindingRow>(
        `SELECT id, org_id, owner_id, binding_ref, provider, account_email, scopes_json,
                key_version, sealed_iv, sealed_tag, sealed_ciphertext,
                token_expires_at::text, status, last_refreshed_at::text, last_error,
                created_at::text, updated_at::text
         FROM public.crm_oauth_sealed_bindings
         WHERE binding_ref = $1`,
        [bindingRef],
      );
      return res.rows[0] ?? null;
    });
  }

  async listSealedBindings(ctx: ActorContext): Promise<OAuthBindingMetadata[]> {
    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<OAuthBindingMetadata>(
        `SELECT id, owner_id, binding_ref, provider, account_email, scopes_json,
                token_expires_at::text, status, last_refreshed_at::text, last_error,
                created_at::text, updated_at::text
         FROM public.crm_oauth_sealed_bindings
         ORDER BY updated_at DESC`,
      );
      return res.rows;
    });
  }

  async updateSealedCiphertext(
    orgId: string,
    bindingRef: string,
    input: {
      keyVersion: string;
      sealedIv: string;
      sealedTag: string;
      sealedCiphertext: string;
      tokenExpiresAt: string;
    },
  ): Promise<void> {
    await withOrgTx(this.pool, orgId, async (client) => {
      await client.query(
        `UPDATE public.crm_oauth_sealed_bindings
         SET key_version = $2,
             sealed_iv = $3,
             sealed_tag = $4,
             sealed_ciphertext = $5,
             token_expires_at = $6::timestamptz,
             status = 'active',
             last_refreshed_at = now(),
             last_error = NULL,
             updated_at = now()
         WHERE binding_ref = $1`,
        [
          bindingRef,
          input.keyVersion,
          input.sealedIv,
          input.sealedTag,
          input.sealedCiphertext,
          input.tokenExpiresAt,
        ],
      );
    });
  }

  async markBindingError(orgId: string, bindingRef: string, message: string): Promise<void> {
    await withOrgTx(this.pool, orgId, async (client) => {
      await client.query(
        `UPDATE public.crm_oauth_sealed_bindings
         SET status = 'error', last_error = $2, updated_at = now()
         WHERE binding_ref = $1`,
        [bindingRef, message.slice(0, 500)],
      );
    });
  }

  async revokeSealedBinding(
    ctx: ActorContext,
    bindingRef: string,
  ): Promise<{ binding_ref: string; revoked: boolean; pausedMailboxes: number; pausedCalendars: number }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const existing = await client.query<{ id: string; owner_id: string }>(
        `SELECT id, owner_id FROM public.crm_oauth_sealed_bindings WHERE binding_ref = $1`,
        [bindingRef],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new CrmDomainError(404, 'OAUTH_BINDING_NOT_FOUND', `OAuth binding '${bindingRef}' not found`);
      }
      if (ctx.role !== 'admin' && row.owner_id !== ctx.actorId) {
        throw new CrmDomainError(403, 'FORBIDDEN', 'Only the binding owner or an org admin can revoke an OAuth binding');
      }
      await client.query(
        `UPDATE public.crm_oauth_sealed_bindings
         SET status = 'revoked',
             sealed_iv = '',
             sealed_tag = '',
             sealed_ciphertext = '',
             last_error = NULL,
             updated_at = now()
         WHERE binding_ref = $1`,
        [bindingRef],
      );
      const mbRes = await client.query(
        `UPDATE public.crm_mailboxes
         SET status = 'revoked', updated_at = now()
         WHERE connect_binding_ref = $1 AND status <> 'revoked'`,
        [bindingRef],
      );
      const calRes = await client.query(
        `UPDATE public.crm_calendar_connections
         SET status = 'revoked', updated_at = now()
         WHERE connect_binding_ref = $1 AND status <> 'revoked'`,
        [bindingRef],
      );
      return {
        binding_ref: bindingRef,
        revoked: true,
        pausedMailboxes: mbRes.rowCount ?? 0,
        pausedCalendars: calRes.rowCount ?? 0,
      };
    });
  }
}
