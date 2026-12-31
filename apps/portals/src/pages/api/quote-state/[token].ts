import type { APIRoute } from 'astro';
import { fetchPublicQuote } from '../../../lib/portal-client';

const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

/** Snapshot polled by /q/[token]. Lists only the fields that page shows, in the order it shows them. */
export const GET: APIRoute = async ({ params }) => {
  const result = await fetchPublicQuote(params.token ?? '');
  if (!result.ok) {
    return new Response(JSON.stringify({ ok: false, error: result.error }), { status: 404, headers });
  }

  const { quote, milestones = [], comments = [], signers = [] } = result.data;
  const completed = milestones.filter((m) => m.status === 'completed').length;
  const snapshot = {
    ok: true,
    status: quote.status,
    version: quote.version_num,
    payment: quote.payment_status ?? 'unpaid',
    milestones: milestones.map(({ id, title, owner_side, owner_name, due_date, status }) => ({
      id,
      title,
      owner_side,
      owner_name,
      due_date,
      status,
    })),
    comments: comments
      .map(({ id, author_side, author_name, body_text, created_at }) => ({
        id,
        author_side,
        author_name,
        body_text,
        created_at,
      }))
      .sort((a, b) => a.created_at.localeCompare(b.created_at)),
    signers: signers
      .map(({ id, signer_role, signer_name, signing_order, status, signed_at }) => ({
        id,
        signer_role,
        signer_name,
        signing_order,
        status,
        signed_at,
      }))
      .sort((a, b) => a.signing_order - b.signing_order),
    progress_pct: milestones.length > 0 ? Math.round((completed / milestones.length) * 100) : null,
  };
  return new Response(JSON.stringify(snapshot), { status: 200, headers });
};
