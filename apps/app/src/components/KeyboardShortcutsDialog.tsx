'use client';

import { useRef, useState } from 'react';
import { Button, Dialog, DialogContent, DialogFooter, DialogTitle, DialogDescription } from '@archwayai/ui/ui';
import { GO_SHORTCUTS } from '@/lib/power-user';

interface ShortcutEntry {
  label: string;
  keys: readonly string[];
}

const GLOBAL_AI_SHORTCUTS: readonly ShortcutEntry[] = [
  { label: 'Search', keys: ['⌘', 'K'] },
  { label: 'Assistant', keys: ['⌘', 'J'] },
  { label: 'New record', keys: ['C'] },
];

const DIRECTORY_PIPELINE_SHORTCUTS: readonly ShortcutEntry[] = [
  { label: 'Move down or up', keys: ['J', 'K'] },
  { label: 'Quick look', keys: ['P'] },
  { label: 'Edit in the quick look', keys: ['E'] },
  { label: 'Open the record', keys: ['↵'] },
  { label: 'Board, list, forecast', keys: ['1', '2', '3'] },
];

function Shortcut({ label, keys }: ShortcutEntry) {
  return (
    <div className="crm-shortcut-row">
      <span>{label}</span>
      <span className="crm-kbd-pair">
        {keys.map((key, index) => (
          <kbd key={index} className="crm-kbd" aria-label={key === '↵' ? 'Enter' : undefined}>{key}</kbd>
        ))}
      </span>
    </div>
  );
}

export function KeyboardShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [more, setMore] = useState(false);
  const trigger = useRef(typeof document === 'undefined' ? null : document.activeElement);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        onCloseAutoFocus={(event) => {
          const previous = trigger.current;
          if (previous instanceof HTMLElement && previous.isConnected && previous !== document.body) {
            event.preventDefault();
            previous.focus();
          }
        }}
        aria-label="Keyboard shortcuts"
        className="crm-shortcuts"
        style={{ maxWidth: 'min(35rem, 94vw)' }}
      >
        <DialogTitle>Keyboard shortcuts</DialogTitle>
        <div>
          {[...GLOBAL_AI_SHORTCUTS, ...DIRECTORY_PIPELINE_SHORTCUTS].map((item) => (
            <Shortcut key={item.label} {...item} />
          ))}
          <Shortcut label="Go to Today, Inbox, Pipeline" keys={['G', 'then T, I or P']} />
          <Shortcut label="This list" keys={['?']} />
          {more && GO_SHORTCUTS.filter(item => !['t', 'i', 'p'].includes(item.key)).map(item => (
            <Shortcut key={item.key} label={item.label} keys={['G', item.key.toUpperCase()]} />
          ))}
        </div>
        <DialogFooter className="justify-between">
          <DialogDescription>Single keys pause while you type or use a dialog.</DialogDescription>
          <Button variant="secondary" size="sm" aria-expanded={more} onClick={() => setMore(value => !value)}>More</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
