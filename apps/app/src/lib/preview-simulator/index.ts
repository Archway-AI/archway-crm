import { NextRequest, NextResponse } from 'next/server';
import { handleRecordsAndImportsPreview } from '@/lib/preview-simulator/records-and-imports';
import { handleListsAndMergesPreview } from '@/lib/preview-simulator/lists-and-merges';
import { handleQuotesAndCommercePreview } from '@/lib/preview-simulator/quotes-and-commerce';
import { handleMailboxesAndInboxPreview } from '@/lib/preview-simulator/mailboxes-and-inbox';
import { handleAgentsAndGovernancePreview } from '@/lib/preview-simulator/agents-and-governance';
import { handleAnalyticsAndSubscriptionsPreview } from '@/lib/preview-simulator/analytics-and-subscriptions';
import type { PreviewDomainHandler, PreviewRequestContext } from '@/lib/preview-simulator/types';

export type { PreviewDomainHandler, PreviewRequestContext } from '@/lib/preview-simulator/types';
export { evalPreviewFilter, previewError } from '@/lib/preview-simulator/types';

const PREVIEW_DOMAIN_HANDLERS: readonly PreviewDomainHandler[] = [
  handleRecordsAndImportsPreview,
  handleListsAndMergesPreview,
  handleQuotesAndCommercePreview,
  handleMailboxesAndInboxPreview,
  handleAgentsAndGovernancePreview,
  handleAnalyticsAndSubscriptionsPreview,
];

export function handlePreviewCrmRequest(input: {
  req: NextRequest;
  path: string[];
  joined: string;
  bodyText: string | undefined;
  orgId: string;
  actorId: string;
}): Response {
  const { req, path, joined, bodyText, orgId, actorId } = input;

  if (joined === 'events/stream' && req.method === 'GET') {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `event: ready\ndata: ${JSON.stringify({
              org_id: 'preview',
              mode: 'preview',
              connected_at: new Date().toISOString(),
            })}\n\n`,
          ),
        );
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
      },
    });
  }

  const parsedBody = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
  const ctx: PreviewRequestContext = { req, path, joined, parsedBody, orgId, actorId };

  for (const handler of PREVIEW_DOMAIN_HANDLERS) {
    const response = handler(ctx);
    if (response) return response;
  }

  return NextResponse.json({ ok: true, previewMode: true, echo: parsedBody });
}
