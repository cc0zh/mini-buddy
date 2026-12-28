import { bool, int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { AgentToolResult } from "../engine/index.ts";
import { getToolExecutionContext, type RuntimeToolSpec } from "../runtime/index.ts";
import { hasSubstantiveEvidenceOverlap, hasSubstantiveTargetContent, resolveMemoryEvidence } from "./evidence.ts";
import { clipCodePoints, getEffectiveMemoryText } from "./text.ts";
import type { MemoryToolOptions, MemoryUserEvidence } from "./types.ts";

function jsonResult<T>(data: T, isError = false): AgentToolResult<T> {
	return {
		content: [{ type: "text", text: JSON.stringify(data) }],
		details: data,
		...(isError ? { isError: true } : {}),
	};
}

function checkWriteEvidence(
	options: MemoryToolOptions,
	action: "write" | "delete",
	userQuote: string,
): { ok: true; evidence: MemoryUserEvidence; groundedText: string } | { ok: false; result: AgentToolResult<any> } {
	const execCtx = getToolExecutionContext();
	if (!execCtx) {
		return {
			ok: false,
			result: jsonResult(
				{ ok: false, code: "MEMORY_ROLE_FORBIDDEN", error: "Missing tool execution context." },
				true,
			),
		};
	}
	const authority = options.getWriteAuthority(execCtx);
	if (!authority.allowed) {
		return {
			ok: false,
			result: jsonResult(
				{
					ok: false,
					code: authority.code,
					error: authority.reason,
				},
				true,
			),
		};
	}
	const resolved = resolveMemoryEvidence(action, userQuote, authority.evidence);
	if (!resolved.ok) {
		return {
			ok: false,
			result: jsonResult({ ok: false, code: resolved.code, error: resolved.error }, true),
		};
	}
	return { ok: true, evidence: resolved.evidence, groundedText: resolved.groundedText };
}

export function createMemoryTools(options: MemoryToolOptions): RuntimeToolSpec[] {
	const maxLimit = options.maxSearchLimit ?? 20;

	const searchSpec: RuntimeToolSpec = {
		replay: "safe",
		tool: {
			name: "memory_search",
			label: "Search Personal Memory",
			description:
				"按关键词或短语检索用户跨会话保存的有效个人记忆（偏好或按需长事实）。支持中文连续词与英文标识符；仅返回当前有效记录，不会返回已删除内容。无匹配时返回空列表。",
			parameters: obj({
				query: str({ minLength: 1, maxLength: 200, description: "检索关键词或短语" }),
				kind: opt(union([lit("preference"), lit("fact")], { description: "可选类别过滤" })),
				limit: opt(int({ minimum: 1, maximum: maxLimit, description: "最多返回条数，默认 8" })),
			}),
			execute: async (_toolCallId, params) => {
				const hits = options.store.search(params.query, {
					kind: params.kind,
					limit: params.limit,
				});
				return jsonResult({ ok: true, count: hits.length, hits });
			},
		},
	};

	const writeSpec: RuntimeToolSpec = {
		replay: "never",
		tool: {
			name: "memory_write",
			label: "Save Or Update Personal Memory",
			// Old calls may still carry model prose. Strip only those fields before Pi's strict validation.
			prepareArguments: (args) => {
				if (!args || typeof args !== "object" || Array.isArray(args)) return args;
				const { title: _title, content: _content, keywords: _keywords, ...rest } = args as Record<string, unknown>;
				return rest;
			},
			description:
				"新增、原地更新或恢复一条跨会话个人记忆。仅当本轮真实用户明确表达长期偏好、长期事实或要求更正/恢复记忆时调用；一次性任务例外（如“这次只列未税”）严禁写入。系统直接持久化从本轮真实用户原文提取的 userQuote 最小完整片段（不接受自由改写的标题/正文/关键词，以免引入未提及的年份、金额或限定条件）。多项同句时请分别调用并传入各自的最小完整 userQuote。同一稳定主题须复用旧 key 原地更新（尽量传 expectedVersion）。不得保存凭据/密钥。",
			parameters: obj({
				key: str({
					minLength: 1,
					maxLength: 80,
					description: "稳定主题键（小写字母/数字与 / _ - .，如 pref/quote_display、fact/travel_policy）",
				}),
				kind: opt(
					union([lit("preference"), lit("fact")], {
						description: "preference（长期默认偏好，默认常驻）或 fact（按需检索的长期事实，默认不展开全文）",
					}),
				),
				pinned: opt(bool({ description: "是否放入常驻偏好视图（preference 默认 true，fact 默认 false）" })),
				expectedVersion: opt(
					int({ minimum: 0, description: "可选乐观锁版本号（新建传 0，更新/恢复传当前版本号）" }),
				),
				userQuote: str({
					minLength: 2,
					maxLength: 240,
					description:
						"引用本轮真实用户对该项的完整表达，保留主题、否定和条件。系统核实语境后才会存入对应原文，无法确认时请澄清。",
				}),
			}),
			execute: async (_toolCallId, params) => {
				const check = checkWriteEvidence(options, "write", params.userQuote);
				if (!check.ok) return check.result;
				if (!hasSubstantiveTargetContent(check.groundedText)) {
					return jsonResult(
						{
							ok: false,
							code: "USER_EVIDENCE_TARGET_MISMATCH",
							error:
								"userQuote contains only directive/temporal words without substantive topic content. " +
								"Cite the exact phrase expressing the preference or fact, or clarify via ask_user.",
						},
						true,
					);
				}
				const prev = options.store.getByKey(params.key);
				const prevEffective = prev ? getEffectiveMemoryText(prev) : undefined;
				if (prevEffective !== undefined && !hasSubstantiveEvidenceOverlap(prevEffective, [check.groundedText])) {
					return jsonResult(
						{
							ok: false,
							code: "USER_EVIDENCE_TARGET_MISMATCH",
							error:
								"Current genuine user quote does not substantively relate to the existing memory key being updated. " +
								"Choose a matching key for this new topic or confirm with ask_user before overwriting an unrelated preference.",
						},
						true,
					);
				}
				const title = clipCodePoints(check.groundedText, 48, {
					normalizeWhitespace: true,
					countEllipsis: true,
				}).text;
				const res = options.store.upsert(
					{
						key: params.key,
						kind: params.kind,
						title,
						content: check.groundedText,
						keywords: "",
						pinned: params.pinned,
						expectedVersion: params.expectedVersion,
					},
					check.evidence,
				);
				if (!res.ok) return jsonResult(res, true);
				return jsonResult({
					...res,
					storedFromUserInput: true,
					...(prevEffective !== undefined && res.action === "updated" ? { previousContent: prevEffective } : {}),
				});
			},
		},
	};

	const deleteSpec: RuntimeToolSpec = {
		replay: "never",
		tool: {
			name: "memory_delete",
			label: "Delete Personal Memory",
			description:
				"根据稳定 key 删除一条个人记忆（清空可读正文与搜索索引，仅保留最小版本标记以阻挡过期回放）。仅当本轮真实用户明确要求忘记/删除某条记忆时调用。必须提供直接出自本轮真实用户消息的原话片段 userQuote。删除记忆不会修改原始聊天历史。",
			parameters: obj({
				key: str({ minLength: 1, maxLength: 80, description: "要删除的稳定主题键" }),
				expectedVersion: opt(int({ minimum: 0, description: "可选乐观锁版本号" })),
				userQuote: str({
					minLength: 2,
					maxLength: 240,
					description: "直接出自本轮真实用户消息的原话片段（用于结构性核验删除依据）",
				}),
			}),
			execute: async (_toolCallId, params) => {
				const check = checkWriteEvidence(options, "delete", params.userQuote);
				if (!check.ok) return check.result;
				const existing = options.store.getByKey(params.key);
				if (existing) {
					const targetText = getEffectiveMemoryText(existing);
					if (!hasSubstantiveEvidenceOverlap(targetText, [check.groundedText])) {
						return jsonResult(
							{
								ok: false,
								code: "USER_EVIDENCE_TARGET_MISMATCH",
								error:
									"Current genuine user quote does not substantively identify this memory to delete. " +
									"Do NOT delete an unrelated memory using fabricated metadata or a generic quote from the current turn. Confirm via ask_user first.",
							},
							true,
						);
					}
				}
				const res = options.store.delete(
					{ key: params.key, expectedVersion: params.expectedVersion },
					check.evidence,
				);
				return jsonResult(res, !res.ok);
			},
		},
	};

	return [searchSpec, writeSpec, deleteSpec];
}
