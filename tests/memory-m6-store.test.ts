import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
	buildMemoryViewMessage,
	checkMemoryActionIntent,
	extractVerbatimUserSlice,
	hasSubstantiveEvidenceOverlap,
	MEMORY_VIEW_HEADER,
	MemoryStore,
	renderMemoryViewText,
	tokenizeBilingual,
} from "../src/memory/index.ts";
import * as search from "../src/memory/tokenizer.ts";
import { createRedactor } from "../src/runtime/index.ts";

function makeStore(opts?: { redactSecrets?: string[]; now?: () => number }) {
	const db = new DatabaseSync(":memory:");
	const redactor = createRedactor(opts?.redactSecrets);
	const store = new MemoryStore(db, {
		now: opts?.now ?? (() => 1_700_000_000_000),
		redactText: (t, max) => redactor.text(t, max),
	});
	return { db, store };
}

describe("M6 MemoryStore, tokenizer, view, and evidence helpers", () => {
	it("keeps mutation decisions independent when retrieval no longer matches any token", () => {
		const { store, db } = makeStore();
		const text = "默认会议纪要按部门排列";
		const query = vi.spyOn(search, "uniqueQueryTokens");
		try {
			store.upsert({ key: "pref/minutes", title: "纪要", content: text }, {});
			expect(store.search("会议")).toHaveLength(1);
			query.mockReturnValue([]);
			expect(store.search("会议")).toHaveLength(0);
			query.mockClear();
			expect(hasSubstantiveEvidenceOverlap(text, ["今后会议纪要优先列日期"])).toBe(true);
			expect(hasSubstantiveEvidenceOverlap(text, ["忘记周报偏好"])).toBe(false);
			expect(checkMemoryActionIntent("delete", "会议纪要", ["忘记会议纪要偏好"])).toEqual({ ok: true });
			expect(checkMemoryActionIntent("write", "会议纪要", ["这次会议纪要按日期排列"]).ok).toBe(false);
			expect(query).not.toHaveBeenCalled();
		} finally {
			query.mockRestore();
			db.close();
		}
	});

	it("protects newer writes, deletes and repeated deletes even for one run and inverted message order", () => {
		const { store, db } = makeStore();
		const data = { key: "pref/tea", title: "茶饮", content: "默认无糖" };
		const stamp = (acceptEventId: number) => ({
			sourceRunId: "same",
			acceptEventId,
			originMessageId: 1000 - acceptEventId,
		});
		try {
			expect(store.upsert(data, stamp(15)).ok).toBe(true);
			expect(store.delete(data, stamp(14))).toMatchObject({ code: "STALE_SOURCE_ORDER" });
			expect(store.delete(data, stamp(16))).toMatchObject({ status: "deleted" });
			expect(store.upsert(data, stamp(16))).toMatchObject({ code: "STALE_SOURCE_ORDER" });
			expect(store.delete(data, stamp(18))).toMatchObject({ status: "already_deleted", version: 2 });
			expect(store.upsert(data, stamp(17))).toMatchObject({ code: "STALE_SOURCE_ORDER" });
			expect(store.upsert({ ...data, expectedVersion: 1 }, stamp(19))).toMatchObject({ code: "VERSION_CONFLICT" });
			expect(store.upsert(data, stamp(19))).toMatchObject({ action: "restored" });
		} finally {
			db.close();
		}
	});

	it("handles continuous CJK 2-grams, mixed CN/EN identifiers, distractors, and FTS5 injection safely", () => {
		const { db, store } = makeStore();
		try {
			const auth = { sourceSessionId: "sec-1", sourceRunId: "run-1", originMessageId: 1 };
			store.upsert(
				{
					key: "pref/quote_display",
					kind: "preference",
					title: "报价比较默认含税总价",
					content: "今后比较供应商报价时，先给出含税总价和税率明细，再列未税小计。",
					keywords: "报价 含税 总价",
				},
				auth,
			);
			store.upsert(
				{
					key: "fact/travel_invoice",
					kind: "fact",
					title: "差旅报销发票规则",
					content: "差旅住宿报销需提供增值税专用发票，餐饮不含税说明。",
					keywords: "差旅 发票",
				},
				auth,
			);
			store.upsert(
				{
					key: "fact/stack_notes",
					kind: "fact",
					title: "服务端技术栈",
					content:
						"偏好使用 TypeScript 和 Node 24 开发，PDF导出统一按日期命名，环境变量用 API_KEY，函数 camelCase。",
				},
				auth,
			);

			// Continuous CJK 2-gram middle hits ("含税" also appears inside "餐饮不含税"; both occur once in content)
			expect(
				store
					.search("含税")
					.map((h) => h.key)
					.sort(),
			).toEqual(["fact/travel_invoice", "pref/quote_display"]);
			expect(store.search("报价").map((h) => h.key)).toEqual(["pref/quote_display"]);
			expect(store.search("发票").map((h) => h.key)).toEqual(["fact/travel_invoice"]);
			expect(store.search("税率").map((h) => h.key)).toEqual(["pref/quote_display"]);

			// Strict AND prevents distractor "餐饮不含税" from polluting "含税总价"
			expect(store.search("含税总价").map((h) => h.key)).toEqual(["pref/quote_display"]);

			// Mixed CN/EN proper nouns & code identifiers
			expect(store.search("PDF导出").map((h) => h.key)).toEqual(["fact/stack_notes"]);
			expect(store.search("Node 24").map((h) => h.key)).toEqual(["fact/stack_notes"]);
			expect(store.search("API_KEY").map((h) => h.key)).toEqual(["fact/stack_notes"]);
			expect(store.search("camelcase").map((h) => h.key)).toEqual(["fact/stack_notes"]);
			expect(store.search("typescript").map((h) => h.key)).toEqual(["fact/stack_notes"]);

			// Unrelated queries return empty
			expect(store.search("天气预报")).toEqual([]);
			expect(store.search("Kubernetes")).toEqual([]);

			// Empty, whitespace, zero-width, and FTS5 syntax injection characters never throw or spoof OR/NOT operators
			expect(store.search("")).toEqual([]);
			expect(store.search("   \u200b  ")).toEqual([]);
			expect(store.search('"含税" OR NOT * (foo:bar)^2')).toEqual([]);
			expect(store.search('"""含税"""')).toEqual(
				expect.arrayContaining([expect.objectContaining({ key: "pref/quote_display" })]),
			);
			expect(store.search('"""***:::^^^()')).toEqual([]);

			// Tokenizer splits camelCase and snake_case (single-letter ASCII sub-tokens like "v" are skipped)
			const toks = tokenizeBilingual("myTool_v2 PDF导出");
			expect(toks).toEqual(expect.arrayContaining(["mytool_v2", "my", "tool", "2", "pdf", "导出"]));
			expect(toks).not.toContain("v");
		} finally {
			db.close();
		}
	});

	it("clears readable content & FTS on delete, blocks stale/replayed writes, and allows explicit newer restore", () => {
		const { db, store } = makeStore();
		try {
			const r1 = store.upsert(
				{
					key: "pref/report_time",
					title: "周报发送时间",
					content: "每周五下午五点发送周报。",
				},
				{ sourceSessionId: "sec-A", sourceRunId: "run-1", originMessageId: 10 },
			);
			expect(r1.ok).toBe(true);
			if (!r1.ok) return;
			expect(r1.record.version).toBe(1);

			// Version conflict guard
			const badVer = store.upsert(
				{
					key: "pref/report_time",
					title: "过期覆盖",
					content: "不应写入",
					expectedVersion: 0,
				},
				{ sourceSessionId: "sec-B", sourceRunId: "run-2", originMessageId: 20 },
			);
			expect(badVer).toMatchObject({ ok: false, code: "VERSION_CONFLICT" });

			// Stale originMessageId write rejected
			const staleWrite = store.upsert(
				{
					key: "pref/report_time",
					title: "旧运行写入",
					content: "旧值",
				},
				{ sourceSessionId: "sec-old", sourceRunId: "run-old", originMessageId: 5 },
			);
			expect(staleWrite).toMatchObject({ ok: false, code: "STALE_SOURCE_ORDER" });

			// Delete removes readable plaintext and FTS entry
			const del = store.delete(
				{ key: "pref/report_time", expectedVersion: 1 },
				{ sourceSessionId: "sec-B", sourceRunId: "run-3", originMessageId: 25 },
			);
			expect(del).toEqual({ ok: true, status: "deleted", key: "pref/report_time", version: 2 });

			const rawRow = db
				.prepare("SELECT status, title, content, keywords, version FROM memories WHERE key = ?")
				.get("pref/report_time") as Record<string, unknown>;
			expect(rawRow).toEqual({
				status: "deleted",
				title: "",
				content: "",
				keywords: "",
				version: 2,
			});
			const ftsRows = db.prepare("SELECT * FROM memories_fts WHERE key = ?").all("pref/report_time");
			expect(ftsRows).toHaveLength(0);
			expect(store.getByKey("pref/report_time")).toBeUndefined();
			expect(store.search("周报")).toEqual([]);
			expect(store.listActive()).toEqual([]);

			// Idempotent repeat delete
			expect(
				store.delete(
					{ key: "pref/report_time" },
					{ sourceSessionId: "sec-B", sourceRunId: "run-4", originMessageId: 26 },
				),
			).toEqual({ ok: true, status: "already_deleted", key: "pref/report_time", version: 2 });

			// Stale replay from same originMessageId=25 in a different run (e.g. after CLI delete) cannot resurrect
			const cliDel = store.upsert(
				{ key: "pref/cli_case", title: "CLI删除测试", content: "待删除内容" },
				{ sourceSessionId: "sec-C", sourceRunId: "run-c1", originMessageId: 30 },
			);
			expect(cliDel.ok).toBe(true);
			const delCli = store.delete(
				{ key: "pref/cli_case" },
				{ sourceSessionId: "cli:user", sourceRunId: "cli:memory-delete" },
			);
			expect(delCli.ok).toBe(true);
			const sameOriginResurrect = store.upsert(
				{ key: "pref/cli_case", title: "复活", content: "不应复活" },
				{ sourceSessionId: "sec-C", sourceRunId: "run-c2", originMessageId: 30 },
			);
			expect(sameOriginResurrect).toMatchObject({ ok: false, code: "STALE_SOURCE_ORDER" });

			// Explicit newer user message restores the deleted topic cleanly
			const restored = store.upsert(
				{
					key: "pref/report_time",
					title: "周报改为周一上午",
					content: "每周一上午十点发送周报。",
					expectedVersion: 2,
				},
				{ sourceSessionId: "sec-D", sourceRunId: "run-5", originMessageId: 40 },
			);
			expect(restored.ok).toBe(true);
			if (!restored.ok) return;
			expect(restored.action).toBe("restored");
			expect(restored.record.version).toBe(3);
			expect(store.search("周一").map((h) => h.key)).toEqual(["pref/report_time"]);
		} finally {
			db.close();
		}
	});

	it("surfaces similarExisting hints for natural-language rewording and redacts secrets", () => {
		const { db, store } = makeStore({ redactSecrets: ["super-secret-value-123"] });
		try {
			const auth = { sourceSessionId: "sec-1", sourceRunId: "run-1", originMessageId: 1 };
			store.upsert(
				{
					key: "pref/quote_display",
					title: "报价比较默认含税总价",
					content: "比较供应商报价时先列含税总价再列未税明细。",
				},
				auth,
			);
			const dup = store.upsert(
				{
					key: "pref/vendor_pricing",
					title: "供应商报价含税优先",
					content: "以后看供应商报价优先含税总价。",
				},
				{ sourceSessionId: "sec-1", sourceRunId: "run-2", originMessageId: 2 },
			);
			expect(dup.ok).toBe(true);
			if (dup.ok) {
				expect(dup.similarExisting?.map((s) => s.key)).toContain("pref/quote_display");
			}

			// Pure secret rejected
			const pureSecret = store.upsert(
				{
					key: "fact/bad_key",
					kind: "fact",
					title: "key",
					content: "sk-1234567890abcdefghijklmnop",
				},
				auth,
			);
			expect(pureSecret).toMatchObject({ ok: false, code: "EMPTY_SECRET_REJECTED" });

			// Mixed text has secrets redacted before storage
			const mixed = store.upsert(
				{
					key: "fact/mixed_note",
					kind: "fact",
					title: "测试环境备注",
					content: "默认使用测试网关，旧值 super-secret-value-123 已废弃。",
				},
				auth,
			);
			expect(mixed.ok).toBe(true);
			if (mixed.ok) {
				expect(mixed.redacted).toBe(true);
				expect(mixed.record.content).not.toContain("super-secret-value-123");
				expect(mixed.record.content).toContain("[REDACTED]");
			}
		} finally {
			db.close();
		}
	});

	it("enforces view budget, omits empty templates, hides long fact bodies, and handles readOnly pre-M6 DB", () => {
		const { db, store } = makeStore();
		try {
			// Empty store -> undefined (no empty template!)
			expect(renderMemoryViewText(store)).toBeUndefined();
			expect(buildMemoryViewMessage(store)).toBeUndefined();

			const auth = { sourceSessionId: "sec-1", sourceRunId: "run-1", originMessageId: 1 };
			store.upsert(
				{
					key: "pref/pinned_one",
					kind: "preference",
					title: "常驻偏好一",
					content: "先给含税总价再给未税明细。",
					pinned: true,
				},
				auth,
			);
			store.upsert(
				{
					key: "fact/long_policy",
					kind: "fact",
					title: "差旅政策全文",
					content: `LONG_SECRET_BODY_MARKER ${"差旅标准细节".repeat(120)}`,
					pinned: false,
				},
				auth,
			);

			const text = renderMemoryViewText(store, { pinnedBudgetChars: 200, catalogBudgetChars: 200 })!;
			expect(text).toContain(MEMORY_VIEW_HEADER);
			expect(text).toContain("先给含税总价再给未税明细");
			expect(text).toContain("[fact/long_policy]");
			expect(text).toContain("差旅政策全文");
			// Long non-pinned fact body MUST NOT leak into default view
			expect(text).not.toContain("LONG_SECRET_BODY_MARKER");

			const msg = buildMemoryViewMessage(store)!;
			expect(msg.role).toBe("user");
			expect("timestamp" in msg && msg.timestamp).toBe(0);
		} finally {
			db.close();
		}

		// Read-only store against a DB without `memories` table
		const preDb = new DatabaseSync(":memory:");
		try {
			const roStore = new MemoryStore(preDb, { readOnly: true });
			expect(roStore.listActive()).toEqual([]);
			expect(roStore.search("含税")).toEqual([]);
			expect(roStore.getByKey("pref/x")).toBeUndefined();
		} finally {
			preDb.close();
		}
	});

	it("validates direct user evidence quotes across whitespace, case, and quote wrappers", () => {
		const texts = ["请记住，今后比较报价时先给「含税总价」，谢谢！"];
		expect(extractVerbatimUserSlice("含税总价", texts)).toBeDefined();
		expect(extractVerbatimUserSlice("“先给「含税总价」”", texts)).toBeDefined();
		expect(extractVerbatimUserSlice("今后比较报价时   先给", texts)).toBeDefined();
		expect(extractVerbatimUserSlice("只列未税金额", texts)).toBeUndefined();
		expect(extractVerbatimUserSlice("含", texts)).toBeUndefined(); // too short CJK
		expect(extractVerbatimUserSlice("ab", ["abc def ghi"])).toBeUndefined(); // too short ASCII
	});
});
