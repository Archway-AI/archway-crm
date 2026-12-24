'use client';

import { useCallback, useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { BookOpen, Pencil, Plus, Sparkles, Trash2 } from 'lucide-react';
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

export function stableInitialJsonKey(path: string, initialJson: JsonObject | null): string | null {
  if (!initialJson) return null;
  try {
    return `${path}\u0000${JSON.stringify(initialJson)}`;
  } catch {
    return `${path}\u0000unserializable`;
  }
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

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.25rem', minWidth: 0, alignContent: 'start' }}>
      <span className="crm-kpi-label">{label}</span>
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
          {data && <FilesTab key={tab} root={tab} state={data} reload={reload} />}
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
        <form onSubmit={(e) => void save(e)} style={ROW} aria-label={draft.path ? `Edit ${draft.title}` : `New ${noun}`}>
          <div style={FORM_GRID}>
            <Field label="Title">
              <input className="crm-input" style={FULL_WIDTH} required value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            </Field>
            {!draft.path && (
              <Field label="Scope">
                <select className="crm-select" style={FULL_WIDTH} value={draft.scope} onChange={(e) => setDraft({ ...draft, scope: e.target.value as WritableScope })}>
                  <option value="workspace">Workspace</option>
                  <option value="user">Personal</option>
                </select>
              </Field>
            )}
          </div>
          <Field label="Summary (TL;DR)">
            <input className="crm-input" style={FULL_WIDTH} value={draft.tldr} onChange={(e) => setDraft({ ...draft, tldr: e.target.value })} />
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
            <Field label="Markdown">
              <textarea
                className="crm-textarea crm-mono"
                style={{ ...FULL_WIDTH, minHeight: '12rem' }}
                required
                value={draft.content}
                onChange={(e) => setDraft({ ...draft, content: e.target.value })}
              />
            </Field>
          )}
          <div className="crm-dim crm-mono">{draftPath}</div>
          <div style={WRAP_ROW}>
            <button type="submit" className="crm-btn crm-btn-primary crm-btn-sm" disabled={busy !== null || !draft.title.trim() || !draft.content.trim()}>
              {busy === 'save' ? 'Saving...' : state.kbConnected ? 'Propose to Archway KB' : `Save ${noun}`}
            </button>
            <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" disabled={busy !== null} onClick={() => openDraft(null)}>Cancel</button>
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
      <form onSubmit={(e) => void add(e)} style={ROW}>
        <Field label="Kind">
          <select className="crm-select" style={{ ...FULL_WIDTH, maxWidth: '14rem' }} value={kind} onChange={(e) => setKind(e.target.value)}>
            {MEMORY_KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
          </select>
        </Field>
        <Field label="What should your agent remember?">
          <input
            className="crm-input"
            style={FULL_WIDTH}
            placeholder="Keep deal summaries under five bullets"
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
        </Field>
        <div>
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
