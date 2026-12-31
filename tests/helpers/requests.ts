import { TIME_CONTEXT_VIEW_PREFIX } from "../../src/scheduler/index.ts";

function extractWireText(item: Record<string, any>): string {
	if (typeof item.content === "string") return item.content;
	if (Array.isArray(item.content)) return item.content.map((c: any) => c.text ?? "").join("");
	return "";
}

function isEphemeralTimeViewItem(item: Record<string, any> | undefined): boolean {
	return Boolean(item && item.role === "user" && extractWireText(item).startsWith(TIME_CONTEXT_VIEW_PREFIX));
}

export function getItems(body: Record<string, any>): any[] {
	return Array.isArray(body.input) ? body.input : [];
}

export function getHeaderText(body: Record<string, any>): string {
	return JSON.stringify(body.instructions ?? "") + JSON.stringify(getItems(body).slice(0, 1));
}

export function getToolNames(body: Record<string, any>): string[] {
	return Array.isArray(body.tools) ? body.tools.map((t: any) => String(t.name)) : [];
}

export function getLastUserText(body: Record<string, any>): string {
	const items = getItems(body);
	for (let i = items.length - 1; i >= 0; i--) {
		const x = items[i];
		if (x.role === "user" && !isEphemeralTimeViewItem(x)) {
			return extractWireText(x);
		}
	}
	return "";
}

export function parseCalcValue(text: string): number {
	const m = text.match(/=\s*(-?\d+(?:\.\d+)?)/) ?? text.match(/(-?\d+(?:\.\d+)?)/);
	if (!m) throw new Error(`Cannot parse calc result: ${text}`);
	return Number(m[1]);
}

export function getUserTexts(body: Record<string, any>): string[] {
	return getItems(body)
		.filter((x) => x.role === "user")
		.map((x) =>
			typeof x.content === "string" ? x.content : (x.content ?? []).map((c: any) => c.text ?? "").join(""),
		);
}

export function isSecretaryReq(body: Record<string, any>): boolean {
	return Array.isArray(body.tools) && body.tools.some((t: any) => t.name === "session_create");
}

// M3 accepts structured results, M5 checks text output from the current user turn.
export function getTurnOutputs(
	body: Record<string, any>,
	stringify: (output: unknown) => string = (value) => String(value ?? ""),
): Array<{ call_id: string; output: string }> {
	const items = getItems(body);
	return items
		.slice(items.findLastIndex((item) => item.role === "user" && !isEphemeralTimeViewItem(item)) + 1)
		.filter((x) => x.type === "function_call_output")
		.map((x) => ({ call_id: String(x.call_id), output: stringify(x.output) }));
}

export function getTurnToolOutputs(body: Record<string, any>) {
	return getTurnOutputs(body, (output) => (typeof output === "string" ? output : JSON.stringify(output)));
}
