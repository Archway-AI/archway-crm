import {
  publicTrackerEventSchema,
  publicTrackerIngestSchema,
  type PublicTrackerEvent,
} from '@archwayai/crm-contracts';

export { publicTrackerEventSchema, publicTrackerIngestSchema, type PublicTrackerEvent };

export function parseTrackerEvents(raw: unknown): PublicTrackerEvent[] {
  const parsed = publicTrackerIngestSchema.parse(raw);
  return 'events' in parsed ? parsed.events : [parsed];
}

export interface WebIntentSignalResult {
  score: number;
  confidenceBps: number;
  tier: 'hot' | 'warm' | 'ambient';
  matchedSignals: string[];
  matchedPaths: string[];
  summary: string;
  draftSubject: string;
  draftReplyText: string;
}

const PRICING_PATH_RE = /\/(pricing|plans|billing|upgrade|checkout|subscribe)\b/i;
const ENTERPRISE_SECURITY_PATH_RE = /\/(enterprise|security|soc-?2|trust|compliance|sso|legal|dpa)\b/i;
const BUYING_ACTION_PATH_RE = /\/(demo|book|contact|start-project|project-brief|services|agency|rfp|quote|case-studies)\b/i;
const DOCS_TECH_PATH_RE = /\/(docs|api|integrations|sdk|developers|changelog)\b/i;

const PRODUCT_HOT_EVENTS = new Set([
  'usage_limit_hit',
  'upgrade_clicked',
  'billing_viewed',
  'enterprise_contact_clicked',
  'checkout_started',
]);

const PRODUCT_ACTIVE_EVENTS = new Set([
  'trial_activated',
  'signup_started',
  'team_invited',
  'api_key_created',
  'integration_connected',
  'demo_click',
  'pricing_view',
  'security_review',
]);

function extractPath(ev: PublicTrackerEvent): string {
  if (ev.path?.trim()) {
    const p = ev.path.trim();
    return p.startsWith('/') ? p : `/${p}`;
  }
  if (ev.page_url?.trim()) {
    try {
      return new URL(ev.page_url.trim()).pathname || '/';
    } catch {
      return '';
    }
  }
  return '';
}

export function computeWebIntentSignal(
  events: readonly PublicTrackerEvent[],
  opts: {
    firstName?: string | null;
    companyName?: string | null;
    siteName?: string | null;
    assignedOwnerId?: string | null;
    customHighIntentPaths?: readonly string[];
    bookingUrl?: string | null;
  } = {},
): WebIntentSignalResult {
  let score = 12;
  const signalSet = new Set<string>();
  const pathSet = new Set<string>();
  const customPatterns = (opts.customHighIntentPaths ?? [])
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length >= 2);

  let scoredPricing = false;
  let scoredSecurity = false;
  let scoredBuying = false;
  let scoredDocs = false;
  let scoredHotEvent = false;
  let scoredActiveEvent = false;
  let scoredCustom = false;

  for (const ev of events) {
    const eventName = ev.event.trim().toLowerCase();
    const pathname = extractPath(ev);
    const pathnameLower = pathname.toLowerCase();
    if (pathname) pathSet.add(pathname);

    if (pathname && PRICING_PATH_RE.test(pathname)) {
      signalSet.add(`Viewed pricing/billing (${pathname})`);
      if (!scoredPricing) {
        score += 36;
        scoredPricing = true;
      }
    }
    if (pathname && ENTERPRISE_SECURITY_PATH_RE.test(pathname)) {
      signalSet.add(`Reviewed enterprise/security (${pathname})`);
      if (!scoredSecurity) {
        score += 36;
        scoredSecurity = true;
      }
    }
    if (pathname && BUYING_ACTION_PATH_RE.test(pathname)) {
      signalSet.add(`Visited high-intent buying page (${pathname})`);
      if (!scoredBuying) {
        score += 28;
        scoredBuying = true;
      }
    }
    if (pathname && DOCS_TECH_PATH_RE.test(pathname)) {
      signalSet.add(`Explored technical docs (${pathname})`);
      if (!scoredDocs) {
        score += 16;
        scoredDocs = true;
      }
    }

    if (pathnameLower && customPatterns.some((pat) => pathnameLower.includes(pat))) {
      signalSet.add(`Matched custom intent page (${pathname})`);
      if (!scoredCustom) {
        score += 32;
        scoredCustom = true;
      }
    }

    if (PRODUCT_HOT_EVENTS.has(eventName)) {
      signalSet.add(`Product expansion signal (${eventName})`);
      if (!scoredHotEvent) {
        score += 42;
        scoredHotEvent = true;
      }
    } else if (PRODUCT_ACTIVE_EVENTS.has(eventName)) {
      signalSet.add(`Active evaluation event (${eventName})`);
      if (!scoredActiveEvent) {
        score += 32;
        scoredActiveEvent = true;
      }
    } else if (eventName === 'identify') {
      signalSet.add('Visitor identified on site/product');
      score += 10;
    }
  }

  if (signalSet.size >= 2) {
    score += 12;
  }
  score = Math.max(10, Math.min(99, score));

  const tier: 'hot' | 'warm' | 'ambient' = score >= 65 ? 'hot' : score >= 35 ? 'warm' : 'ambient';
  const confidenceBps = Math.min(9600, Math.max(5800, Math.round(score * 96)));
  const matchedSignals = Array.from(signalSet);
  const matchedPaths = Array.from(pathSet).slice(0, 6);

  const companyLabel = opts.companyName?.trim() || 'your team';
  const greetingName = opts.firstName?.trim() || 'there';
  const siteLabel = opts.siteName?.trim() || 'our site';
  const ownerLabel = opts.assignedOwnerId?.trim() || 'Your Archway Team';

  const summarySignals =
    matchedSignals.length > 0
      ? matchedSignals.slice(0, 3).join(' · ')
      : `Visited ${matchedPaths[0] || siteLabel}`;
  const summary = `Buying intent (${tier.toUpperCase()}, ${score}/100) for ${companyLabel}: ${summarySignals}.`;

  const topSignal = matchedSignals[0] ?? `recent activity on ${siteLabel}`;
  const bookingLine = opts.bookingUrl
    ? `\n\nIf a quick 20-minute walkthrough would be useful, you can pick a slot directly here: ${opts.bookingUrl}`
    : '\n\nHappy to jump on a quick 15-minute call or send over concrete numbers if helpful.';

  const draftSubject = `Quick note for ${companyLabel} re: ${siteLabel}`;
  const draftReplyText = `Hi ${greetingName},\n\nWanted to send a quick note in case ${companyLabel} is actively evaluating next steps (${topSignal.toLowerCase()}). I can share pricing tiers, security/SOC 2 documentation, or a tailored walkthrough whenever the timing fits.${bookingLine}\n\nBest,\n${ownerLabel}`;

  return {
    score,
    confidenceBps,
    tier,
    matchedSignals,
    matchedPaths,
    summary,
    draftSubject,
    draftReplyText,
  };
}

function safeJsLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/**
 * Generates the self-contained, zero-dependency `archway.js` website & SaaS product tracking SDK.
 * Respects Do Not Track and explicit opt-out, uses signed portal token ingestion, and hooks SPA navigation.
 */
export function renderArchwayTrackerScript(opts: {
  ingestUrl: string;
  siteName: string;
  autoPageView?: boolean;
}): string {
  const ingestLit = safeJsLiteral(opts.ingestUrl);
  const siteLit = safeJsLiteral(opts.siteName);
  const autoPageLit = opts.autoPageView === false ? 'false' : 'true';

  return `/* Archway CRM Website & Product Intent SDK (archway.js) */
(function(w,d){
  if(!w||!d||w.__archwayTrackerLoaded)return;
  w.__archwayTrackerLoaded=true;
  var ENDPOINT=${ingestLit};
  var SITE=${siteLit};
  var AUTO_PAGE=${autoPageLit};
  var ID_KEY='archway_crm_visitor_v1';
  var OPTOUT_KEY='archway_crm_opt_out';

  function isOptedOut(){
    try{
      if(w.navigator&&(w.navigator.doNotTrack==='1'||w.navigator.globalPrivacyControl===true))return true;
      return w.localStorage&&w.localStorage.getItem(OPTOUT_KEY)==='1';
    }catch(e){return false;}
  }

  function loadState(){
    try{
      var raw=w.localStorage&&w.localStorage.getItem(ID_KEY);
      if(raw){var parsed=JSON.parse(raw);if(parsed&&typeof parsed==='object')return parsed;}
    }catch(e){}
    var vid='v_'+Math.random().toString(36).slice(2,10)+Date.now().toString(36);
    var st={visitor_id:vid};
    try{w.localStorage&&w.localStorage.setItem(ID_KEY,JSON.stringify(st));}catch(e){}
    return st;
  }

  function saveState(patch){
    var cur=loadState();
    var next={visitor_id:cur.visitor_id};
    var keys=['email','first_name','last_name','company_name','domain','job_title'];
    for(var i=0;i<keys.length;i++){
      var k=keys[i];
      if(patch&&typeof patch[k]==='string'&&patch[k].trim())next[k]=patch[k].trim();
      else if(typeof cur[k]==='string'&&cur[k].trim())next[k]=cur[k].trim();
    }
    try{w.localStorage&&w.localStorage.setItem(ID_KEY,JSON.stringify(next));}catch(e){}
    return next;
  }

  function utms(){
    try{
      var p=new URLSearchParams(w.location.search||'');
      var o={};
      if(p.get('utm_source'))o.utm_source=p.get('utm_source');
      if(p.get('utm_medium'))o.utm_medium=p.get('utm_medium');
      if(p.get('utm_campaign'))o.utm_campaign=p.get('utm_campaign');
      return o;
    }catch(e){return {};}
  }

  function send(payload){
    if(isOptedOut())return;
    var body=JSON.stringify(payload);
    try{
      if(typeof w.fetch==='function'){
        w.fetch(ENDPOINT,{method:'POST',headers:{'content-type':'application/json'},body:body,keepalive:true,mode:'cors',credentials:'omit'}).catch(function(){});
        return;
      }
      if(w.navigator&&typeof w.navigator.sendBeacon==='function'){
        w.navigator.sendBeacon(ENDPOINT,new Blob([body],{type:'application/json'}));
      }
    }catch(e){}
  }

  function buildEvent(name,props,overridePath){
    var st=loadState();
    var u=utms();
    var ev={
      event:String(name||'page_view').slice(0,80),
      path:String(overridePath||w.location.pathname||'/').slice(0,500),
      page_url:String(w.location.href||'').slice(0,1000),
      title:String(d.title||'').slice(0,240),
      visitor_id:st.visitor_id
    };
    if(d.referrer)ev.referrer_url=String(d.referrer).slice(0,1000);
    if(st.email)ev.email=st.email;
    if(st.first_name)ev.first_name=st.first_name;
    if(st.last_name)ev.last_name=st.last_name;
    if(st.company_name)ev.company_name=st.company_name;
    if(st.domain)ev.domain=st.domain;
    if(st.job_title)ev.job_title=st.job_title;
    if(u.utm_source)ev.utm_source=u.utm_source;
    if(u.utm_medium)ev.utm_medium=u.utm_medium;
    if(u.utm_campaign)ev.utm_campaign=u.utm_campaign;
    if(props&&typeof props==='object')ev.properties=props;
    return ev;
  }

  var lastTrackedPath='';
  function page(customPath){
    var p=String(customPath||w.location.pathname||'/');
    if(p===lastTrackedPath)return;
    lastTrackedPath=p;
    send(buildEvent('page_view',{site:SITE},p));
  }

  function track(eventName,props){
    if(!eventName)return;
    send(buildEvent(eventName,props));
  }

  function identify(traits){
    if(!traits||typeof traits!=='object')return;
    saveState(traits);
    send(buildEvent('identify',{site:SITE}));
  }

  function optOut(){try{w.localStorage&&w.localStorage.setItem(OPTOUT_KEY,'1');}catch(e){}}
  function optIn(){try{w.localStorage&&w.localStorage.removeItem(OPTOUT_KEY);}catch(e){}}

  var api={version:'1.0',site:SITE,page:page,track:track,identify:identify,optOut:optOut,optIn:optIn};
  var queued=Array.isArray(w.archway&&w.archway.q)?w.archway.q:[];
  w.archway=api;

  if(AUTO_PAGE){
    page();
    try{
      var origPush=w.history&&w.history.pushState;
      if(typeof origPush==='function'){
        w.history.pushState=function(){
          var ret=origPush.apply(this,arguments);
          setTimeout(function(){page();},0);
          return ret;
        };
      }
      w.addEventListener('popstate',function(){page();});
    }catch(e){}
  }

  for(var i=0;i<queued.length;i++){
    var call=queued[i];
    if(Array.isArray(call)&&typeof api[call[0]]==='function'){
      api[call[0]].apply(api,call.slice(1));
    }
  }
})(window,document);
`;
}
