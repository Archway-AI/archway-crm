'use client';

import { useLayoutEffect, useRef } from 'react';

// All draft guards must see a pending write before any guard asks to discard.
let pendingSaves = 0;
const eventName = 'crm:leave-draft';
export const draftLinkEvent = 'crm:review-draft-link';

export interface DraftLinkRequest {
  leave: (() => void) | string;
  trigger: HTMLElement | null;
}

export function confirmDraftExit(leave: DraftLinkRequest['leave'], trigger?: HTMLElement) {
  if (pendingSaves) return;
  const request = new CustomEvent<DraftLinkRequest>(draftLinkEvent, {
    cancelable: true,
    detail: {leave, trigger:trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)},
  });
  if (!window.dispatchEvent(request)) return;
  if (typeof leave === 'function' && window.confirm('Discard your unsaved changes?')) leave();
}

export function mayLeaveDraft() {
  return !pendingSaves && window.dispatchEvent(new Event(eventName, { cancelable: true }));
}

// Tabs can request the same change on both pointer press and focus in one turn.
export function useDraftTabGuard() {
  const pending = useRef(false);
  return () => {
    if (pending.current) return false;
    pending.current = true;
    window.setTimeout(() => { pending.current = false; }, 0);
    return mayLeaveDraft();
  };
}

/** Intercept links before Next changes its route, including links in frame portals. */
export function useDraftNavigation(dirty: boolean, saving = false) {
  useLayoutEffect(() => {
    if (!dirty && !saving) return;
    if (saving) pendingSaves++;
    const ask = (event: Event) => {
      if (event.cancelable && (pendingSaves || !window.confirm('Discard your unsaved changes?'))) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const link = (event: MouseEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
      if (!(anchor instanceof HTMLAnchorElement) || anchor.download || anchor.target || !URL.canParse(anchor.href)) return;
      const destination = new URL(anchor.href);
      if (destination.origin === location.origin) {
        if (destination.pathname === location.pathname && destination.search === location.search) return;
        if (pendingSaves) return ask(event);
        const request = new CustomEvent<DraftLinkRequest>(draftLinkEvent, {
          cancelable: true,
          detail: {leave:destination.pathname + destination.search + destination.hash, trigger:anchor},
        });
        if (!window.dispatchEvent(request)) {
          event.preventDefault();
          event.stopImmediatePropagation();
          return;
        }
      }
      ask(event);
    };
    const unload = (event: BeforeUnloadEvent) => event.preventDefault();
    const back = (event: Event) => {
      if ('navigationType' in event && event.navigationType === 'traverse') ask(event);
    };
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    navigation?.addEventListener('navigate', back);
    document.addEventListener('click', link, true);
    window.addEventListener(eventName, ask);
    window.addEventListener('beforeunload', unload);
    return () => {
      if (saving) pendingSaves--;
      navigation?.removeEventListener('navigate', back);
      document.removeEventListener('click', link, true);
      window.removeEventListener(eventName, ask);
      window.removeEventListener('beforeunload', unload);
    };
  }, [dirty, saving]);
}
