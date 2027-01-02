import {publicGovernanceData} from '@/lib/governance-bootstrap';
import {redirect} from 'next/navigation';
import {ExecutiveAwarenessList} from '@archwayai/ui/decision';
import {formatHumanLabel, formatRelativeTime} from '@/lib/format';
import { GovernanceView } from '@/components/GovernanceView';
import { recordActivitySummary } from '@/components/RecordEvents';
import {
  fetchAgentProposals,
  fetchGovernanceBootstrap,
  fetchPendingWarrants,
  fetchTodayBriefing,
  fetchWarrantByActionId,
  type WarrantLedgerMode,
} from '@/lib/crm-api';

export const dynamic = 'force-dynamic';

export default async function GovernancePage({searchParams}:{searchParams:Promise<Record<string,string|undefined>>}) {
  const params=await searchParams;
  const focusedWarrantId = params.warrant?.trim() || undefined;
  const focusedProposalId = params.proposal?.trim() || undefined;
  const explicitSection = params.section ?? params.tab;
  const section =
    explicitSection ??
    (focusedWarrantId || focusedProposalId ? 'agents' : params.connected || params.oauth_error ? 'mailboxes' : 'agents');
  if(section==='policies')redirect('/catalog?tab=rbac&view=Who%20can%20change%20what');
  if(section==='enterprise')redirect('/catalog?tab=rbac&view=Teams%20and%20areas');
  const shouldLoadWarrants = section === 'agents' || Boolean(focusedWarrantId) || Boolean(focusedProposalId);
  const [initialData, activity, warrantsRes, focusedWarrantRes, initialProposals] = await Promise.all([
    fetchGovernanceBootstrap(),
    section === 'agents' ? fetchTodayBriefing().then(briefing => briefing.recentActivities).catch(() => null) : Promise.resolve(null),
    shouldLoadWarrants ? fetchPendingWarrants({ status: 'pending', limit: 50 }) : Promise.resolve(null),
    focusedWarrantId ? fetchWarrantByActionId(focusedWarrantId) : Promise.resolve(null),
    shouldLoadWarrants
      ? fetchAgentProposals({ status: focusedProposalId ? 'all' : 'pending', limit: 50 }).catch(() => [])
      : Promise.resolve(undefined),
  ]);
  // Stored signing material must never cross the server component boundary.
  const safeData=publicGovernanceData(initialData);
  const configuredPublic = process.env.CRM_PUBLIC_BASE_URL?.trim() || process.env.CRM_PUBLIC_API_URL?.trim();
  const configuredApi = process.env.CRM_API_URL?.trim();
  const apiBaseUrl =
    configuredPublic ||
    (configuredApi && !configuredApi.includes('://crm-api') ? configuredApi : 'http://127.0.0.1:4201');
  const warrantMode: WarrantLedgerMode | undefined =
    focusedWarrantRes?.mode === 'unauthorized' || warrantsRes?.mode === 'unauthorized'
      ? 'unauthorized'
      : focusedWarrantRes?.mode ?? warrantsRes?.mode;
  const warrantError = focusedWarrantRes?.errorMessage ?? warrantsRes?.errorMessage;
  const view = (
    <GovernanceView
      key={`${section}:${params.view ?? ''}:${focusedWarrantId ?? ''}:${focusedProposalId ?? ''}`}
      section={section}
      initialView={params.view}
      apiBaseUrl={apiBaseUrl.replace(/\/+$/, '')}
      initialData={safeData}
      initialWarrants={warrantsRes?.warrants}
      focusedWarrantId={focusedWarrantId}
      focusedWarrant={focusedWarrantRes?.warrant ?? null}
      focusedWarrantNotFound={Boolean(focusedWarrantId && focusedWarrantRes?.notFound)}
      warrantMode={warrantMode}
      warrantError={warrantError}
      initialProposals={initialProposals}
      focusedProposalId={focusedProposalId}
      initialNowMs={Date.now()}
    />
  );
  if (section !== 'agents' || activity?.length === 0) return view;
  return <>
    {view}
    <section className="crm-section" aria-label="Recent activity">
      {activity === null ? <div className="crm-subtle-banner" role="alert">
        <span>Recent activity could not load.</span><a className="crm-btn crm-btn-sm" href="/governance">Try again</a>
      </div> : activity.length ? <ExecutiveAwarenessList title="Recent activity" rows={activity.slice(0, 8).map(entry => ({
        id: String(entry.id),
        timeLabel: entry.occurred_at ? formatRelativeTime(String(entry.occurred_at)) : '—',
        actorLabel: 'actor_name' in entry && typeof entry.actor_name === 'string' && entry.actor_name.trim() ? entry.actor_name
          : entry.actor_kind === 'flow' ? 'Automation' : entry.actor_kind === 'agent' ? 'Assistant' : 'CRM',
        summary: recordActivitySummary(entry.summary) || formatHumanLabel(String(entry.kind ?? ''), 'Record activity'),
        inspectHref: `/records/${encodeURIComponent(String(entry.object_slug))}/${encodeURIComponent(String(entry.record_id))}`,
      }))} /> : <p>No recent activity.</p>}
    </section>
  </>;
}
