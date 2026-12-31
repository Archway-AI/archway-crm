'use client';

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search } from 'lucide-react';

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
  triggerLabel?: string;
  prefix?: string;
  placeholder?: string;
  ariaLabel?: string;
  id?: string;
  disabled?: boolean;
  size?: 'md' | 'sm' | 'xs';
  variant?: 'default' | 'subtle' | 'pill';
  align?: 'left' | 'right';
  searchable?: boolean;
  searchPlaceholder?: string;
  onSearchChange?: (query: string) => void;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  stopPropagation?: boolean;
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
const MAX_MENU_HEIGHT = 288;

export function CrmSelect({
  value,
  onChange,
  options,
  triggerLabel,
  prefix,
  placeholder = 'Select...',
  ariaLabel,
  id,
  disabled = false,
  size = 'md',
  variant = 'default',
  align = 'left',
  searchable,
  searchPlaceholder = 'Filter options...',
  onSearchChange,
  defaultOpen = false,
  onOpenChange,
  stopPropagation = false,
  mono = false,
  className,
  style,
}: CrmSelectProps) {
  const generatedId = useId();
  const listboxId = `${generatedId}-listbox`;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const onSearchChangeRef = useRef(onSearchChange);
  onSearchChangeRef.current = onSearchChange;

  const [open, setOpenState] = useState(defaultOpen && !disabled);
  const [coords, setCoords] = useState<MenuCoords | null>(null);
  const [activeIndex, setActiveIndex] = useState<number>(-1);
  const [query, setQuery] = useState('');

  const showSearch = searchable ?? options.length >= 10;

  const setOpen = useCallback((next: boolean) => {
    setOpenState((prev) => {
      if (prev === next) return prev;
      onOpenChangeRef.current?.(next);
      return next;
    });
    if (!next) {
      setQuery('');
      onSearchChangeRef.current?.('');
    }
  }, []);

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q) ||
        (opt.hint && opt.hint.toLowerCase().includes(q)),
    );
  }, [options, query]);

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value],
  );

  const updateCoords = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const spaceBelow = vh - rect.bottom - VIEWPORT_MARGIN - MENU_GAP;
    const spaceAbove = rect.top - VIEWPORT_MARGIN - MENU_GAP;
    const searchExtra = showSearch ? 42 : 0;
    const desiredHeight = Math.min(MAX_MENU_HEIGHT, Math.max(44, filteredOptions.length * 34 + 12 + searchExtra));
    const flipped = spaceBelow < Math.min(desiredHeight, 160) && spaceAbove > spaceBelow;
    const avail = flipped ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(120, Math.min(MAX_MENU_HEIGHT, avail));
    const minW = size === 'xs' ? 156 : 176;
    const width = Math.min(Math.max(rect.width, minW), vw - VIEWPORT_MARGIN * 2);
    const rawLeft = align === 'right' ? rect.right - width : rect.left;
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rawLeft, vw - width - VIEWPORT_MARGIN));
    const top = flipped
      ? Math.max(VIEWPORT_MARGIN, rect.top - Math.min(desiredHeight, maxHeight) - MENU_GAP)
      : rect.bottom + MENU_GAP;
    setCoords({ top, left, width, maxHeight, flipped });
  }, [align, filteredOptions.length, showSearch, size]);

  useLayoutEffect(() => {
    if (!open) return;
    updateCoords();
    const raf = window.requestAnimationFrame(() => {
      const menu = menuRef.current;
      const trigger = triggerRef.current;
      if (showSearch) searchRef.current?.focus();
      if (!menu || !trigger) return;
      const rect = trigger.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const vh = window.innerHeight;
      if (
        rect.bottom + MENU_GAP + menuRect.height > vh - VIEWPORT_MARGIN &&
        rect.top - MENU_GAP - menuRect.height >= VIEWPORT_MARGIN
      ) {
        setCoords((prev) =>
          prev
            ? { ...prev, top: Math.max(VIEWPORT_MARGIN, rect.top - menuRect.height - MENU_GAP), flipped: true }
            : prev,
        );
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, showSearch, updateCoords]);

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
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onScrollOrResize = () => updateCoords();
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open, setOpen, updateCoords]);

  const findNextEnabled = (list: readonly CrmSelectOption[], start: number, delta: 1 | -1): number => {
    if (list.length === 0) return -1;
    let idx = start;
    for (let i = 0; i < list.length; i++) {
      idx = (idx + delta + list.length) % list.length;
      if (!list[idx]?.disabled) return idx;
    }
    return -1;
  };

  const openMenu = () => {
    if (disabled) return;
    const selIdx = options.findIndex((o) => o.value === value && !o.disabled);
    setActiveIndex(selIdx >= 0 ? selIdx : findNextEnabled(options, -1, 1));
    setOpen(true);
  };

  const selectOption = (opt: CrmSelectOption | undefined) => {
    if (!opt || opt.disabled) return;
    onChange(opt.value);
    setOpen(false);
    triggerRef.current?.focus();
  };

  const handleListKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (disabled) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        openMenu();
      } else {
        setActiveIndex((cur) =>
          findNextEnabled(
            filteredOptions,
            cur < 0 ? 0 : cur,
            e.key === 'ArrowDown' ? 1 : -1,
          ),
        );
      }
    } else if (e.key === 'Home' && open) {
      e.preventDefault();
      setActiveIndex(findNextEnabled(filteredOptions, -1, 1));
    } else if (e.key === 'End' && open) {
      e.preventDefault();
      setActiveIndex(findNextEnabled(filteredOptions, 0, -1));
    } else if (e.key === 'Enter' && open) {
      e.preventDefault();
      if (activeIndex >= 0 && filteredOptions[activeIndex]) {
        selectOption(filteredOptions[activeIndex]);
      } else if (filteredOptions.length === 1) {
        selectOption(filteredOptions[0]);
      } else {
        setOpen(false);
      }
    } else if (e.key === ' ' && open && e.currentTarget.tagName !== 'INPUT') {
      e.preventDefault();
      if (activeIndex >= 0 && filteredOptions[activeIndex]) {
        selectOption(filteredOptions[activeIndex]);
      }
    } else if (e.key === 'Tab' && open) {
      setOpen(false);
    }
  };

  const handleTriggerClick = (e: ReactMouseEvent<HTMLButtonElement>) => {
    if (stopPropagation) e.stopPropagation();
    if (open) setOpen(false);
    else openMenu();
  };

  const triggerClasses = [
    'crm-cselect-trigger',
    size === 'sm' ? 'crm-cselect-sm' : size === 'xs' ? 'crm-cselect-xs' : '',
    variant === 'subtle' ? 'crm-cselect-subtle' : variant === 'pill' ? 'crm-cselect-pill' : '',
    mono ? 'crm-mono' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  const chevronSize = size === 'xs' ? 12 : size === 'sm' ? 13 : 14;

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
        data-value={value}
        disabled={disabled}
        className={triggerClasses}
        style={style}
        onClick={handleTriggerClick}
        onMouseDown={stopPropagation ? (e) => e.stopPropagation() : undefined}
        onPointerDown={stopPropagation ? (e) => e.stopPropagation() : undefined}
        onKeyDown={handleListKeyDown}
      >
        {prefix && <span className="crm-select-prefix">{prefix}</span>}
        <span className={`crm-cselect-value ${selectedOption ? '' : 'crm-cselect-placeholder'}`}>
          {selectedOption ? triggerLabel ?? selectedOption.label : placeholder}
        </span>
        <ChevronDown size={chevronSize} className="crm-cselect-chevron" aria-hidden="true" />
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
            onMouseDown={(e) => {
              if (stopPropagation) e.stopPropagation();
            }}
            onClick={(e) => {
              if (stopPropagation) e.stopPropagation();
            }}
          >
            {showSearch && (
              <div className="crm-cselect-search-wrap">
                <Search size={12} className="crm-cselect-search-icon" aria-hidden="true" />
                <input
                  ref={searchRef}
                  type="text"
                  className="crm-cselect-search-input"
                  placeholder={searchPlaceholder}
                  aria-label="Filter options"
                  value={query}
                  onChange={(e) => {
                    const nextQuery = e.target.value;
                    setQuery(nextQuery);
                    setActiveIndex(0);
                    onSearchChangeRef.current?.(nextQuery);
                  }}
                  onKeyDown={handleListKeyDown}
                />
              </div>
            )}
            <div className="crm-cselect-options">
              {filteredOptions.length === 0 ? (
                <div className="crm-cselect-empty">No matching options</div>
              ) : (
                filteredOptions.map((opt, idx) => {
                  const isSelected = opt.value === value;
                  const isActive = idx === activeIndex;
                  return (
                    <button
                      key={`${opt.value}-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={opt.disabled}
                      data-selected={isSelected ? 'true' : undefined}
                      data-active={isActive ? 'true' : undefined}
                      className="crm-cselect-option"
                      onMouseEnter={() => setActiveIndex(idx)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => selectOption(opt)}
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
                })
              )}
            </div>
          </div>,
          triggerRef.current?.closest('.aui-side-panel[aria-modal="true"]') ?? document.body,
        )}
    </>
  );
}
