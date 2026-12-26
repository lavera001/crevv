/**
 * DarkSelect.tsx — Custom opaque dark dropdown menu backed by a real <select>.
 * Prevents macOS WKWebView from opening the native light-gray/system-blue popup
 * while preserving native form semantics, keyboard navigation, and accessibility.
 */
import {
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export interface DarkSelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface DarkSelectProps {
  id?: string;
  name?: string;
  className?: string;
  style?: CSSProperties;
  value?: string;
  defaultValue?: string;
  options?: ReadonlyArray<DarkSelectOption>;
  children?: ReactNode;
  onChange?: (event: ChangeEvent<HTMLSelectElement>) => void;
  onValueChange?: (value: string) => void;
  disabled?: boolean;
  "aria-label"?: string;
  "data-testid"?: string;
  title?: string;
}

function extractOptionsFromChildren(children: ReactNode): DarkSelectOption[] {
  const out: DarkSelectOption[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    const el = child as ReactElement<{ value?: string | number; children?: ReactNode; disabled?: boolean }>;
    if (el.type === "option") {
      const label = Children.toArray(el.props.children)
        .map((part) => (typeof part === "string" || typeof part === "number" ? String(part) : ""))
        .join("");
      const value = el.props.value !== undefined ? String(el.props.value) : label;
      out.push({ value, label, disabled: Boolean(el.props.disabled) });
    } else if (el.props.children) {
      out.push(...extractOptionsFromChildren(el.props.children));
    }
  });
  return out;
}

export function DarkSelect({
  id,
  name,
  className = "select",
  style,
  value,
  defaultValue,
  options,
  children,
  onChange,
  onValueChange,
  disabled,
  "aria-label": ariaLabel,
  "data-testid": dataTestId,
  title,
}: DarkSelectProps) {
  const listboxId = useId();
  const selectRef = useRef<HTMLSelectElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const isControlled = value !== undefined;
  const [innerValue, setInnerValue] = useState<string>(defaultValue ?? "");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; width: number; maxHeight: number }>({
    top: 0,
    left: 0,
    width: 160,
    maxHeight: 260,
  });

  const resolvedOptions = useMemo<ReadonlyArray<DarkSelectOption>>(
    () => (options ? options : extractOptionsFromChildren(children)),
    [options, children],
  );

  const currentValue = isControlled ? value : innerValue;

  const updateMenuPosition = useCallback(() => {
    const el = selectRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const spaceBelow = Math.max(80, window.innerHeight - rect.bottom - 12);
    const spaceAbove = Math.max(80, rect.top - 12);
    const estimatedHeight = Math.min(260, Math.max(40, resolvedOptions.length * 34 + 8));
    const openUp = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
    const maxHeight = Math.min(260, openUp ? spaceAbove : spaceBelow);
    const width = Math.max(rect.width, 132);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const top = openUp ? Math.max(8, rect.top - Math.min(estimatedHeight, maxHeight) - 4) : rect.bottom + 4;
    setMenuPos({ top, left, width, maxHeight });
  }, [resolvedOptions.length]);

  useLayoutEffect(() => {
    if (!open) return;
    updateMenuPosition();
    const idx = resolvedOptions.findIndex((opt) => opt.value === currentValue);
    setActiveIndex(idx >= 0 ? idx : 0);
  }, [open, updateMenuPosition, resolvedOptions, currentValue]);

  useEffect(() => {
    if (!open) return;
    const onOutsidePointer = (event: globalThis.MouseEvent) => {
      const target = event.target as Node | null;
      if (target && selectRef.current?.contains(target)) return;
      if (target && menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        selectRef.current?.focus();
      }
    };
    const onReposition = () => updateMenuPosition();
    document.addEventListener("mousedown", onOutsidePointer, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      document.removeEventListener("mousedown", onOutsidePointer, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, updateMenuPosition]);

  const commitValue = useCallback(
    (nextValue: string) => {
      if (!isControlled) setInnerValue(nextValue);
      onValueChange?.(nextValue);
      const el = selectRef.current;
      if (el) {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        setter?.call(el, nextValue);
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      setOpen(false);
      selectRef.current?.focus();
    },
    [isControlled, onValueChange],
  );

  const handleSelectChange = (event: ChangeEvent<HTMLSelectElement>) => {
    if (!isControlled) setInnerValue(event.target.value);
    onChange?.(event);
    onValueChange?.(event.target.value);
  };

  const handleMouseDown = (event: MouseEvent<HTMLSelectElement>) => {
    if (disabled) return;
    // Prevent native OS dropdown popup in WKWebView / Chromium / Safari.
    event.preventDefault();
    event.currentTarget.focus();
  };

  const handleClick = (event: MouseEvent<HTMLSelectElement>) => {
    if (disabled) return;
    event.preventDefault();
    setOpen((prev) => !prev);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLSelectElement>) => {
    if (disabled) return;
    if (event.key === "Escape") {
      if (open) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((prev) => {
        if (!resolvedOptions.length) return 0;
        return (prev + delta + resolvedOptions.length) % resolvedOptions.length;
      });
      return;
    }
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
      } else {
        const opt = resolvedOptions[activeIndex];
        if (opt && !opt.disabled) commitValue(opt.value);
      }
    }
  };

  const portalTarget =
    typeof document !== "undefined" ? (selectRef.current?.closest("dialog") ?? document.body) : null;

  const menu =
    open && portalTarget
      ? createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            className="dark-select-menu"
            data-dark-select-menu="true"
            aria-label={ariaLabel}
            style={{
              position: "fixed",
              top: menuPos.top,
              left: menuPos.left,
              minWidth: menuPos.width,
              maxHeight: menuPos.maxHeight,
            }}
          >
            {resolvedOptions.map((opt, idx) => {
              const selected = opt.value === currentValue;
              const active = idx === activeIndex;
              return (
                <button
                  key={`${opt.value}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={opt.disabled}
                  className={`dark-select-option${selected ? " is-selected" : ""}${active ? " is-active" : ""}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!opt.disabled) commitValue(opt.value);
                  }}
                >
                  <span className="dark-select-option-label">{opt.label}</span>
                  {selected ? <span className="dark-select-check" aria-hidden="true">✓</span> : null}
                </button>
              );
            })}
          </div>,
          portalTarget,
        )
      : null;

  return (
    <>
      <select
        ref={selectRef}
        id={id}
        name={name}
        className={`${className} dark-select-native`.trim()}
        style={style}
        value={isControlled ? value : undefined}
        defaultValue={isControlled ? undefined : defaultValue}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
        data-testid={dataTestId}
        data-dark-select="true"
        title={title}
        onChange={handleSelectChange}
        onMouseDown={handleMouseDown}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
      >
        {options
          ? options.map((opt) => (
              <option key={opt.value} value={opt.value} disabled={opt.disabled}>
                {opt.label}
              </option>
            ))
          : children}
      </select>
      {menu}
    </>
  );
}
