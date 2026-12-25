'use client';

import { useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { BookOpen, Check, Compass, Copy, Pencil, Plus, Sparkles, Trash2 } from 'lucide-react';
import {
  AgentAnswer,
  asObject,
  asText,
  crmRequest,
  dispatchRevenueAgentAsk,
  errorMessage,
  type JsonObject,
} from '@/components/RevenueAgentDrawer';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';

export { stableInitialJsonKey };

/* Shared by the four v2.3 panels. */

export const WRAP_ROW: CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minWidth: 0 };
export const SPREAD_ROW: CSSProperties = { ...WRAP_ROW, justifyContent: 'space-between' };
export const CARD: CSSProperties = { gridTemplateColumns: 'minmax(0, 1fr)', overflowWrap: 'anywhere' };
export const LIST: CSSProperties = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem', margin: 0, padding: 0, listStyle: 'none' };
export const ROW: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: '0.375rem',
  minWidth: 0,
  padding: '0.75rem',
  border: '1px solid var(--ds-line)',
  borderRadius: 'var(--ds-radius-sm)',
};
export const FORM_GRID: CSSProperties = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))', gap: '0.75rem', minWidth: 0 };
export const FULL_WIDTH: CSSProperties = { width: '100%', minWidth: 0 };
export const WRAP_PILL: CSSProperties = { maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' };
const HEADING: CSSProperties = { ...WRAP_ROW, margin: 0, fontSize: '1rem', fontWeight: 600 };

/** `crmRequest` sends any method, but its type only lists GET, POST, and PATCH. */
export const crmSend = crmRequest as unknown as (path: string, method: 'PUT' | 'DELETE', body?: JsonObject) => Promise<JsonObject>;

export function asRows(...values: unknown[]): JsonObject[] {
  return (values.find((v): v is unknown[] => Array.isArray(v)) ?? []).map(asObject);
}

export function asId(...values: unknown[]): string {
  const id = values.find((v) => (typeof v === 'string' && v !== '') || typeof v === 'number');
  return id === undefined ? '' : String(id);
}

/** Loads one CRM resource. `parse` must keep the same identity between renders. */
export function useCrmLoad<T>(
  path: string,
  parse: (json: JsonObject) => T,
  opts?: { initialJson?: JsonObject | null; defer?: boolean },
) {
  const initialJson = opts?.initialJson ?? null;
  const initialKey = stableInitialJsonKey(path, initialJson);
  const defer = opts?.defer === true;
  const [data, setData] = useState<T | null>(() => (initialJson ? parse(initialJson) : null));
  const [loadError, setLoadError] = useState<string | null>(null);
  const latest = useRef(0);
  const initialJsonRef = useRef<JsonObject | null>(initialJson);
  initialJsonRef.current = initialJson;
  const appliedInitialKey = useRef<string | null>(initialKey);

  const reload = useCallback(async () => {
    const loadId = ++latest.current;
    try {
      const json = await crmRequest(path);
      if (loadId !== latest.current) return;
      setData(parse(json));
      setLoadError(null);
    } catch (err) {
      if (loadId === latest.current) setLoadError(errorMessage(err));
    }
  }, [path, parse]);

  useEffect(() => {
    if (initialKey !== null) {
      if (appliedInitialKey.current !== initialKey && initialJsonRef.current) {
        appliedInitialKey.current = initialKey;
        setData(parse(initialJsonRef.current));
        setLoadError(null);
      }
      return;
    }
    appliedInitialKey.current = null;
    if (defer) return;
    setData(null);
    void reload();
    return () => {
      latest.current += 1;
    };
  }, [reload, initialKey, defer, parse]);

  return { data, setData, loadError, reload };
}

/** Runs one change at a time. `run` resolves to true when the work succeeded. */
export function useCrmAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const running = useRef(false);

  const run = useCallback(async (key: string, work: () => Promise<string>): Promise<boolean> => {
    if (running.current) return false;
    running.current = true;
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      setNotice(await work());
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    } finally {
      running.current = false;
      setBusy(null);
    }
  }, []);

  return { busy, error, notice, run };
}

export function PanelHeading({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div style={SPREAD_ROW}>
      <h2 style={HEADING}>{icon} {title}</h2>
      {children && <div style={WRAP_ROW}>{children}</div>}
    </div>
  );
}

export function PanelStatus({
  loading,
  loadError,
  onReload,
  error,
  notice,
}: {
  loading: boolean;
  loadError: string | null;
  onReload: () => void;
  error?: string | null;
  notice?: string | null;
}) {
  return (
    <>
      {loadError && (
        <div className="crm-subtle-banner" role="alert">
          <span style={{ flex: 1, minWidth: 0 }}>{loadError}</span>
          <button type="button" className="crm-btn crm-btn-sm" onClick={onReload}>Reload</button>
        </div>
      )}
      {error && <div className="crm-gate-callout" role="alert">{error}</div>}
      {notice && <div className="crm-dim" role="status">{notice}</div>}
      {loading && !loadError && <p className="crm-muted" style={{ margin: 0 }}>Loading...</p>}
    </>
  );
}

export function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: ReactNode }) {
  if (htmlFor) {
    return (
      <div className="crm-form-field">
        <label htmlFor={htmlFor} className="crm-form-label">
          {label}
        </label>
        {children}
      </div>
    );
  }
  return (
    <label className="crm-form-field" style={{ alignContent: 'start' }}>
      <span className="crm-form-label">{label}</span>
      {children}
    </label>
  );
}

/** Asks for a second click. Moving focus away cancels. */
export function ConfirmButton({ label, subject, disabled, onConfirm }: { label: string; subject: string; disabled: boolean; onConfirm: () => void }) {
  const [armed, setArmed] = useState(false);
  const text = armed ? `Confirm ${label.toLowerCase()}` : label;
  return (
    <button
      type="button"
      className="crm-btn crm-btn-ghost crm-btn-sm"
      style={armed ? { color: 'var(--ds-danger)' } : undefined}
      aria-label={`${text}: ${subject}`}
      disabled={disabled}
      onBlur={() => setArmed(false)}
      onClick={() => {
        setArmed(!armed);
        if (armed) onConfirm();
      }}
    >
      <Trash2 size={12} aria-hidden="true" /> {text}
    </button>
  );
}

export function TabButtons<T extends string>({
  label,
  options,
  value,
  disabled,
  onChange,
}: {
  label: string;
  options: ReadonlyArray<{ id: T; label: string }>;
  value: T;
  disabled?: boolean;
  onChange: (id: T) => void;
}) {
  return (
    <div className="crm-tabs" role="group" aria-label={label} style={{ maxWidth: '100%', justifySelf: 'start' }}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          className="crm-tab"
          data-active={o.id === value}
          aria-pressed={o.id === value}
          disabled={disabled}
          onClick={() => o.id !== value && onChange(o.id)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/* Knowledge, skills, and agent memory. */

type FileRoot = 'knowledge' | 'skills';
type WritableScope = 'workspace' | 'user';

interface VirtualFile {
  path: string;
  title: string;
  scope: string;
  root: FileRoot;
  tldr: string;
  /** Null when the list response left the content out. */
  content: string | null;
}

interface FilesystemState {
  kbConnected: boolean;
  kbUrl: string;
  files: VirtualFile[];
}

interface AgentMemory {
  id: string;
  kind: string;
  content: string;
  createdAt: string;
}

const TABS = [
  { id: 'knowledge', label: 'Knowledge' },
  { id: 'skills', label: 'Skills' },
  { id: 'memory', label: 'My Agent Memory' },
] as const;

const SCOPE_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'workspace', label: 'Workspace' },
  { id: 'user', label: 'Personal' },
  { id: 'system', label: 'System' },
] as const;

const MEMORY_KINDS = [
  { id: 'preference', label: 'Preference' },
  { id: 'correction', label: 'Correction' },
  { id: 'follow_up', label: 'Follow-up' },
] as const;

const WRITABLE_SCOPE_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'workspace', label: 'Workspace', hint: 'Shared across your team' },
  { value: 'user', label: 'Personal', hint: 'Private to your account' },
];

const MEMORY_KIND_OPTIONS: readonly CrmSelectOption[] = MEMORY_KINDS.map((k) => ({
  value: k.id,
  label: k.label,
}));

const SCOPE_LABELS: Record<string, string> = { workspace: 'Workspace', user: 'Personal', personal: 'Personal', system: 'System' };

export function formatFileScopeLabel(scope: string): string {
  return SCOPE_LABELS[scope] ?? formatHumanLabel(scope, 'Unknown');
}

/** The slug is reduced to one safe path segment, so it cannot leave its folder. */
export function buildVirtualFilePath(root: FileRoot, scope: WritableScope, slug: string): string {
  const safe = slug
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\.md$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${root}/${scope}/${safe || 'untitled'}.md`;
}

export function extractSkillRunPrompt(title: string, path: string): string {
  return `Run the "${title.trim() || path}" skill (${path}) and show me the result.`;
}

function parseFile(row: JsonObject, defaults: { scope: string; root?: FileRoot }): VirtualFile {
  const path = asText(row.path, row.virtual_path) || asText(row.slug);
  const scope = asText(row.scope) || defaults.scope;
  const content = [row.content_markdown, row.body_markdown, row.content_md, row.content, row.body].find((v) => typeof v === 'string');
  return {
    path,
    title: asText(row.title, row.name) || path,
    scope: scope === 'personal' ? 'user' : scope,
    root: defaults.root ?? (asText(row.root, row.kind).startsWith('skill') || /(^|\/)skills\//.test(path) ? 'skills' : 'knowledge'),
    tldr: asText(row.tldr, row.summary, row.description),
    content: (content as string | undefined) ?? null,
  };
}

function parseFilesystem(json: JsonObject): FilesystemState {
  const files = [
    ...asRows(json.files).map((row) => parseFile(row, { scope: 'workspace' })),
    ...asRows(json.system_skills).map((row) => parseFile({ ...row, scope: 'system' }, { scope: 'system', root: 'skills' })),
  ].filter((f) => f.path);
  return {
    kbConnected: json.mode === 'archway_kb',
    kbUrl: asText(json.kb_url),
    files: [...new Map(files.map((f) => [f.path, f])).values()],
  };
}

function parseMemories(json: JsonObject): AgentMemory[] {
  return asRows(json.memories)
    .map((row) => ({
      id: asId(row.id),
      kind: asText(row.kind, row.memory_kind).replace('-', '_') || 'preference',
      content: asText(row.content, row.memory_text, row.memory),
      createdAt: asText(row.created_at),
    }))
    .filter((m) => m.id);
}

const filePath = (path: string) => `filesystem/${encodeURIComponent(path)}`;

const ONBOARD_ME_PROMPT =
  'Onboard me: interview me about our company, ICP, sales motion, pricing, and preferred tone, then save the results to our Workspace Knowledge files.';

interface CuratedSkillTemplate {
  slug: string;
  title: string;
  category: string;
  tone: 'emerald' | 'blue' | 'amber' | 'rose' | 'purple' | 'slate';
  tldr: string;
  prompt: string;
  markdown: string;
}

const CURATED_GTM_SKILLS: ReadonlyArray<CuratedSkillTemplate> = [
  {
    slug: 'onboard-me',
    title: 'Onboard Me',
    category: 'Setup',
    tone: 'blue',
    tldr: 'Interview me about our company, ICP, sales motion, pricing, and tone, then save to Workspace Knowledge.',
    prompt: ONBOARD_ME_PROMPT,
    markdown: `# Onboard Me\n\n1. Ask 5 crisp questions covering company positioning, Ideal Customer Profile (ICP), sales motion, pricing/approval ceilings, and outbound tone.\n2. Summarize the answers cleanly.\n3. Propose updates to \`knowledge/workspace/icp-and-pricing.md\` and \`knowledge/workspace/sales-tone.md\`.`,
  },
  {
    slug: 'build-icp',
    title: 'Build ICP',
    category: 'Strategy',
    tone: 'purple',
    tldr: 'Synthesize closed-won deals and high-warmth accounts into firmographics, triggers, and disqualifiers.',
    prompt: 'Analyze our won deals and strongest accounts to draft a concise Ideal Customer Profile (ICP) with firmographics, buying triggers, and disqualifiers.',
    markdown: `# Build ICP\n\n1. Inspect closed-won deals, ARR tiers, and top-warmth accounts.\n2. Extract shared industry, company size, buying committee roles, and deal cycle length.\n3. Document hard disqualifiers and expansion signals.`,
  },
  {
    slug: 'build-prospect-list',
    title: 'Build Prospect List',
    category: 'Prospecting',
    tone: 'emerald',
    tldr: 'Identify ICP-fit accounts with strong warmth or whitespace and rank top outreach targets.',
    prompt: 'Build a prioritized prospect list of accounts matching our ICP that have no active open deal, ranked by warmth and potential ARR.',
    markdown: `# Build Prospect List\n\n1. Filter companies matching our Workspace ICP without an active open deal.\n2. Rank by relationship warmth, recent activity, and estimated ARR.\n3. Recommend the top contact and tailored opening hook for each account.`,
  },
  {
    slug: 'map-buying-committee',
    title: 'Map Buying Committee',
    category: 'Discovery',
    tone: 'blue',
    tldr: 'Audit open deals for Champion, Economic Buyer, Technical Evaluator, and Legal gaps.',
    prompt: 'Inspect our active deals in Proposal and Negotiation to map each buying committee and flag missing Champions or Economic Buyers.',
    markdown: `# Map Buying Committee\n\n1. Review stakeholders linked to each Proposal and Negotiation deal.\n2. Flag missing Champion or Economic Buyer coverage required by Stage-Gate Blueprints.\n3. Propose multi-threading intro questions for each gap.`,
  },
  {
    slug: 'qualify-deal-meddicc',
    title: 'Qualify Deal (MEDDICC)',
    category: 'Qualification',
    tone: 'amber',
    tldr: 'Score Metrics, Economic Buyer, Decision Criteria, Process, Pain, Champion, and Competition.',
    prompt: 'Run a MEDDICC qualification audit on our top open deals and highlight missing evidence required to clear stage gates.',
    markdown: `# Qualify Deal (MEDDICC)\n\n1. Evaluate Metrics, Economic Buyer, Decision Criteria, Decision Process, Identify Pain, Champion, and Competition.\n2. Mark each dimension as Verified, Partial, or Missing.\n3. Propose the top 2 discovery questions to close the highest-risk gap.`,
  },
  {
    slug: 're-engage-stalled-deals',
    title: 'Re-engage Stalled Deals',
    category: 'Rescue',
    tone: 'rose',
    tldr: 'Diagnose deals past stage SLA and draft crisp executive re-engagement notes.',
    prompt: 'Find all stalled or rotting deals past their stage SLA, diagnose the likely blocker, and draft concise re-engagement messages.',
    markdown: `# Re-engage Stalled Deals\n\n1. List open deals exceeding stage rotting SLA.\n2. Check recent emails, Helpdesk P1 tickets, and open commitments.\n3. Draft a low-friction 3-sentence check-in anchored on the buyer's last stated goal.`,
  },
  {
    slug: 'executive-monday-digest',
    title: 'Executive Monday Digest',
    category: 'Forecast',
    tone: 'slate',
    tldr: 'Compile a leadership brief covering weighted forecast, commits, rotting risks, and weekly priorities.',
    prompt: 'Prepare an Executive Monday Digest summarizing open vs. weighted pipeline, deals closing this month, rotting risks, and top actions for the week.',
    markdown: `# Executive Monday Digest\n\n1. Summarize open pipeline, weighted forecast, and deals closing within 30 days.\n2. Highlight top 3 upside accelerators and top 3 slippage risks.\n3. List the 3 highest-leverage operator decisions for this week.`,
  },
  {
    slug: 'draft-outbound-sequence',
    title: 'Draft Outbound Sequence',
    category: 'Outreach',
    tone: 'emerald',
    tldr: 'Generate a 3-step B2B follow-up cadence matched to our ICP, pricing, and preferred tone.',
    prompt: 'Draft a 3-step B2B outbound email sequence using our workspace ICP and tone, with {{first_name}} and {{company_name}} personalization.',
    markdown: `# Draft Outbound Sequence\n\n1. Read Workspace ICP and tone guidelines.\n2. Write a 3-step sequence (Day 0, Day 3, Day 7) with crisp subject lines under 50 characters.\n3. Use \`{{first_name}}\` and \`{{company_name}}\` merge variables and clear low-friction CTAs.`,
  },
];

const SKILL_GROUPS: ReadonlyArray<{ scope: 'workspace' | 'user' | 'system'; label: string }> = [
  { scope: 'workspace', label: 'Workspace' },
  { scope: 'user', label: 'Personal' },
  { scope: 'system', label: 'System' },
];

export function KnowledgeSkillsPanel() {
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('knowledge');
  const { data, loadError, reload } = useCrmLoad('filesystem', parseFilesystem);

  return (
    <section className="crm-card" style={CARD} aria-label="Knowledge and skills">
      <PanelHeading icon={<BookOpen size={16} aria-hidden="true" />} title="Knowledge & Skills">
        {data && (
          <span className={`crm-pill ${data.kbConnected ? 'crm-pill-ok' : ''}`} style={WRAP_PILL} title={data.kbUrl || undefined}>
            <span className="crm-pill-dot" aria-hidden="true" />
            {data.kbConnected ? 'Archway KB Connected (archway.kb.v1)' : 'Standalone Knowledge & Skills'}
          </span>
        )}
      </PanelHeading>
      <TabButtons label="Knowledge sections" options={TABS} value={tab} onChange={setTab} />
      {tab === 'memory' ? (
        <MemoryTab />
      ) : (
        <>
          <PanelStatus loading={!data} loadError={loadError} onReload={() => void reload()} />
          {data &&
            (tab === 'skills' ? (
              <SkillsSplitTab state={data} reload={reload} />
            ) : (
              <FilesTab key={tab} root={tab} state={data} reload={reload} />
            ))}
        </>
      )}
    </section>
  );
}

interface FileDraft {
  /** Set when editing an existing file, whose path and scope stay fixed. */
  path: string | null;
  scope: WritableScope;
  title: string;
  tldr: string;
  content: string;
}

function SkillsSplitTab({ state, reload }: { state: FilesystemState; reload: () => Promise<void> }) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loadedContents, setLoadedContents] = useState<Record<string, string>>({});
  const [rightMode, setRightMode] = useState<'explore' | 'detail'>('explore');
  const [copyScope, setCopyScope] = useState<WritableScope>('workspace');
  const [draft, setDraft] = useState<FileDraft | null>(null);
  const [preview, setPreview] = useState(false);
  const { busy, error, notice, run } = useCrmAction();

  const skills = state.files.filter((f) => f.root === 'skills');
  const selectedFile = selectedPath ? skills.find((f) => f.path === selectedPath) ?? null : null;
  const draftPath = draft && (draft.path ?? buildVirtualFilePath('skills', draft.scope, draft.title));

  const openDraft = (next: FileDraft | null) => {
    setDraft(next);
    setPreview(false);
    if (next) setRightMode('detail');
  };

  const selectSkill = async (file: VirtualFile) => {
    setDraft(null);
    setSelectedPath(file.path);
    setRightMode('detail');
    if (file.content !== null || loadedContents[file.path] !== undefined) return;
    await run(`read:${file.path}`, async () => {
      const json = await crmRequest(filePath(file.path));
      const full = parseFile({ ...file, ...asObject(json.file ?? json) }, { scope: file.scope, root: 'skills' });
      if (full.content !== null) {
        setLoadedContents((prev) => ({ ...prev, [file.path]: full.content! }));
      }
      return '';
    });
  };

  const editSkill = async (file: VirtualFile) => {
    const existingContent = file.content ?? loadedContents[file.path] ?? null;
    const open = (f: VirtualFile, content: string) =>
      openDraft({
        path: file.path,
        scope: file.scope === 'user' ? 'user' : 'workspace',
        title: f.title,
        tldr: f.tldr,
        content,
      });
    if (existingContent !== null) return open(file, existingContent);
    await run(`edit:${file.path}`, async () => {
      const json = await crmRequest(filePath(file.path));
      const full = parseFile({ ...file, ...asObject(json.file ?? json) }, { scope: file.scope, root: 'skills' });
      if (full.content === null) throw new Error(`Could not read ${file.path}, so it was not opened for editing.`);
      setLoadedContents((prev) => ({ ...prev, [file.path]: full.content! }));
      open(full, full.content);
      return `Editing ${file.title}.`;
    });
  };

  const saveSkill = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft || !draftPath) return;
    const saved = await run('save', async () => {
      if (!draft.path && state.files.some((f) => f.path === draftPath)) {
        throw new Error(`${draftPath} already exists. Edit that skill or choose another title.`);
      }
      const body = {
        path: draftPath,
        root: 'skills',
        scope: draft.scope,
        title: draft.title.trim(),
        tldr: draft.tldr.trim(),
        content_markdown: draft.content,
      };
      if (state.kbConnected) await crmRequest('kb/propose', 'POST', body);
      else await crmSend(filePath(draftPath), 'PUT', body);
      setLoadedContents((prev) => ({ ...prev, [draftPath]: draft.content }));
      await reload();
      return state.kbConnected ? `Sent ${body.title} to Archway KB for review.` : `Saved ${body.title}.`;
    });
    if (saved) {
      setSelectedPath(draftPath);
      setRightMode('detail');
      openDraft(null);
    }
  };

  const removeSkill = async (file: VirtualFile) => {
    const removed = await run(`delete:${file.path}`, async () => {
      await crmSend(filePath(file.path), 'DELETE');
      await reload();
      return `Deleted ${file.title}.`;
    });
    if (removed) {
      if (draft?.path === file.path) openDraft(null);
      if (selectedPath === file.path) {
        setSelectedPath(null);
        setRightMode('explore');
      }
    }
  };

  const copyCuratedSkill = async (template: CuratedSkillTemplate) => {
    const targetPath = buildVirtualFilePath('skills', copyScope, template.slug);
    await run(`copy:${template.slug}`, async () => {
      const body = {
        path: targetPath,
        root: 'skills',
        scope: copyScope,
        title: template.title,
        tldr: template.tldr,
        content_markdown: template.markdown,
      };
      await crmSend(filePath(targetPath), 'PUT', body);
      setLoadedContents((prev) => ({ ...prev, [targetPath]: template.markdown }));
      await reload();
      return `Copied "${template.title}" to ${targetPath}.`;
    });
  };

  const copySystemSkillToWorkspace = async (file: VirtualFile) => {
    const targetPath = buildVirtualFilePath('skills', 'workspace', file.title);
    const content = file.content ?? loadedContents[file.path] ?? `# ${file.title}\n\n${file.tldr}`;
    await run(`clone:${file.path}`, async () => {
      await crmSend(filePath(targetPath), 'PUT', {
        path: targetPath,
        root: 'skills',
        scope: 'workspace',
        title: file.title,
        tldr: file.tldr,
        content_markdown: content,
      });
      setLoadedContents((prev) => ({ ...prev, [targetPath]: content }));
      await reload();
      return `Copied "${file.title}" to ${targetPath}.`;
    });
  };

  const showingExplore = !draft && (rightMode === 'explore' || !selectedFile);
  const selectedContent = selectedFile ? selectedFile.content ?? loadedContents[selectedFile.path] ?? '' : '';

  return (
    <div style={{ display: 'grid', gap: '0.75rem', minWidth: 0 }}>
      <PanelStatus loading={false} loadError={null} onReload={() => void reload()} error={error} notice={notice || null} />

      <div className="crm-skills-split">
        {/* Left pane: Onboard me starter, Explore toggle, + New Skill, and scoped skill list */}
        <aside style={{ display: 'grid', gap: '0.75rem', alignContent: 'start', minWidth: 0 }}>
          <button
            type="button"
            className="crm-btn crm-btn-primary"
            style={{ width: '100%', justifyContent: 'flex-start' }}
            onClick={() => dispatchRevenueAgentAsk({ question: ONBOARD_ME_PROMPT })}
          >
            <Sparkles size={14} aria-hidden="true" /> Onboard me
          </button>

          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: '0.375rem' }}>
            <button
              type="button"
              className="crm-chip-toggle"
              data-active={showingExplore ? 'true' : undefined}
              onClick={() => {
                setDraft(null);
                setRightMode('explore');
              }}
            >
              <Compass size={13} aria-hidden="true" /> Explore skills
            </button>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={busy !== null}
              onClick={() => openDraft({ path: null, scope: 'workspace', title: '', tldr: '', content: '' })}
            >
              <Plus size={13} aria-hidden="true" /> New Skill
            </button>
          </div>

          <div style={{ display: 'grid', gap: '0.75rem', minWidth: 0 }}>
            {SKILL_GROUPS.map((group) => {
              const groupFiles = skills.filter((f) => f.scope === group.scope);
              return (
                <div key={group.scope} style={{ display: 'grid', gap: '0.3125rem', minWidth: 0 }}>
                  <div style={SPREAD_ROW}>
                    <span className="crm-kpi-label">{group.label}</span>
                    <span className="crm-dim crm-mono">{groupFiles.length}</span>
                  </div>
                  {groupFiles.length === 0 ? (
                    <span className="crm-dim" style={{ fontSize: '0.75rem', paddingLeft: '0.25rem' }}>
                      No {group.label.toLowerCase()} skills yet
                    </span>
                  ) : (
                    <div style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
                      {groupFiles.map((file) => {
                        const isActive = !showingExplore && !draft && selectedPath === file.path;
                        return (
                          <button
                            key={file.path}
                            type="button"
                            onClick={() => void selectSkill(file)}
                            style={{
                              width: '100%',
                              display: 'grid',
                              gap: '0.125rem',
                              padding: '0.5rem 0.625rem',
                              border: `1px solid ${isActive ? 'var(--ds-brand)' : 'var(--ds-line)'}`,
                              borderRadius: 'var(--ds-radius-sm)',
                              backgroundColor: isActive
                                ? 'color-mix(in srgb, var(--ds-brand) 8%, var(--ds-card))'
                                : 'var(--ds-card)',
                              color: 'var(--ds-foreground)',
                              textAlign: 'left',
                              cursor: 'pointer',
                              minWidth: 0,
                            }}
                          >
                            <span
                              style={{
                                fontSize: '0.8125rem',
                                fontWeight: isActive ? 600 : 500,
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {file.title}
                            </span>
                            {file.tldr && (
                              <span
                                className="crm-dim"
                                style={{
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {file.tldr}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </aside>

        {/* Right pane: Editor, Selected Skill runner/viewer, or Explore Skills gallery */}
        <div style={{ display: 'grid', gap: '0.75rem', minWidth: 0, alignContent: 'start' }}>
          {draft ? (
            <form
              onSubmit={(e) => void saveSkill(e)}
              className="crm-form-panel"
              aria-label={draft.path ? `Edit ${draft.title}` : 'New skill'}
            >
              <div style={SPREAD_ROW}>
                <strong style={{ fontSize: '0.9375rem' }}>{draft.path ? `Edit ${draft.title}` : 'New Skill'}</strong>
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost crm-btn-sm"
                  disabled={busy !== null}
                  onClick={() => openDraft(null)}
                >
                  Cancel
                </button>
              </div>
              <div className="crm-form-grid">
                <Field label="Title" htmlFor="ks-skill-title">
                  <input
                    id="ks-skill-title"
                    className="crm-input"
                    required
                    value={draft.title}
                    onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                  />
                </Field>
                {!draft.path && (
                  <Field label="Scope" htmlFor="ks-skill-scope">
                    <CrmSelect
                      id="ks-skill-scope"
                      ariaLabel="Skill scope"
                      value={draft.scope}
                      options={WRITABLE_SCOPE_OPTIONS}
                      disabled={busy !== null}
                      onChange={(value) => setDraft({ ...draft, scope: value as WritableScope })}
                    />
                  </Field>
                )}
              </div>
              <Field label="Summary (TL;DR)" htmlFor="ks-skill-tldr">
                <input
                  id="ks-skill-tldr"
                  className="crm-input"
                  value={draft.tldr}
                  onChange={(e) => setDraft({ ...draft, tldr: e.target.value })}
                />
              </Field>
              <TabButtons
                label="Editor mode"
                options={[{ id: 'write', label: 'Write' }, { id: 'preview', label: 'Preview' }]}
                value={preview ? 'preview' : 'write'}
                onChange={(mode) => setPreview(mode === 'preview')}
              />
              {preview ? (
                <AgentAnswer markdown={draft.content || 'Nothing to preview.'} />
              ) : (
                <Field label="Markdown" htmlFor="ks-skill-markdown">
                  <textarea
                    id="ks-skill-markdown"
                    className="crm-textarea crm-mono"
                    style={{ minHeight: '12rem' }}
                    required
                    value={draft.content}
                    onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                  />
                </Field>
              )}
              <div className="crm-form-footer">
                <span className="crm-dim crm-mono">{draftPath}</span>
                <div style={WRAP_ROW}>
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    disabled={busy !== null}
                    onClick={() => openDraft(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="crm-btn crm-btn-primary crm-btn-sm"
                    disabled={busy !== null || !draft.title.trim() || !draft.content.trim()}
                  >
                    {busy === 'save' ? 'Saving...' : state.kbConnected ? 'Propose to Archway KB' : 'Save skill'}
                  </button>
                </div>
              </div>
            </form>
          ) : showingExplore ? (
            <div style={{ display: 'grid', gap: '0.75rem', minWidth: 0 }}>
              <div style={SPREAD_ROW}>
                <div style={{ display: 'grid', gap: '0.125rem' }}>
                  <strong style={{ fontSize: '0.9375rem' }}>Explore skills</strong>
                  <span className="crm-muted" style={{ fontSize: '0.8125rem' }}>
                    Run ready-made GTM playbooks right away or copy them into your workspace to customize.
                  </span>
                </div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
                  <label htmlFor="ks-explore-copy-scope" className="crm-form-label" style={{ whiteSpace: 'nowrap' }}>
                    Copy to
                  </label>
                  <CrmSelect
                    id="ks-explore-copy-scope"
                    ariaLabel="Destination scope for copied skills"
                    size="sm"
                    style={{ minWidth: '7.5rem' }}
                    value={copyScope}
                    options={WRITABLE_SCOPE_OPTIONS}
                    disabled={busy !== null}
                    onChange={(value) => setCopyScope(value as WritableScope)}
                  />
                </div>
              </div>

              <div className="crm-skill-gallery-grid">
                {CURATED_GTM_SKILLS.map((skill) => {
                  const targetPath = buildVirtualFilePath('skills', copyScope, skill.slug);
                  const alreadySaved = state.files.some((f) => f.path === targetPath);
                  const copying = busy === `copy:${skill.slug}`;
                  return (
                    <article
                      key={skill.slug}
                      style={{
                        display: 'grid',
                        gap: '0.5rem',
                        alignContent: 'space-between',
                        padding: '0.875rem',
                        border: '1px solid var(--ds-line)',
                        borderRadius: 'var(--ds-radius-md)',
                        backgroundColor: 'var(--ds-card)',
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: 'grid', gap: '0.375rem', minWidth: 0 }}>
                        <div style={SPREAD_ROW}>
                          <span className="crm-pastel-tag" data-tone={skill.tone}>
                            {skill.category}
                          </span>
                          {alreadySaved && (
                            <span className="crm-dim" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                              <Check size={11} aria-hidden="true" /> Saved
                            </span>
                          )}
                        </div>
                        <strong style={{ fontSize: '0.875rem' }}>{skill.title}</strong>
                        <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem', lineHeight: 1.45 }}>
                          {skill.tldr}
                        </p>
                      </div>
                      <div style={{ ...WRAP_ROW, paddingTop: '0.25rem' }}>
                        <button
                          type="button"
                          className="crm-btn crm-btn-sm"
                          aria-label={`Try ${skill.title}`}
                          onClick={() => dispatchRevenueAgentAsk({ question: skill.prompt })}
                        >
                          <Sparkles size={12} aria-hidden="true" /> Try
                        </button>
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost crm-btn-sm"
                          aria-label={`Copy ${skill.title} to ${formatFileScopeLabel(copyScope)}`}
                          disabled={busy !== null}
                          onClick={() => void copyCuratedSkill(skill)}
                        >
                          <Copy size={12} aria-hidden="true" /> {copying ? 'Copying...' : '+ Copy'}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            </div>
          ) : (
            selectedFile && (
              <div style={{ ...ROW, padding: '1rem', gap: '0.75rem' }}>
                <div style={SPREAD_ROW}>
                  <div style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
                    <div style={WRAP_ROW}>
                      <strong style={{ fontSize: '0.9375rem' }}>{selectedFile.title}</strong>
                      <span className="crm-pastel-tag" data-tone={selectedFile.scope === 'system' ? 'blue' : selectedFile.scope === 'user' ? 'purple' : 'emerald'}>
                        {formatFileScopeLabel(selectedFile.scope)}
                      </span>
                      {selectedFile.scope === 'system' && <span className="crm-pill crm-pill-agent">Read-only</span>}
                    </div>
                    <span className="crm-dim crm-mono">{selectedFile.path}</span>
                  </div>
                  <button
                    type="button"
                    className="crm-btn crm-btn-ghost crm-btn-sm"
                    onClick={() => setRightMode('explore')}
                  >
                    <Compass size={12} aria-hidden="true" /> Explore skills
                  </button>
                </div>

                {selectedFile.tldr && (
                  <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                    {selectedFile.tldr}
                  </p>
                )}

                <div style={WRAP_ROW}>
                  <button
                    type="button"
                    className="crm-btn crm-btn-primary crm-btn-sm"
                    aria-label={`Try ${selectedFile.title} in Ask Agent`}
                    onClick={() =>
                      dispatchRevenueAgentAsk({ question: extractSkillRunPrompt(selectedFile.title, selectedFile.path) })
                    }
                  >
                    <Sparkles size={12} aria-hidden="true" /> Try in Ask Agent
                  </button>
                  {selectedFile.scope === 'system' ? (
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      disabled={busy !== null}
                      onClick={() => void copySystemSkillToWorkspace(selectedFile)}
                    >
                      <Copy size={12} aria-hidden="true" /> {busy === `clone:${selectedFile.path}` ? 'Copying...' : '+ Copy to Workspace'}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        aria-label={`Edit ${selectedFile.title}`}
                        disabled={busy !== null}
                        onClick={() => void editSkill(selectedFile)}
                      >
                        <Pencil size={12} aria-hidden="true" /> {busy === `edit:${selectedFile.path}` ? 'Opening...' : 'Edit'}
                      </button>
                      <ConfirmButton
                        label="Delete"
                        subject={selectedFile.title}
                        disabled={busy !== null}
                        onConfirm={() => void removeSkill(selectedFile)}
                      />
                    </>
                  )}
                </div>

                <div
                  style={{
                    padding: '0.875rem 1rem',
                    border: '1px solid var(--ds-line)',
                    borderRadius: 'var(--ds-radius-sm)',
                    backgroundColor: 'var(--ds-subtle)',
                    fontSize: '0.8125rem',
                  }}
                >
                  {busy === `read:${selectedFile.path}` ? (
                    <span className="crm-muted">Loading skill instructions...</span>
                  ) : (
                    <AgentAnswer markdown={selectedContent || selectedFile.tldr || 'No instructions written yet.'} />
                  )}
                </div>
              </div>
            )
          )}
        </div>
      </div>
    </div>
  );
}

interface GtmDreamingProposalView {
  generated_at: string;
  target_path: string;
  title: string;
  tldr: string;
  changed: boolean;
  lines_added: number;
  lines_removed: number;
  diff_preview: string;
  content_markdown: string;
  highlights: string[];
}

function GtmDreamingLoopCard({ reload }: { reload: () => Promise<void> }) {
  const [proposal, setProposal] = useState<GtmDreamingProposalView | null>(null);
  const [applied, setApplied] = useState(false);
  const { busy, error, notice, run } = useCrmAction();

  const runDream = async (apply: boolean) => {
    await run(apply ? 'dream-apply' : 'dream-preview', async () => {
      const json = await crmRequest('gtm/dream', 'POST', { apply });
      const next = asObject(json.proposal) as unknown as GtmDreamingProposalView;
      if (next && typeof next.target_path === 'string') {
        setProposal(next);
      }
      if (apply) {
        setApplied(true);
        await reload();
        return 'Approved and wrote synthesized learnings to knowledge/workspace/gtm-learnings.md.';
      }
      setApplied(false);
      return next?.changed
        ? `Synthesized ${next.lines_added} new lines for ${next.target_path}. Review diff before approving.`
        : 'Knowledge file already matches latest live GTM telemetry.';
    });
  };

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'minmax(0, 1fr)',
        gap: '0.625rem',
        padding: '0.875rem',
        borderRadius: 'var(--ds-radius-sm)',
        border: '1px solid var(--ds-line)',
        backgroundColor: 'var(--ds-subtle)',
      }}
    >
      <div style={SPREAD_ROW}>
        <div style={{ display: 'grid', gap: '0.1875rem', minWidth: 0, flex: '1 1 18rem' }}>
          <div style={WRAP_ROW}>
            <Sparkles size={14} aria-hidden="true" style={{ color: 'var(--ds-brand)' }} />
            <strong style={{ fontSize: '0.875rem' }}>GTM Knowledge Dreaming Loop</strong>
            <span className="crm-pill crm-pill-agent">Human-Approved Diff</span>
          </div>
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem', lineHeight: 1.45 }}>
            Synthesizes top origin-bucket ROI, buyer-verbatim loss objections, and buying-committee threading gaps into{' '}
            <span className="crm-mono">knowledge/workspace/gtm-learnings.md</span>.
          </p>
        </div>
        <div style={WRAP_ROW}>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={busy !== null}
            onClick={() => void runDream(false)}
          >
            <Sparkles size={12} aria-hidden="true" /> {busy === 'dream-preview' ? 'Synthesizing...' : 'Preview Dreaming Diff'}
          </button>
          {proposal && (
            <button
              type="button"
              className="crm-btn crm-btn-primary crm-btn-sm"
              disabled={busy !== null}
              onClick={() => void runDream(true)}
            >
              <Check size={12} aria-hidden="true" /> {busy === 'dream-apply' ? 'Writing...' : applied ? 'Re-Apply Learnings' : 'Approve & Write'}
            </button>
          )}
        </div>
      </div>

      <PanelStatus loading={false} loadError={null} onReload={() => void runDream(false)} error={error} notice={notice} />

      {proposal && (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem' }}>
          <div style={WRAP_ROW}>
            <span className="crm-pill crm-pill-ok">+{proposal.lines_added} lines</span>
            {proposal.lines_removed > 0 && <span className="crm-pill">-{proposal.lines_removed} lines</span>}
            <span className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>{proposal.target_path}</span>
          </div>
          {Array.isArray(proposal.highlights) && proposal.highlights.length > 0 && (
            <ul style={{ margin: 0, paddingLeft: '1.125rem', display: 'grid', gap: '0.25rem', fontSize: '0.75rem', color: 'var(--ds-ink-2)' }}>
              {proposal.highlights.map((h, idx) => (
                <li key={idx}>{h}</li>
              ))}
            </ul>
          )}
          <pre
            className="crm-mono"
            style={{
              margin: 0,
              padding: '0.75rem',
              borderRadius: '8px',
              border: '1px solid var(--ds-line)',
              backgroundColor: 'var(--ds-card)',
              fontSize: '0.75rem',
              lineHeight: 1.45,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              maxWidth: '100%',
            }}
          >
            {proposal.diff_preview}
          </pre>
        </div>
      )}
    </div>
  );
}

function FilesTab({ root, state, reload }: { root: FileRoot; state: FilesystemState; reload: () => Promise<void> }) {
  const [filter, setFilter] = useState<(typeof SCOPE_FILTERS)[number]['id']>('all');
  const [draft, setDraft] = useState<FileDraft | null>(null);
  const [preview, setPreview] = useState(false);
  const { busy, error, notice, run } = useCrmAction();
  const noun = root === 'skills' ? 'skill' : 'file';
  const files = state.files.filter((f) => f.root === root);
  const visible = files.filter((f) => filter === 'all' || f.scope === filter);
  const draftPath = draft && (draft.path ?? buildVirtualFilePath(root, draft.scope, draft.title));

  const openDraft = (next: FileDraft | null) => {
    setDraft(next);
    setPreview(false);
  };

  const edit = async (file: VirtualFile) => {
    const open = (f: VirtualFile) =>
      openDraft({ path: file.path, scope: file.scope === 'user' ? 'user' : 'workspace', title: f.title, tldr: f.tldr, content: f.content ?? '' });
    if (file.content !== null) return open(file);
    await run(`edit:${file.path}`, async () => {
      const json = await crmRequest(filePath(file.path));
      const full = parseFile({ ...file, ...asObject(json.file ?? json) }, { scope: file.scope, root });
      // Opening an empty editor here would let a save erase the file.
      if (full.content === null) throw new Error(`Could not read ${file.path}, so it was not opened for editing.`);
      open(full);
      return `Editing ${file.title}.`;
    });
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft || !draftPath) return;
    const saved = await run('save', async () => {
      if (!draft.path && state.files.some((f) => f.path === draftPath)) {
        throw new Error(`${draftPath} already exists. Edit that ${noun} or choose another title.`);
      }
      const body = { path: draftPath, root, scope: draft.scope, title: draft.title.trim(), tldr: draft.tldr.trim(), content_markdown: draft.content };
      if (state.kbConnected) await crmRequest('kb/propose', 'POST', body);
      else await crmSend(filePath(draftPath), 'PUT', body);
      await reload();
      return state.kbConnected ? `Sent ${body.title} to Archway KB for review.` : `Saved ${body.title}.`;
    });
    if (saved) openDraft(null);
  };

  const remove = async (file: VirtualFile) => {
    const removed = await run(`delete:${file.path}`, async () => {
      await crmSend(filePath(file.path), 'DELETE');
      await reload();
      return `Deleted ${file.title}.`;
    });
    if (removed && draft?.path === file.path) openDraft(null);
  };

  return (
    <>
      {root === 'knowledge' && <GtmDreamingLoopCard reload={reload} />}
      <div style={SPREAD_ROW}>
        <TabButtons label="Scope" options={SCOPE_FILTERS} value={filter} onChange={setFilter} />
        <button
          type="button"
          className="crm-btn crm-btn-sm"
          disabled={busy !== null || draft !== null}
          onClick={() => openDraft({ path: null, scope: 'workspace', title: '', tldr: '', content: '' })}
        >
          <Plus size={13} aria-hidden="true" /> New {noun}
        </button>
      </div>
      <PanelStatus loading={false} loadError={null} onReload={() => void reload()} error={error} notice={notice} />

      {draft && (
        <form
          onSubmit={(e) => void save(e)}
          className="crm-form-panel"
          aria-label={draft.path ? `Edit ${draft.title}` : `New ${noun}`}
        >
          <div className="crm-form-grid">
            <Field label="Title" htmlFor={`ks-file-title-${root}`}>
              <input
                id={`ks-file-title-${root}`}
                className="crm-input"
                required
                value={draft.title}
                onChange={(e) => setDraft({ ...draft, title: e.target.value })}
              />
            </Field>
            {!draft.path && (
              <Field label="Scope" htmlFor={`ks-file-scope-${root}`}>
                <CrmSelect
                  id={`ks-file-scope-${root}`}
                  ariaLabel="Knowledge scope"
                  value={draft.scope}
                  options={WRITABLE_SCOPE_OPTIONS}
                  disabled={busy !== null}
                  onChange={(value) => setDraft({ ...draft, scope: value as WritableScope })}
                />
              </Field>
            )}
          </div>
          <Field label="Summary (TL;DR)" htmlFor={`ks-file-tldr-${root}`}>
            <input
              id={`ks-file-tldr-${root}`}
              className="crm-input"
              value={draft.tldr}
              onChange={(e) => setDraft({ ...draft, tldr: e.target.value })}
            />
          </Field>
          <TabButtons
            label="Editor mode"
            options={[{ id: 'write', label: 'Write' }, { id: 'preview', label: 'Preview' }]}
            value={preview ? 'preview' : 'write'}
            onChange={(mode) => setPreview(mode === 'preview')}
          />
          {preview ? (
            <AgentAnswer markdown={draft.content || 'Nothing to preview.'} />
          ) : (
            <Field label="Markdown" htmlFor={`ks-file-markdown-${root}`}>
              <textarea
                id={`ks-file-markdown-${root}`}
                className="crm-textarea crm-mono"
                style={{ minHeight: '12rem' }}
                required
                value={draft.content}
                onChange={(e) => setDraft({ ...draft, content: e.target.value })}
              />
            </Field>
          )}
          <div className="crm-form-footer">
            <span className="crm-dim crm-mono">{draftPath}</span>
            <div style={WRAP_ROW}>
              <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" disabled={busy !== null} onClick={() => openDraft(null)}>
                Cancel
              </button>
              <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy !== null || !draft.title.trim() || !draft.content.trim()}>
                {busy === 'save' ? 'Saving...' : state.kbConnected ? 'Propose to Archway KB' : `Save ${noun}`}
              </button>
            </div>
          </div>
        </form>
      )}

      {visible.length === 0 ? (
        <p className="crm-muted" style={{ margin: 0 }}>
          {files.length === 0 ? `No ${noun}s yet.` : `No ${noun}s in this scope.`}
        </p>
      ) : (
        <ul style={LIST}>
          {visible.map((file) => (
            <li key={file.path} style={ROW}>
              <div style={SPREAD_ROW}>
                <strong style={{ minWidth: 0, fontSize: '0.875rem' }}>{file.title}</strong>
                <div style={WRAP_ROW}>
                  <span className="crm-pill">{formatFileScopeLabel(file.scope)}</span>
                  {file.scope === 'system' && <span className="crm-pill crm-pill-agent">Read-only</span>}
                </div>
              </div>
              <div className="crm-dim crm-mono">{file.path}</div>
              {file.tldr && <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>{file.tldr}</p>}
              <div style={WRAP_ROW}>
                {root === 'skills' && (
                  <button
                    type="button"
                    className="crm-btn crm-btn-sm"
                    aria-label={`Try ${file.title} in Ask Agent`}
                    onClick={() => dispatchRevenueAgentAsk({ question: extractSkillRunPrompt(file.title, file.path) })}
                  >
                    <Sparkles size={12} aria-hidden="true" /> Try in Ask Agent
                  </button>
                )}
                {file.scope !== 'system' && (
                  <>
                    <button
                      type="button"
                      className="crm-btn crm-btn-ghost crm-btn-sm"
                      aria-label={`Edit ${file.title}`}
                      disabled={busy !== null || draft !== null}
                      onClick={() => void edit(file)}
                    >
                      <Pencil size={12} aria-hidden="true" /> {busy === `edit:${file.path}` ? 'Opening...' : 'Edit'}
                    </button>
                    <ConfirmButton label="Delete" subject={file.title} disabled={busy !== null} onConfirm={() => void remove(file)} />
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function MemoryTab() {
  const { data: memories, loadError, reload } = useCrmLoad('agent/memory', parseMemories);
  const { busy, error, notice, run } = useCrmAction();
  const [kind, setKind] = useState<string>('preference');
  const [content, setContent] = useState('');

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const saved = await run('add', async () => {
      await crmRequest('agent/memory', 'POST', { kind, content: content.trim() });
      await reload();
      return 'Your agent will remember this in every chat.';
    });
    if (saved) setContent('');
  };

  const forget = (memory: AgentMemory) =>
    run(memory.id, async () => {
      await crmSend(`agent/memory/${encodeURIComponent(memory.id)}`, 'DELETE');
      await reload();
      return 'Memory forgotten.';
    });

  return (
    <>
      <p className="crm-muted" style={{ margin: 0 }}>Private to you. Your agent uses these in every chat.</p>
      <form onSubmit={(e) => void add(e)} className="crm-form-panel">
        <div className="crm-form-grid" style={{ gridTemplateColumns: 'minmax(11rem, 0.45fr) minmax(16rem, 1fr)' }}>
          <Field label="Kind" htmlFor="ks-memory-kind">
            <CrmSelect
              id="ks-memory-kind"
              ariaLabel="Memory kind"
              value={kind}
              options={MEMORY_KIND_OPTIONS}
              disabled={busy !== null}
              onChange={setKind}
            />
          </Field>
          <Field label="What should your agent remember?" htmlFor="ks-memory-content">
            <input
              id="ks-memory-content"
              className="crm-input"
              placeholder="Keep deal summaries under five bullets"
              value={content}
              onChange={(e) => setContent(e.target.value)}
            />
          </Field>
        </div>
        <div className="crm-form-footer">
          <span className="crm-dim">Applied privately to your Revenue Agent chats.</span>
          <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy !== null || !content.trim()}>
            <Plus size={13} aria-hidden="true" /> {busy === 'add' ? 'Saving...' : 'Add memory'}
          </button>
        </div>
      </form>
      <PanelStatus loading={!memories} loadError={loadError} onReload={() => void reload()} error={error} notice={notice} />
      {memories?.length === 0 && <p className="crm-muted" style={{ margin: 0 }}>No memories yet.</p>}
      {memories && memories.length > 0 && (
        <ul style={LIST}>
          {memories.map((m) => (
            <li key={m.id} style={ROW}>
              <div style={SPREAD_ROW}>
                <div style={WRAP_ROW}>
                  <span className="crm-pill">{MEMORY_KINDS.find((k) => k.id === m.kind)?.label ?? formatHumanLabel(m.kind)}</span>
                  {m.createdAt && <span className="crm-dim">{formatRelativeTime(m.createdAt)}</span>}
                </div>
                <ConfirmButton label="Forget" subject={m.content} disabled={busy !== null} onConfirm={() => void forget(m)} />
              </div>
              <span style={{ fontSize: '0.875rem' }}>{m.content}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
