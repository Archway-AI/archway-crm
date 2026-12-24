'use client';

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';

export interface CrmSelectOption {
  value: string;
  label: string;
  hint?: string;
  disabled?: boolean;
}

export interface CrmSelectProps {
  value: string;
  onChange: (value: string) => void;
  options: readonly CrmSelectOption[];
  placeholder?: string;
  ariaLabel?: string;
  id?: string;
  disabled?: boolean;
  size?: 'md' | 'sm';
  mono?: boolean;
  className?: string;
  style?: CSSProperties;
}

interface MenuCoords {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  flipped: boolean;
}

const VIEWPORT_MARGIN = 10;
const MENU_GAP = 5;
const MAX_MENU_HEIGHT = 280;

export function CrmSelect({
  value,
  onChange,
  options,
  placeholder = 'Select...',
  ariaLabel,
  id,
  disabled = false,
  size = 'md',
  mono = false,
  className,
  style,
}: CrmSelectProps) {
  const generatedId = useId();
  const listboxId = `${generatedId}-listbox`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const [activeIndex, setActiveIndex] = useState<number>(-1);

  const selectedIndex = options.findIndex((opt) => opt.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : null;

  const updateCoords = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const spaceBelow = vh - rect.bottom - VIEWPORT_MARGIN - MENU_GAP;
    const spaceAbove = rect.top - VIEWPORT_MARGIN - MENU_GAP;
    const desiredHeight = Math.min(MAX_MENU_HEIGHT, Math.max(44, options.length * 36 + 12));
    const flipped = spaceBelow < Math.min(desiredHeight, 160) && spaceAbove > spaceBelow;
    const avail = flipped ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(110, Math.min(MAX_MENU_HEIGHT, avail));
    const width = Math.min(Math.max(rect.width, 168), vw - VIEWPORT_MARGIN * 2);
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, vw - width - VIEWPORT_MARGIN));
    const top = flipped ? Math.max(VIEWPORT_MARGIN, rect.top - Math.min(desiredHeight, maxHeight) - MENU_GAP) : rect.bottom + MENU_GAP;
    setCoords({ top, left, width, maxHeight, flipped });
  }, [options.length]);

  useLayoutEffect(() => {
    if (!open) return;
    updateCoords();
    const raf = window.requestAnimationFrame(() => {
      const menu = menuRef.current;
      const trigger = triggerRef.current;
      if (!menu || !trigger) return;
      const rect = trigger.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const vh = window.innerHeight;
      if (rect.bottom + MENU_GAP + menuRect.height > vh - VIEWPORT_MARGIN && rect.top - MENU_GAP - menuRect.height >= VIEWPORT_MARGIN) {
        setCoords((prev) =>
          prev
            ? { ...prev, top: Math.max(VIEWPORT_MARGIN, rect.top - menuRect.height - MENU_GAP), flipped: true }
            : prev,
        );
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, updateCoords]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onScrollOrResize = () => updateCoords();
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open, updateCoords]);

  const findNextEnabled = (start: number, delta: 1 | -1): number => {
    if (options.length === 0) return -1;
    let idx = start;
    for (let i = 0; i < options.length; i++) {
      idx = (idx + delta + options.length) % options.length;
      if (!options[idx]?.disabled) return idx;
    }
    return -1;
  };

  const openMenu = () => {
    if (disabled) return;
    const initial = selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : findNextEnabled(-1, 1);
    setActiveIndex(initial);
    setOpen(true);
  };

  const selectIndex = (idx: number) => {
    const opt = options[idx];
    if (!opt || opt.disabled) return;
    onChange(opt.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        openMenu();
      } else {
        setActiveIndex((cur) => findNextEnabled(cur < 0 ? (selectedIndex >= 0 ? selectedIndex : 0) : cur, e.key === 'ArrowDown' ? 1 : -1));
      }
    } else if (e.key === 'Home' && open) {
      e.preventDefault();
      setActiveIndex(findNextEnabled(-1, 1));
    } else if (e.key === 'End' && open) {
      e.preventDefault();
      setActiveIndex(findNextEnabled(0, -1));
    } else if ((e.key === 'Enter' || e.key === ' ') && open) {
      e.preventDefault();
      if (activeIndex >= 0) selectIndex(activeIndex);
      else setOpen(false);
    } else if (e.key === 'Tab' && open) {
      setOpen(false);
    }
  };

  const triggerClasses = [
    'crm-cselect-trigger',
    size === 'sm' ? 'crm-cselect-sm' : '',
    mono ? 'crm-mono' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        data-open={open ? 'true' : undefined}
        disabled={disabled}
        className={triggerClasses}
        style={style}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className={`crm-cselect-value ${selectedOption ? '' : 'crm-cselect-placeholder'}`}>
          {selectedOption ? selectedOption.label : placeholder}
        </span>
        <ChevronDown size={size === 'sm' ? 13 : 14} className="crm-cselect-chevron" aria-hidden="true" />
      </button>

      {open &&
        coords &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            className={`crm-cselect-menu ${mono ? 'crm-mono' : ''}`}
            style={{
              top: coords.top,
              left: coords.left,
              width: coords.width,
              maxHeight: coords.maxHeight,
            }}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isActive = idx === activeIndex;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={opt.disabled}
                  data-selected={isSelected ? 'true' : undefined}
                  data-active={isActive ? 'true' : undefined}
                  className="crm-cselect-option"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => selectIndex(idx)}
                >
                  <span className="crm-cselect-option-body">
                    <span className="crm-cselect-option-label">{opt.label}</span>
                    {opt.hint && <span className="crm-cselect-option-hint">{opt.hint}</span>}
                  </span>
                  <span className="crm-cselect-option-check" aria-hidden="true">
                    {isSelected ? <Check size={13} /> : null}
                  </span>
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}
