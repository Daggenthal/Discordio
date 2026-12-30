import { useRef, useState } from "react";

// Makes custom <Focusable> elements work seamlessly across controller
// (onActivate / onGamepadFocus), mouse (single click / hover / right-click),
// and keyboard (Tab / Enter / Space) without double-firing when Steam emits
// both onClick and onActivate on an already-focused element.
export function useInteractive(
  onTrigger?: () => void,
  opts?: {
    onContext?: () => void;
    onFocusChange?: (focused: boolean) => void;
    onHoverChange?: (hovered: boolean) => void;
  },
) {
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const lastFired = useRef(0);

  const trigger = () => {
    if (!onTrigger) return;
    const now = Date.now();
    if (now - lastFired.current < 180) return;
    lastFired.current = now;
    onTrigger();
  };

  const setF = (v: boolean) => {
    setFocused(v);
    opts?.onFocusChange?.(v);
  };
  const setH = (v: boolean) => {
    setHovered(v);
    opts?.onHoverChange?.(v);
  };

  const props: Record<string, any> = {
    tabIndex: 0,
    onActivate: trigger,
    onClick: (e: any) => {
      e?.stopPropagation?.();
      trigger();
    },
    onKeyDown: (e: any) => {
      if (e?.key === "Enter" || e?.key === " ") {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        trigger();
      }
    },
    onFocus: () => setF(true),
    onBlur: () => setF(false),
    onGamepadFocus: () => setF(true),
    onGamepadBlur: () => setF(false),
    onMouseEnter: () => setH(true),
    onMouseLeave: () => setH(false),
  };

  if (opts?.onContext) {
    props.onContextMenu = (e: any) => {
      e?.preventDefault?.();
      e?.stopPropagation?.();
      opts.onContext?.();
    };
  }

  return { focused, hovered, highlighted: focused || hovered, props };
}

// Mirrors a controller Options button handler onto mouse right-click.
export function rightClickProps(fn: () => void): Record<string, any> {
  return {
    onContextMenu: (e: any) => {
      e?.preventDefault?.();
      e?.stopPropagation?.();
      fn();
    },
  };
}

// Steam's DialogButton keeps DOM :focus and .gpfocus (white highlight) after a
// mouse click until focus moves elsewhere. Call this after mouse-triggered
// toggle clicks so closed buttons don't stay lit up as if still selected.
export function clearMouseFocus(target?: EventTarget | null) {
  const el = (target instanceof HTMLElement ? target : null) || (document.activeElement as HTMLElement | null);
  if (!el) return;
  const clear = () => {
    try {
      el.blur?.();
      el.classList?.remove("gpfocus", "gpfocuswithin");
      const active = document.activeElement as HTMLElement | null;
      if (active && (active === el || el.contains(active))) {
        active.blur?.();
        active.classList?.remove("gpfocus", "gpfocuswithin");
      }
    } catch (_) {}
  };
  clear();
  setTimeout(clear, 0);
  setTimeout(clear, 40);
  setTimeout(clear, 120);
}
