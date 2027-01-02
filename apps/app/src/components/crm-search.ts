import { createElement } from 'react';
import { AlertTriangle, BookOpen, DollarSign, FileText, Filter, Grid2X2, Mail, Plus, Settings } from 'lucide-react';
import { evaluateRecordAgainstAst } from '@/lib/directory-filter-ast';
import type { FrameSearchResult } from '@archwayai/ui/frame';
import type { FavoriteRecordItem } from '@/lib/favorites';
import type { RecentChatItem } from '@/lib/recent-chats';
import { parseNaturalLanguageFilter } from '@archwayai/crm-contracts';
import { formatCurrencyCents, formatShortDate, formatHumanLabel } from '@/lib/format';

interface CustomObjectLink {
  slug: string;
  pluralName: string;
}

interface HybridHit {
  object_slug: string;
  record_id: string;
  href: string;
  title: string;
  subtitle: string;
}

interface CommandItem {
  id: string;
  label: string;
  detail?: string;
  hint: string;
  href?: string;
  onSelect?: () => void;
  keywords?: string;
}


export function crmSearch(
  customObjects: CustomObjectLink[],
  favorites: FavoriteRecordItem[],
  chats: RecentChatItem[],
  navigate: (path: string) => void,
  create: (slug: string) => void,
  onOpenShortcuts: () => void,
  retry: (query: string) => void,
  recentRecords: FavoriteRecordItem[] = [],
  createShortcut?: string,
) {
  return async (query: string, signal: AbortSignal) => {
    const trimmed = query.trim();
    const results: FrameSearchResult[] = [];
    function link(group: string, label: string, href: string, detail?: string, keywords = '', hint?: string, alreadyMatched = false, hit?: HybridHit) {
      if (!href.startsWith('/') || href.startsWith('//') || href.includes('\\')) return;
      if (!alreadyMatched && ![label, detail, keywords, hint].join(' ').toLowerCase().includes(trimmed.toLowerCase())) return;
      // Quotes and activities open their parent record. Match recent and pinned rows by their own record path.
      const identity = hit?.record_id
        ? '/records/' + encodeURIComponent(hit.object_slug) + '/' + encodeURIComponent(hit.record_id)
        : href;
      const id = group + ':' + identity;
      if ([...results, ...pages].some(item => item.id === id)) return;
      const isPage = group === 'Pages';
      const icon = hint === 'Memory' ? createElement(BookOpen,{size:14})
        : hint === 'Email' ? createElement(Mail,{size:14})
        : hint === 'Quote' ? createElement(FileText,{size:14})
        : href.startsWith('/records/deal/') ? createElement(DollarSign,{size:14})
        : href.startsWith('/records/quote/') ? createElement(FileText,{size:14})
        : href.startsWith('/records/') ? label.split(/\s+/).slice(0,2).map(word => word[0]).join('').toUpperCase()
        : href.startsWith('/catalog') || href.startsWith('/governance') ? createElement(Settings)
        : href.startsWith('/inbox') ? createElement(Mail) : createElement(Grid2X2);
      (isPage ? pages : results).push({ id, label, icon:href.startsWith('/records/') ? createElement('span',{className:'crm-result-badge'},icon) : icon,
        detail:isPage ? undefined : detail, group, hint, onSelect: () => navigate(href) });
    }
    const pages: FrameSearchResult[] = [];
    const kinds: Record<string,string> = {
      company:'Companies and people', person:'Companies and people', deal:'Deals and quotes', quote:'Deals and quotes',
      email:'History and memory', activity:'History and memory', memory:'History and memory',
    };
    const kind = (slug: string) => customObjects.find(o => o.slug === slug)?.pluralName ?? kinds[slug] ?? formatHumanLabel(slug);
    if (!trimmed) for (const record of recentRecords) {
      link('Recent', record.title, '/records/' + encodeURIComponent(record.objectSlug) + '/' + encodeURIComponent(record.id),
        record.subtitle, record.objectSlug, formatHumanLabel(record.objectSlug));
    }
    if (!trimmed) for (const record of favorites) {
      if (recentRecords.some(item => item.id === record.id && item.objectSlug === record.objectSlug)) continue;
      link('Favorites', record.title, '/records/' + encodeURIComponent(record.objectSlug) + '/' + encodeURIComponent(record.id),
        record.subtitle || 'Pinned ' + formatHumanLabel(record.objectSlug).toLowerCase(), record.objectSlug, formatHumanLabel(record.objectSlug));
    }
    let failed = false;
    if (trimmed.length >= 2) {
      try {
        const response = await fetch('/api/crm/search/hybrid', {
          method: 'POST', signal, headers: { 'content-type': 'application/json' },
          body: JSON.stringify({query: trimmed, limit: 6}),
        });
        const data = await response.json() as {ok?: boolean; hits?: HybridHit[]};
        if (!response.ok || data.ok === false || !Array.isArray(data.hits)) throw Error();
        const order = [...new Set([...Object.keys(kinds), ...data.hits.map(hit => hit.object_slug)])];
        for (const hit of data.hits.sort((a,b) => order.indexOf(a.object_slug) - order.indexOf(b.object_slug))) {
          const group = kind(hit.object_slug);
          const detail = hit.subtitle?.replace(/ · ([a-z]+(?:_[a-z]+)+)$/, (_, value) => ' · ' + formatHumanLabel(value));
          link(group, hit.title, hit.href, detail, '', formatHumanLabel(hit.object_slug), true, hit);
        }
      } catch (error) {
        if (signal.aborted) throw error;
        failed = true;
      }
    }
    if (trimmed) for (const item of [...recentRecords, ...favorites]) link(kind(item.objectSlug), item.title, '/records/' + encodeURIComponent(item.objectSlug) + '/' + encodeURIComponent(item.id));
    if (trimmed) for (const chat of chats) link('Chats', chat.title, '/ask?thread_id=' + encodeURIComponent(chat.id));
    for (const {slug, pluralName} of [{slug:'company',pluralName:'company'}, {slug:'person',pluralName:'person'}, {slug:'deal',pluralName:'deal'}, ...customObjects]) {
      const singular = pluralName.toLowerCase().replace(/ies$/, 'y').replace(/(ches|shes|xes|sses)$/, value => value.slice(0,-2)).replace(/(?<!s)s$/, '');
      const label = 'New ' + singular;
      if (label.toLowerCase().includes(trimmed.toLowerCase()) || /^(add|create|new)$/i.test(trimmed))
        results.push({id:'new-'+slug, label, icon:createElement(Plus), hint:slug === createShortcut ? 'C' : undefined, group:'Do', onSelect: () => create(slug)});
    }
    const allNav: CommandItem[] = [
      { id: 'nav-today', label: 'Today', detail: 'Action & briefing inbox', hint: 'G T', href: '/today', keywords: 'today briefing decisions' },
      { id: 'nav-ask', label: 'Assistant', detail: 'Revenue agent workspace', hint: 'G A', href: '/ask', keywords: 'ask act agent ai chat' },
      { id: 'nav-inbox', label: 'Inbox', detail: 'Threads, templates & sequences', hint: 'G I', href: '/inbox', keywords: 'inbox email threads sequences' },
      { id: 'nav-pipeline', label: 'Pipeline', detail: 'Focused deal board, list & forecast', hint: 'G P', href: '/pipeline', keywords: 'pipeline board forecast kanban' },
      { id: 'nav-companies', label: 'Companies', detail: 'Accounts directory', hint: 'G C', href: '/directory/company', keywords: 'companies accounts directory' },
      { id: 'nav-people', label: 'People', detail: 'Contacts & warm intros', hint: 'G O', href: '/directory/person', keywords: 'people contacts directory warm intros' },
      { id: 'nav-deals', label: 'Deals', detail: 'Deals directory', hint: 'G D', href: '/directory/deal', keywords: 'deals opportunities directory' },
      { id: 'nav-subscriptions', label: 'Subscriptions', detail: 'Canonical subscriptions, ARR & cohort NDR', hint: 'ARR', href: '/subscriptions', keywords: 'subscriptions arr mrr ndr grr renewals saas' },
      { id: 'nav-lists', label: 'Lists', detail: 'Curated lists & segments', hint: 'G L', href: '/directory/lists', keywords: 'lists segments directory' },
      { id: 'nav-reports', label: 'Reports', detail: 'Revenue, funnel & attribution', hint: 'G R', href: '/reports', keywords: 'reports analytics dashboard' },
      { id: 'nav-knowledge', label: 'Playbooks', detail: 'Playbooks, SOPs & agent skills', hint: 'G K', href: '/catalog?tab=knowledge', keywords: 'knowledge skills playbooks' },
      { id: 'nav-catalog', label: 'CRM settings', detail: 'SKUs, FX, fields & calendars', hint: 'G S', href: '/catalog', keywords: 'catalog settings sku schema' },
      { id: 'nav-forms', label: 'Forms', detail: 'SaaS, agency & website lead forms', hint: '/catalog?tab=forms', href: '/catalog?tab=forms', keywords: 'web forms embed iframe saas agency lead capture utm' },
      { id: 'nav-governance', label: 'Agents', detail: 'Agents and tests', hint: 'G G', href: '/governance', keywords: 'governance access' },
      ...customObjects.map((o) => ({
        id: `nav-custom-${o.slug}`,
        label: o.pluralName,
        detail: 'Custom object directory',
        hint: `/directory/${o.slug}`,
        href: `/directory/${o.slug}`,
        keywords: `${o.slug} custom object directory`,
      })),
      ...(onOpenShortcuts
        ? [
            {
              id: 'action-shortcuts',
                    label: 'Keyboard shortcuts',
              detail: 'Navigation chords & hotkeys',
              hint: '?',
              onSelect: onOpenShortcuts,
              keywords: 'keyboard shortcuts hotkeys keybindings ?',
            },
          ]
        : []),
    ];

    for (const item of allNav) {
      if (trimmed && item.href) link('Pages', item.label, item.href, item.detail, item.keywords, item.hint.startsWith('/') ? undefined : item.hint);
      else if (
        trimmed &&
        item.onSelect &&
        [item.label, item.detail, item.keywords, item.hint].join(' ').toLowerCase().includes(trimmed.toLowerCase())
      ) {
        results.push({
          id: item.id,
          label: item.label,
          detail: item.detail,
          hint: item.hint,
          group: 'Do',
          onSelect: item.onSelect,
        });
      }
    }
    if (!failed) {
      link('Do','Write an email','/inbox?compose=email',undefined,'compose');
      link('Do','Import / Migrate CRM data','/directory/company?task=import','Multi-entity HubSpot, Salesforce, Folk, Attio & CSV migration','import migrate csv hubspot salesforce attio folk apollo migration');
      link('Do','Review & merge duplicates','/directory/company?task=duplicates','Side-by-side duplicate merge with 1-click undo','duplicates merge dedupe undo history');
      link('Do','Test mailbox reply routing','/governance?section=mailboxes&action=test_reply_routing','Verify outbound & inbound reply routing probes','mailbox reply probe routing email sync backfill');
      link('Do','Manage subscriptions & ARR','/subscriptions','Canonical subscriptions, NDR/GRR & renewals','subscriptions arr mrr ndr grr renewals saas metrics');
      link('Do','Add list column','/directory/lists?action=add_column','Define per-list typed custom attributes','list column custom attribute schema attio folk');
    }
    if (!trimmed) {
      link('Do', 'Stages', '/catalog?tab=pipelines', undefined, '', 'CRM settings');
      link('Do', 'Roles', '/catalog?tab=rbac');
      link('Do', 'Mail and services', '/governance?section=mailboxes');
    }
    if (failed) {
      link('', 'Roles · Who can change what', '/catalog?tab=rbac&view=Who%20can%20change%20what', undefined, '', undefined, true);
      link('', 'Roles · Teams and areas', '/catalog?tab=rbac&view=Teams%20and%20areas', undefined, '', undefined, true);
      link('', 'Mail and services · Mail and calendar', '/governance?section=mailboxes', undefined, '', undefined, true);
      link('', 'Developers · Event deliveries', '/governance?section=runtime', undefined, '', undefined, true);
      for (const object of customObjects) link('', object.pluralName, '/directory/' + encodeURIComponent(object.slug), undefined, '', undefined, true);
    }
    if(trimmed){
      for(const [label,tab] of [
        ['Stages','pipelines'],['Fields and objects','studio'],['Products','products'],['Price lists','price_books'],
        ['Exchange rates','fx_rates'],['Rules','capture_rules'],['Calendar','calendars'],['Alerts','playbooks'],['Roles','rbac'],
      ] as const)link('Pages',label,'/catalog?tab='+tab,'CRM settings');
      for(const view of ['Archived','Teams and areas','Sign-in','Who can change what'])
        link('Pages',view,'/catalog?tab=rbac&view='+encodeURIComponent(view),'Roles');
      link('Pages','Mail and services','/governance?section=mailboxes','Account and calendar','mailboxes oauth');
      for(const view of ['Slack','Call transcripts','Company details','Other tools'])
        link('Pages',view,'/governance?section=mailboxes&view='+encodeURIComponent(view),'Mail and services');
      link('Pages','Developers','/governance?section=runtime','Event deliveries','webhooks');
      link('Pages','Agents at work','/governance?section=runtime&view=Agents%20at%20work','Developers','holds handoffs');
    }
    if (!failed && trimmed && trimmed !== '?') {
      const inferredSlug = /\b(people|person|contact|warm|intro)\b/i.test(trimmed)
        ? 'person'
        : /\b(company|companies|account|arr|customer)\b/i.test(trimmed)
          ? 'company'
          : 'deal';

      const parsed = parseNaturalLanguageFilter(inferredSlug, trimmed);
      if (parsed.chips.some(chip => chip.field !== 'title') || (!results.length && parsed.chips.length)) {
        const title = {person:'People',company:'Companies',deal:'Deals'}[inferredSlug];
        const conditions = parsed.chips.map(chip => {
          if (chip.field === 'amount_cents' && chip.op === 'gt' && typeof chip.value === 'number') {
            return 'Amount over ' + formatCurrencyCents(chip.value, 'USD');
          }
          return chip.label.replace(/^Closing (\d{4})-(\d{2})$/, (_, year, month) =>
            'Closes in ' + new Date(Date.UTC(Number(year), Number(month)-1))
              .toLocaleDateString('en-US',{month:'long',year:'numeric',timeZone:'UTC'}));
        });
        results.unshift({
          id:'filter', icon:createElement(Filter,{size:14}), hint:'↵', group:'Show as a list',
          label:[title, ...conditions].join(' · '),
          onSelect: () => navigate('/directory/' + inferredSlug + '?q=' + encodeURIComponent(trimmed)),
        });
      }
      if (inferredSlug === 'deal' && parsed.filter && parsed.chips.some(c => c.field === 'close_date')) {
        try {
          const response = await fetch('/api/crm/objects/deal/query', {
            method:'POST', signal, headers:{'content-type':'application/json'},
            body:JSON.stringify({filter:parsed.filter, sort:parsed.sort, limit:5}),
          });
          const data = await response.json();
          if (!response.ok || !data.ok || !Array.isArray(data.rows)) throw Error();
          const matches = data.rows.filter((row: Record<string, unknown>) =>
            row.id && row.title && (!data.previewMode || evaluateRecordAgainstAst(row, parsed.filter))).slice(0, 5);
          for (const row of matches) {
            const value = Number.isFinite(row.amount_cents) ? formatCurrencyCents(row.amount_cents, row.currency ?? '') : null;
            link(matches.length + (matches.length === 1 ? ' deal' : ' deals'), row.company_name || row.title, '/records/deal/' + encodeURIComponent(row.id),
              [row.company_name ? row.title : null, row.close_date ? formatShortDate(row.close_date) : null].filter(Boolean).join(', '), '', value ?? '—', true);
          }
        } catch (error) {
          if (signal.aborted) throw error;
          results.push({id:'retry-filter',group:'Matching deals',label:'Could not load matching deals',hint:'Try again', icon:createElement(AlertTriangle, {color:'var(--ds-danger)'}),onSelect:()=>retry(query)});
        }
      }
    }
    if (failed) results.unshift({
      id:'retry-records', label:'Record search is unavailable.', hint:'Try again', icon:createElement(AlertTriangle, {color:'var(--ds-danger)'}), onSelect:() => retry(query),
    });
    if (failed) results.push({id:'new-record', icon:createElement(Plus), group:'', label:'New record', onSelect:() => create('company')});
    return [...results, ...pages];
  };
}
