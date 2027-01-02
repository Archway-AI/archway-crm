'use client';

import { useRef, useState } from 'react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@archwayai/ui/ui';
import { GO_SHORTCUTS, hasOpenModalDialog, isTypingTarget } from '@/lib/power-user';

export interface ShortcutEntry {
  label: string;
  keys: readonly string[];
}

export interface ShortcutGroup {
  id: string;
  title: string;
  items: readonly ShortcutEntry[];
}

export interface ShortcutKeydownLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  target?: EventTarget | null;
}

export const KEYBOARD_SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    id: 'global',
    title: 'Global',
    items: [
      { label: 'Command palette', keys: ['Cmd/Ctrl', 'K'] },
      { label: 'Assistant', keys: ['Cmd/Ctrl', 'J'] },
      { label: 'Go to Today, Inbox, Pipeline', keys: ['G', 'then T, I or P'] },
      { label: 'This list', keys: ['?'] },
      { label: 'Close dialog or drawer', keys: ['Esc'] },
    ],
  },
  {
    id: 'directory',
    title: 'Directory',
    items: [
      { label: 'Next / previous row', keys: ['j', 'k'] },
      { label: 'Quick edit or open record', keys: ['Enter'] },
      { label: 'Open focused record', keys: ['o'] },
      { label: 'Toggle row selection', keys: ['x'] },
      { label: 'Focus filter', keys: ['/'] },
      { label: 'Quick look / edit in quick look', keys: ['p', 'e'] },
      { label: 'New record', keys: ['c'] },
    ],
  },
  {
    id: 'list-entries',
    title: 'List Entries Grid',
    items: [
      { label: 'Move across rows and cells', keys: ['j', 'k', 'Arrows'] },
      { label: 'Open focused record', keys: ['o'] },
      { label: 'Edit focused cell', keys: ['Enter'] },
      { label: 'Cancel cell edit', keys: ['Esc'] },
    ],
  },
  {
    id: 'pipeline',
    title: 'Pipeline Board',
    items: [
      { label: 'Focus deal', keys: ['j', 'k'] },
      { label: 'Move deal to previous / next stage', keys: ['[', ']'] },
      { label: 'Open Deal 360', keys: ['Enter'] },
      { label: 'Board, list, forecast', keys: ['1', '2', '3'] },
      { label: 'New deal', keys: ['c'] },
    ],
  },
  {
    id: 'composers',
    title: 'Composers & Forms',
    items: [
      { label: 'Submit note, email, or Ask prompt', keys: ['Cmd/Ctrl', 'Enter'] },
    ],
  },
];

function isContentEditableElement(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === 'function') {
    const attr = el.getAttribute('contenteditable');
    if (attr !== null && attr.toLowerCase() !== 'false') return true;
  }
  if (typeof el.closest === 'function') {
    if (el.closest('[contenteditable]:not([contenteditable="false"])')) return true;
  }
  return false;
}

export function shouldToggleShortcutsModalOnKeydown(
  event: ShortcutKeydownLike,
  isOpen: boolean,
  modalOpen: boolean = hasOpenModalDialog(),
): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return false;
  if (isTypingTarget(event.target ?? null) || isContentEditableElement(event.target)) return false;

  if (event.key === 'Escape') {
    return isOpen;
  }

  const isQuestionKey = event.key === '?' || (Boolean(event.shiftKey) && event.key === '/');
  if (!isQuestionKey) return false;
  if (!isOpen && modalOpen) return false;
  return true;
}

function ShortcutRow({ label, keys }: ShortcutEntry) {
  return (
    <div className="crm-shortcut-row">
      <span>{label}</span>
      <span className="crm-kbd-pair">
        {keys.map((key, index) => (
          <kbd key={`${key}-${index}`} className="crm-kbd">
            {key}
          </kbd>
        ))}
      </span>
    </div>
  );
}

export function KeyboardShortcutsContent({ more }: { more: boolean }) {
  return (
    <div className="crm-shortcuts-body">
      {KEYBOARD_SHORTCUT_GROUPS.map((group) => (
        <section key={group.id} aria-label={group.title} className="crm-shortcuts-group">
          <h3 className="crm-shortcuts-group-title">{group.title}</h3>
          <div>
            {group.items.map((item) => (
              <ShortcutRow key={`${group.id}-${item.label}`} {...item} />
            ))}
          </div>
        </section>
      ))}

      {more && (
        <section aria-label="More navigation chords" className="crm-shortcuts-group">
          <h3 className="crm-shortcuts-group-title">More navigation chords</h3>
          <div>
            {GO_SHORTCUTS.filter((item) => !['t', 'i', 'p'].includes(item.key)).map((item) => (
              <ShortcutRow
                key={item.key}
                label={item.label}
                keys={['G', item.key.toUpperCase()]}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

export function KeyboardShortcutsModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [more, setMore] = useState(false);
  const previousFocusRef = useRef<Element | null>(
    typeof document === 'undefined' ? null : document.activeElement,
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        onEscapeKeyDown={(event) => {
          event.stopPropagation();
        }}
        onOpenAutoFocus={() => {
          if (
            typeof document !== 'undefined' &&
            document.activeElement instanceof HTMLElement &&
            document.activeElement !== document.body
          ) {
            previousFocusRef.current = document.activeElement;
          }
        }}
        onCloseAutoFocus={(event) => {
          const previous = previousFocusRef.current;
          if (previous instanceof HTMLElement && previous.isConnected && previous !== document.body) {
            event.preventDefault();
            previous.focus();
          }
        }}
        aria-modal="true"
        className="crm-shortcuts"
        style={{ maxWidth: 'min(36rem, 94vw)' }}
      >
        <DialogHeader className="crm-shortcuts-header">
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>
            Single keys pause while you type or use a dialog.
          </DialogDescription>
        </DialogHeader>

        <KeyboardShortcutsContent more={more} />

        <DialogFooter className="justify-between">
          <Button
            variant="secondary"
            size="sm"
            aria-expanded={more}
            onClick={() => setMore((value) => !value)}
          >
            More
          </Button>
          <Button variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
