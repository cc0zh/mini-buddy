import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App.tsx";
import "./styles/tokens.css";
import "./styles/globals.css";
import "./styles/base.css";
import "./styles/shell.css";
import "./styles/chat.css";
import "./styles/side-panel.css";
import "./styles/pages.css";
import "./styles/dialogs.css";

// Quiet scrollbars: reveal thin thumbs only while actively scrolling.
if (typeof document !== "undefined") {
	const timers = new WeakMap<Element, number>();
	document.addEventListener(
		"scroll",
		(ev) => {
			const target = ev.target;
			if (!(target instanceof Element)) return;
			target.setAttribute("data-scrolling", "true");
			const prev = timers.get(target);
			if (prev !== undefined) window.clearTimeout(prev);
			timers.set(
				target,
				window.setTimeout(() => {
					target.removeAttribute("data-scrolling");
					timers.delete(target);
				}, 720),
			);
		},
		{ capture: true, passive: true },
	);
}

const rootEl = document.getElementById("root");
if (rootEl) {
	createRoot(rootEl).render(
		<StrictMode>
			<App />
		</StrictMode>,
	);
}
