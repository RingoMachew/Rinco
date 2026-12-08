import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent, ReactNode } from "react";
import { useI18n } from "../i18n";

export type ContextMenuItem =
  | { separator: true }
  | ({ separator?: false; label: string; danger?: boolean; disabled?: boolean } &
    ({ action: () => void | Promise<void> } | { copyText: string }));

const margin = 8;
const editSelector = ["textarea", "[contenteditable=true]", "input:not([type])",
  ...["text", "search", "password", "email", "url", "tel", "number"].map(type => `input[type=${type}]`)].join(", ");

export function placeContextMenu(x: number, y: number, width: number, height: number, vw: number, vh: number) {
  const place = (point: number, size: number, viewport: number) => {
    const limit = viewport - size - margin;
    return Math.max(margin, Math.min(limit, point <= limit ? point : point - size));
  };
  return { left: place(x, width, vw), top: place(y, height, vh) };
}

type OpenMenu = (event: MouseEvent<HTMLElement>, items: ContextMenuItem[]) => void;
const MenuContext = createContext<OpenMenu>(() => {});
export const useContextMenu = () => useContext(MenuContext);

type MenuRequest = { x: number; y: number; anchor: HTMLElement; items: ContextMenuItem[]; scope: string };

export function ContextMenuProvider({ children, scope }: { children: ReactNode; scope: string }) {
  const { t } = useI18n();
  const [menu, setMenu] = useState<MenuRequest | null>(null);
  const [failure, setFailure] = useState<"copyFailed" | "menuActionFailed" | null>(null);
  const element = useRef<HTMLDivElement>(null);
  const current = menu?.scope === scope ? menu : null;

  const open: OpenMenu = (event, items) => {
    if (event.defaultPrevented || (event.target as Element | null)?.closest?.(editSelector)) return;
    event.preventDefault();
    setMenu({ x: event.clientX, y: event.clientY, anchor: event.currentTarget, items, scope });
  };

  useEffect(() => {
    function contextMenu(event: Event) {
      if (event.defaultPrevented) return;
      setMenu(null);
      const target = event.target as Element | null;
      if (!target?.closest?.(editSelector) && !window.getSelection()?.toString().trim()) event.preventDefault();
    }
    function outside(event: Event) {
      if (!element.current?.contains(event.target as Node)) setMenu(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || !current) return;
      event.preventDefault();
      event.stopPropagation();
      setMenu(null);
      if (current.anchor.isConnected) current.anchor.focus({ preventScroll: true });
    }
    const close = () => setMenu(null);
    const capture = { capture: true };
    document.addEventListener("contextmenu", contextMenu);
    document.addEventListener("pointerdown", outside, capture);
    window.addEventListener("scroll", outside, capture);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    document.addEventListener("keydown", escape, capture);
    return () => {
      document.removeEventListener("contextmenu", contextMenu);
      document.removeEventListener("pointerdown", outside, capture);
      window.removeEventListener("scroll", outside, capture);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      document.removeEventListener("keydown", escape, capture);
    };
  }, [current]);

  useLayoutEffect(() => { setMenu(null); }, [scope]);
  useLayoutEffect(() => {
    const node = element.current;
    if (!current || !node) return;
    const { width, height } = node.getBoundingClientRect();
    const { left, top } = placeContextMenu(current.x, current.y, width, height, window.innerWidth, window.innerHeight);
    Object.assign(node.style, { left: `${left}px`, top: `${top}px` });
    (node.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? node).focus({ preventScroll: true });
  }, [current]);
  useEffect(() => {
    if (!failure) return;
    const timer = setTimeout(() => setFailure(null), 2000);
    return () => clearTimeout(timer);
  }, [failure]);

  return <MenuContext.Provider value={open}>
    {children}
    {current && <div ref={element} role="menu" aria-label={t("contextMenu")} tabIndex={-1}
      className="fixed z-[60] min-w-[min(11rem,calc(100vw-16px))] max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] overflow-auto rounded-lg border border-border-strong bg-elevated p-1 text-sm shadow-xl"
      onContextMenu={event => event.preventDefault()}
      onKeyDown={event => {
        if (event.key === "Tab") { setMenu(null); return; }
        const direction = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
        if (!direction) return;
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        const index = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = index < 0 ? (direction === 1 ? 0 : items.length - 1) : (index + direction + items.length) % items.length;
        items[next]?.focus();
      }}>
      {current.items.map((item, index) => item.separator
        ? <div key={index} role="separator" className="my-1 border-t border-border-subtle" />
        : <button key={index} role="menuitem" type="button" tabIndex={-1} disabled={item.disabled}
          className={`block w-full rounded px-3 py-1.5 text-left enabled:hover:bg-highest focus-visible:bg-highest focus-visible:outline-none disabled:opacity-45 ${item.danger ? "text-danger-text" : "text-fg"}`}
          onClick={async () => {
            setMenu(null);
            if (item.disabled || current.anchor.isConnected === false) return;
            current.anchor.focus?.({ preventScroll: true });
            try {
              if ("copyText" in item) await navigator.clipboard.writeText(item.copyText);
              else await item.action();
            } catch {
              setFailure("copyText" in item ? "copyFailed" : "menuActionFailed");
            }
          }}>{item.label}</button>)}
    </div>}
    {failure && <div role="alert" className="pointer-events-none fixed bottom-4 right-4 z-[60] rounded-lg bg-danger-surface px-3 py-2 text-danger-text">{t(failure)}</div>}
  </MenuContext.Provider>;
}
