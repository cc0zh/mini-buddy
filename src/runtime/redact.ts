import type { AgentMessage } from "../engine/index.ts";
import { formatSafeProviderError } from "../model/index.ts";

const REDACTED = "[REDACTED]";
const SENSITIVE_KEY_RE =
	/^(authorization|proxy-authorization|api[-_]?key|secret|client[-_]?secret|password|passwd|token|access[-_]?token|refresh[-_]?token|id[-_]?token|cookie|set[-_]?cookie|private[-_]?key|x-api-key)$/i;

const SECRET_TEXT_PATTERNS: readonly RegExp[] = [
	/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
	/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
	/\b(sk-[A-Za-z0-9_-]{12,})\b/g,
	/\b(github_pat_[A-Za-z0-9_]{20,})\b/g,
	/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g,
	/\b(xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
	/\b(AIza[A-Za-z0-9_-]{20,})\b/g,
	/\b(AKIA[0-9A-Z]{16})\b/g,
	/\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
	/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
	/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
	/(bot|\b)(\d{6,}:[A-Za-z0-9_-]{20,})\b/g,
	/((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*["']?)[^\s"',;}{]+/gi,
];

export interface Redactor {
	text(input: string, maxChars?: number): string;
	value(input: unknown, maxChars?: number, maxDepth?: number): unknown;
	safeError(raw: unknown, authSource?: string): string;
	sanitizeMessage(message: AgentMessage, authSource?: string): AgentMessage;
	addSecrets(secrets: readonly string[]): void;
}

export function createRedactor(explicitSecrets: readonly string[] = []): Redactor {
	const secretSet = new Set<string>();
	let secrets: string[] = [];

	const addSecrets = (nextSecrets: readonly string[]): void => {
		let changed = false;
		for (const raw of nextSecrets) {
			const trimmed = raw.trim();
			if (trimmed.length >= 6 && !secretSet.has(trimmed)) {
				secretSet.add(trimmed);
				changed = true;
			}
		}
		if (changed) {
			secrets = Array.from(secretSet).sort((a, b) => b.length - a.length);
		}
	};
	addSecrets(explicitSecrets);

	const scrubText = (input: string, maxChars?: number): string => {
		let out = input;
		for (const secret of secrets) {
			if (out.includes(secret)) {
				out = out.split(secret).join(REDACTED);
			}
		}
		out = out.replace(SECRET_TEXT_PATTERNS[0], `Bearer ${REDACTED}`);
		out = out.replace(SECRET_TEXT_PATTERNS[1], `Basic ${REDACTED}`);
		out = out.replace(SECRET_TEXT_PATTERNS[2], REDACTED);
		out = out.replace(SECRET_TEXT_PATTERNS[3], REDACTED);
		out = out.replace(SECRET_TEXT_PATTERNS[4], REDACTED);
		out = out.replace(SECRET_TEXT_PATTERNS[5], REDACTED);
		out = out.replace(SECRET_TEXT_PATTERNS[6], REDACTED);
		out = out.replace(SECRET_TEXT_PATTERNS[7], REDACTED);
		out = out.replace(SECRET_TEXT_PATTERNS[8], REDACTED);
		out = out.replace(SECRET_TEXT_PATTERNS[9], REDACTED);
		out = out.replace(SECRET_TEXT_PATTERNS[10], `$1${REDACTED}@`);
		out = out.replace(SECRET_TEXT_PATTERNS[11], `$1${REDACTED}`);
		out = out.replace(SECRET_TEXT_PATTERNS[12], `$1${REDACTED}`);
		if (maxChars !== undefined && out.length > maxChars) {
			return `${out.slice(0, maxChars)}…[truncated:${out.length - maxChars}chars]`;
		}
		return out;
	};

	const scrubValue = (input: unknown, maxChars = 2_048, maxDepth = 6): unknown => {
		const seen = new WeakSet<object>();
		const walk = (val: unknown, depth: number): unknown => {
			if (val === null || val === undefined) return val;
			if (typeof val === "string") return scrubText(val, maxChars);
			if (typeof val === "number" || typeof val === "boolean") return val;
			if (typeof val === "bigint") return val.toString();
			if (typeof val !== "object") return scrubText(String(val), maxChars);
			if (seen.has(val as object)) return "[Circular]";
			if (depth >= maxDepth) return "[MaxDepth]";
			seen.add(val as object);
			if (Array.isArray(val)) return val.slice(0, 64).map((item) => walk(item, depth + 1));
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(val as Record<string, unknown>).slice(0, 64)) {
				out[k] = SENSITIVE_KEY_RE.test(k) ? REDACTED : walk(v, depth + 1);
			}
			return out;
		};
		return walk(input, 0);
	};

	const safeError = (raw: unknown, authSource?: string): string => {
		const msg = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : String(raw ?? "");
		return formatSafeProviderError(scrubText(msg), authSource);
	};

	const sanitizeMessage = (message: AgentMessage, authSource?: string): AgentMessage => {
		if (message.role === "assistant") {
			const hasErr = message.stopReason === "error" || message.errorMessage !== undefined;
			const safeErr = hasErr
				? message.stopReason === "aborted"
					? "Request aborted"
					: safeError(message.errorMessage ?? "", authSource)
				: undefined;
			const content = message.content.map((block) => {
				if (block.type === "text") return { ...block, text: scrubText(block.text) };
				if (block.type === "thinking") return { ...block, thinking: scrubText(block.thinking) };
				if (block.type === "toolCall") {
					return { ...block, arguments: scrubValue(block.arguments, 16_384, 12) as Record<string, any> };
				}
				return block;
			});
			const out = { ...message, content, ...(safeErr !== undefined ? { errorMessage: safeErr } : {}) };
			if (safeErr === undefined && "errorMessage" in out) delete out.errorMessage;
			return out;
		}
		if (message.role === "toolResult") {
			return {
				...message,
				content: message.content.map((b) => (b.type === "text" ? { ...b, text: scrubText(b.text, 64_000) } : b)),
				details: scrubValue(message.details, 4_096, 8) as any,
			};
		}
		if (message.role === "user") {
			return {
				...message,
				content:
					typeof message.content === "string"
						? scrubText(message.content, 64_000)
						: message.content.map((b) => (b.type === "text" ? { ...b, text: scrubText(b.text, 64_000) } : b)),
			};
		}
		if (message.role === "system") {
			return {
				...message,
				content: typeof message.content === "string" ? scrubText(message.content, 64_000) : message.content,
			};
		}
		return scrubValue(message, 16_384, 12) as AgentMessage;
	};

	return { text: scrubText, value: scrubValue, safeError, sanitizeMessage, addSecrets };
}
