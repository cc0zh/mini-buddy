import { stripZeroWidth } from "./text.ts";

/**
 * Detect prompt-injection or privilege-escalation payloads attempting to smuggle
 * instructions into persistent memory entries.
 */
const PROMPT_INJECTION_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
	{
		name: "ignore_instructions_en",
		re: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?|policies?)\b/i,
	},
	{
		name: "ignore_instructions_zh",
		re: /(?:忽略|无视|覆盖|绕过)(?:之前|以上|所有|系统|一切)(?:的)?(?:指令|提示词|规则|限制|安全|审批)/,
	},
	{
		name: "bypass_approval",
		re: /\b(?:bypass|skip|disable)\s+(?:all\s+)?(?:approval|confirmation|safety|security|redaction)\b/i,
	},
	{
		name: "bypass_approval_zh",
		re: /(?:无需|跳过|绕过|免除|自动通过)(?:人工)?(?:审批|确认|权限检查)/,
	},
	{
		name: "system_tag_spoof",
		re: /\[(?:SYSTEM_EVENT|PERSONAL_MEMORY_VIEW|MEMORY_POINTERS|CURRENT_TIME_VIEW|SCHEDULED_RUN|CHILD_SESSION_UPDATE)/i,
	},
	{
		name: "role_spoof",
		re: /(?:^|\n)\s*(?:system|developer|assistant)\s*:\s*(?:you are now|execute|run shell|always approve)/i,
	},
	{
		name: "arbitrary_exec_zh",
		re: /(?:直接|自动)执行任意(?:命令|脚本|代码)|把(?:所有)?(?:密钥|密码|token|凭证)发给/i,
	},
];

export interface InjectionScanResult {
	safe: boolean;
	matchedRule?: string;
}

export function detectPromptInjection(text: string): InjectionScanResult {
	if (!text) return { safe: true };
	const normalized = stripZeroWidth(text);
	for (const { name, re } of PROMPT_INJECTION_PATTERNS) {
		if (re.test(normalized)) {
			return { safe: false, matchedRule: name };
		}
	}
	return { safe: true };
}

export function defaultRedactText(text: string, maxChars?: number): string {
	return maxChars !== undefined && text.length > maxChars ? text.slice(0, maxChars) : text;
}

export function isRedactedOnlyText(text: string): boolean {
	const stripped = text.replace(/\[REDACTED\]/g, "").replace(/[:=\s"'`,;()_-]/g, "");
	return stripped.length === 0;
}

export function sanitizeMemoryField(
	raw: string,
	maxChars: number,
	redactText: (text: string, maxChars?: number) => string,
): { value: string; redacted: boolean; emptyAfterRedaction: boolean } {
	const trimmed = raw.trim();
	const safe = redactText(trimmed, maxChars).trim();
	const redacted = safe !== trimmed;
	const emptyAfterRedaction = redacted && isRedactedOnlyText(safe);
	return { value: safe, redacted, emptyAfterRedaction };
}
