import { type RefObject, useEffect, useRef } from "react";

/**
 * Global stack tracking active overlays so Escape closes ONLY the topmost layer.
 */
const activeOverlayStack: symbol[] = [];

const FOCUSABLE_SELECTOR = [
	"a[href]",
	"button:not([disabled])",
	"input:not([disabled])",
	"select:not([disabled])",
	"textarea:not([disabled])",
	'[tabindex]:not([tabindex="-1"])',
].join(", ");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
	const list = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
	return list.filter((el) => {
		if (el.getAttribute("aria-hidden") === "true") return false;
		if (el.tabIndex < 0) return false;
		const style = window.getComputedStyle(el);
		if (style.display === "none" || style.visibility === "hidden") return false;
		return el.getClientRects().length > 0;
	});
}

export interface UseOverlayFocusOptions {
	active: boolean;
	containerRef: RefObject<HTMLElement | null>;
	onClose: () => void;
	/** True for modal dialogs (traps Tab/Shift+Tab inside). False for non-modal side drawers. */
	trapFocus?: boolean;
	/** Optional element to receive initial focus when opening. */
	initialFocusRef?: RefObject<HTMLElement | null>;
	/** Optional safe fallback focus target when the saved trigger disappeared or is disabled. */
	fallbackFocusRef?: RefObject<HTMLElement | null>;
	/** Set false when closing should be temporarily blocked (e.g., mid-submit). */
	closeOnEscape?: boolean;
}

export function useOverlayFocus({
	active,
	containerRef,
	onClose,
	trapFocus = true,
	initialFocusRef,
	fallbackFocusRef,
	closeOnEscape = true,
}: UseOverlayFocusOptions): void {
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;
	const closeOnEscapeRef = useRef(closeOnEscape);
	closeOnEscapeRef.current = closeOnEscape;
	const fallbackRef = useRef(fallbackFocusRef);
	fallbackRef.current = fallbackFocusRef;

	useEffect(() => {
		if (!active) return;
		const token = Symbol("overlay");
		activeOverlayStack.push(token);
		const savedTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;

		const focusInitial = () => {
			const container = containerRef.current;
			if (!container) return;
			if (initialFocusRef?.current) {
				initialFocusRef.current.focus();
				return;
			}
			const focusables = getFocusableElements(container);
			if (focusables.length > 0) {
				focusables[0].focus();
			} else {
				container.focus();
			}
		};

		const rafId = window.requestAnimationFrame(focusInitial);

		const onKeyDown = (e: KeyboardEvent) => {
			if (activeOverlayStack[activeOverlayStack.length - 1] !== token) return;
			if (e.key === "Escape" && closeOnEscapeRef.current) {
				e.preventDefault();
				e.stopPropagation();
				onCloseRef.current();
				return;
			}
			if (!trapFocus || e.key !== "Tab") return;
			const container = containerRef.current;
			if (!container) return;
			const focusables = getFocusableElements(container);
			if (focusables.length === 0) {
				e.preventDefault();
				container.focus();
				return;
			}
			const first = focusables[0];
			const last = focusables[focusables.length - 1];
			const current = document.activeElement;
			if (e.shiftKey) {
				if (current === first || !container.contains(current)) {
					e.preventDefault();
					last.focus();
				}
			} else {
				if (current === last || !container.contains(current)) {
					e.preventDefault();
					first.focus();
				}
			}
		};

		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			window.cancelAnimationFrame(rafId);
			window.removeEventListener("keydown", onKeyDown, true);
			const idx = activeOverlayStack.lastIndexOf(token);
			if (idx >= 0) activeOverlayStack.splice(idx, 1);

			// Restore focus cleanly: if non-modal and user intentionally moved focus elsewhere, don't steal it.
			const cur = document.activeElement;
			const insideClosing = containerRef.current?.contains(cur) ?? false;
			const lostToBody = cur === null || cur === document.body;
			if (trapFocus || insideClosing || lostToBody) {
				window.requestAnimationFrame(() => {
					// For non-modal drawers, re-check inside rAF so an explicit focus jump
					// (e.g. "去处理" focusing a DecisionCard) is never stolen back to the trigger.
					if (!trapFocus && document.activeElement && document.activeElement !== document.body) {
						return;
					}
					if (
						savedTrigger?.isConnected &&
						savedTrigger !== document.body &&
						!(savedTrigger as HTMLButtonElement).disabled
					) {
						savedTrigger.focus();
						return;
					}
					const fb = fallbackRef.current?.current;
					if (fb?.isConnected) {
						fb.focus();
					}
				});
			}
		};
	}, [active, containerRef, trapFocus, initialFocusRef]);
}
