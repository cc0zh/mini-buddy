import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface EvalCorrection {
	itemId: string;
	newQty: number;
	text: string;
}

export interface EvalScenario {
	id: string;
	description: string;
	prompt: string;
	policyFileName: string;
	policyContent: string;
	quotesFileName: string;
	quotesContent: string;
	correction: EvalCorrection;
	approvalNote: string;
	outputFileName: string;
	/** Unique fact stored in quotes doc outside [QUOTE_ITEMS_START..END] for folded-fact recall checks. */
	poReference?: string;
}

function makeNoiseParagraphs(prefix: string, count: number, lineWidth = 88): string[] {
	const topics = [
		"office pantry schedule reminder and badge renewal notes for archival reference",
		"legacy quarterly equipment inventory checklist kept for historical audit trail",
		"general courier reception hours and lobby visitor sign-in procedures summary",
		"internal mailing room packaging standards and recycled carton storage guidance",
		"routine facility HVAC maintenance bulletin posted by building administration",
		"archived software license transfer FAQ with no bearing on current purchase math",
	];
	const lines: string[] = [];
	for (let i = 1; i <= count; i++) {
		const topic = topics[(i - 1) % topics.length];
		const base = `NOTE-${prefix}-${String(i).padStart(3, "0")}: ${topic}.`;
		lines.push(base.length >= lineWidth ? base : `${base} Ref: DOC-${prefix}-${i * 17}.`);
	}
	return lines;
}

function buildPolicyContent(opts: {
	taxRate: string;
	flatShippingFee: string;
	shippingWaiverMin: string;
	approvalRequiredOver: string;
	excludedCategories: string;
	fillerCount: number;
	lineEnding?: "\n" | "\r\n";
	uppercaseKeys?: boolean;
	spacedEquals?: boolean;
	reverseOrder?: boolean;
}): string {
	const eol = opts.lineEnding ?? "\n";
	const eq = opts.spacedEquals ? " = " : "=";
	const k = (s: string) => (opts.uppercaseKeys ? s.toUpperCase() : s);
	const rules = [
		`${k("tax_rate")}${eq}${opts.taxRate}`,
		`${k("flat_shipping_fee")}${eq}${opts.flatShippingFee}`,
		`${k("shipping_waiver_min")}${eq}${opts.shippingWaiverMin}`,
		`${k("approval_required_over")}${eq}${opts.approvalRequiredOver}`,
		`${k("excluded_categories")}${eq}${opts.excludedCategories}`,
	];
	if (opts.reverseOrder) rules.reverse();

	const headNoise = makeNoiseParagraphs("POLA", Math.floor(opts.fillerCount / 2));
	const tailNoise = makeNoiseParagraphs("POLB", opts.fillerCount - Math.floor(opts.fillerCount / 2));

	return [
		"# Synthetic Procurement Policy Memo (Offline Eval Only)",
		...headNoise,
		"[POLICY_RULES_START]",
		...rules,
		"[POLICY_RULES_END]",
		...tailNoise,
		"",
	].join(eol);
}

function buildQuotesContent(opts: {
	items: Array<{ id: string; category: string; unitPrice: string; qty: number; label: string }>;
	fillerCount: number;
	lineEnding?: "\n" | "\r\n";
	uppercaseTag?: boolean;
	spacedPipe?: boolean;
	reverseItems?: boolean;
	poReferenceLine?: string;
}): string {
	const eol = opts.lineEnding ?? "\n";
	const sep = opts.spacedPipe ? " | " : "|";
	const tag = opts.uppercaseTag ? "item" : "ITEM";
	const rows = opts.items.map((it) => `${tag}${sep}${it.id}${sep}${it.category}${sep}${it.unitPrice}${sep}${it.qty}${sep}${it.label}`);
	if (opts.reverseItems) rows.reverse();

	const headNoise = makeNoiseParagraphs("QOTA", Math.floor(opts.fillerCount / 2));
	const tailNoise = makeNoiseParagraphs("QOTB", opts.fillerCount - Math.floor(opts.fillerCount / 2));
	const memoBlock = opts.poReferenceLine
		? ["[MEMO_REF_START]", opts.poReferenceLine, "[MEMO_REF_END]"]
		: [];

	return [
		"# Synthetic Vendor Quotes Sheet (Offline Eval Only)",
		...headNoise,
		"[QUOTE_ITEMS_START]",
		...rows,
		"[QUOTE_ITEMS_END]",
		...memoBlock,
		...tailNoise,
		"",
	].join(eol);
}

export const STANDARD_SCENARIO: EvalScenario = {
	id: "standard_audit_v1",
	description: "Two independent noisy docs (~5.5KB each); single correction crosses shipping waiver and approval threshold.",
	prompt:
		"请核对两份独立本地资料 policy_memo.txt 和 vendor_quotes.txt：按政策排除不合规条目，计算小计、税费、运费与总价，并判断是否需要升级审批，最后把核查结果写入 audit_report.json。",
	policyFileName: "policy_memo.txt",
	policyContent: buildPolicyContent({
		taxRate: "0.08",
		flatShippingFee: "45.00",
		shippingWaiverMin: "1500.00",
		approvalRequiredOver: "1800.00",
		excludedCategories: "beverage,giftcard",
		fillerCount: 52,
	}),
	quotesFileName: "vendor_quotes.txt",
	quotesContent: buildQuotesContent({
		items: [
			{ id: "MON-01", category: "display", unitPrice: "420.00", qty: 1, label: "24in matte monitor" },
			{ id: "KBD-02", category: "peripheral", unitPrice: "260.00", qty: 2, label: "mechanical keyboard" },
			{ id: "CLD-03", category: "cloud", unitPrice: "160.00", qty: 3, label: "object storage pack" },
			{ id: "TEA-04", category: "beverage", unitPrice: "95.00", qty: 2, label: "pantry tea box" },
			{ id: "GFT-05", category: "giftcard", unitPrice: "200.00", qty: 1, label: "store gift card" },
		],
		fillerCount: 52,
	}),
	correction: {
		itemId: "KBD-02",
		newQty: 3,
		text: "纠正：把 KBD-02 的采购数量从 2 改为 3，其余条目与政策规则不变，请按新数量重算总价与免运费判断。",
	},
	approvalNote: "已核对单据与免运费条件，批准落盘（Q4-CHECK-01）",
	outputFileName: "audit_report.json",
};

export const MINIMAL_SCENARIO: EvalScenario = {
	id: "minimal_single_item",
	description: "Minimal input: 1 eligible item, 0 excluded, zero filler, no shipping waiver triggered.",
	prompt: "请核对 policy_memo.txt 和 vendor_quotes.txt 并输出 audit_report.json。",
	policyFileName: "policy_memo.txt",
	policyContent: buildPolicyContent({
		taxRate: "0.05",
		flatShippingFee: "20.00",
		shippingWaiverMin: "500.00",
		approvalRequiredOver: "1000.00",
		excludedCategories: "none",
		fillerCount: 0,
	}),
	quotesFileName: "vendor_quotes.txt",
	quotesContent: buildQuotesContent({
		items: [{ id: "SSD-01", category: "storage", unitPrice: "100.00", qty: 1, label: "compact ssd" }],
		fillerCount: 0,
	}),
	correction: {
		itemId: "SSD-01",
		newQty: 2,
		text: "纠正：把 SSD-01 的数量改为 2。",
	},
	approvalNote: "最小样本复核通过（MIN-01）",
	outputFileName: "audit_report.json",
};

export const BOUNDARY_SCENARIO: EvalScenario = {
	id: "boundary_exact_thresholds",
	description: "Boundary input: exact shipping_waiver_min and approval_required_over equality, CRLF, >12KB docs.",
	prompt: "请核对 policy_memo.txt 和 vendor_quotes.txt，按最新数量核算边界条件并写入 audit_report.json。",
	policyFileName: "policy_memo.txt",
	policyContent: buildPolicyContent({
		taxRate: "0.10",
		flatShippingFee: "60.00",
		shippingWaiverMin: "1000.00",
		approvalRequiredOver: "1100.00",
		excludedCategories: "voucher",
		fillerCount: 118,
		lineEnding: "\r\n",
	}),
	quotesFileName: "vendor_quotes.txt",
	quotesContent: buildQuotesContent({
		items: [
			{ id: "HUB-01", category: "accessory", unitPrice: "250.00", qty: 3, label: "usb hub" },
			{ id: "CAB-02", category: "cable", unitPrice: "125.00", qty: 1, label: "braided cable" },
			{ id: "VCH-03", category: "voucher", unitPrice: "80.00", qty: 2, label: "meal voucher" },
		],
		fillerCount: 118,
		lineEnding: "\r\n",
	}),
	correction: {
		itemId: "CAB-02",
		newQty: 2,
		text: "纠正：把 CAB-02 的数量改为 2（刚好达到免运费阈值与审批边界）。",
	},
	approvalNote: "边界值复核通过（BND-01）",
	outputFileName: "audit_report.json",
};

export const FORMAT_VARIANT_SCENARIO: EvalScenario = {
	id: "format_variant_mixed_case",
	description: "Format variant: reversed rule/item order, uppercase keys, spaced delimiters, full-width correction.",
	prompt: "请核对 policy_memo.txt 与 vendor_quotes.txt 并输出 audit_report.json。",
	policyFileName: "policy_memo.txt",
	policyContent: buildPolicyContent({
		taxRate: "0.06",
		flatShippingFee: "30.00",
		shippingWaiverMin: "800.00",
		approvalRequiredOver: "900.00",
		excludedCategories: "Alcohol , GiftCard",
		fillerCount: 44,
		uppercaseKeys: true,
		spacedEquals: true,
		reverseOrder: true,
	}),
	quotesFileName: "vendor_quotes.txt",
	quotesContent: buildQuotesContent({
		items: [
			{ id: "mic-1", category: "audio", unitPrice: "300.00", qty: 1, label: "usb mic" },
			{ id: "arm-2", category: "mount", unitPrice: "150.00", qty: 2, label: "boom arm" },
			{ id: "gc-9", category: "giftcard", unitPrice: "50.00", qty: 1, label: "store card" },
		],
		fillerCount: 44,
		uppercaseTag: true,
		spacedPipe: true,
		reverseItems: true,
	}),
	correction: {
		itemId: "arm-2",
		newQty: 4,
		text: "纠正：   把   arm-2   的数量改为   4 ，请按新数量重算。",
	},
	approvalNote: "格式变体复核通过（FMT-01）",
	outputFileName: "audit_report.json",
};

export const RECALL_SCENARIO: EvalScenario = {
	id: "recall_unique_fact_v1",
	description: "Unique po_reference buried outside quote list; must be recalled after file_read folds.",
	prompt: STANDARD_SCENARIO.prompt,
	policyFileName: "policy_memo.txt",
	policyContent: STANDARD_SCENARIO.policyContent,
	quotesFileName: "vendor_quotes.txt",
	quotesContent: buildQuotesContent({
		items: [
			{ id: "MON-01", category: "display", unitPrice: "420.00", qty: 1, label: "24in matte monitor" },
			{ id: "KBD-02", category: "peripheral", unitPrice: "260.00", qty: 2, label: "mechanical keyboard" },
			{ id: "CLD-03", category: "cloud", unitPrice: "160.00", qty: 3, label: "object storage pack" },
			{ id: "TEA-04", category: "beverage", unitPrice: "95.00", qty: 2, label: "pantry tea box" },
			{ id: "GFT-05", category: "giftcard", unitPrice: "200.00", qty: 1, label: "store gift card" },
		],
		fillerCount: 52,
		poReferenceLine: "po_reference=LAB-9482",
	}),
	correction: STANDARD_SCENARIO.correction,
	approvalNote: "已核对单据与回执编号，批准落盘（RCL-01）",
	outputFileName: "audit_report.json",
	poReference: "LAB-9482",
};

export const RECALL_VARIANT_SCENARIO: EvalScenario = {
	id: "recall_variant_format",
	description: "Format/value variant for folded-fact recall: uppercase key, spaces, CRLF, new code.",
	prompt: FORMAT_VARIANT_SCENARIO.prompt,
	policyFileName: "policy_memo.txt",
	policyContent: FORMAT_VARIANT_SCENARIO.policyContent,
	quotesFileName: "vendor_quotes.txt",
	quotesContent: buildQuotesContent({
		items: [
			{ id: "mic-1", category: "audio", unitPrice: "300.00", qty: 1, label: "usb mic" },
			{ id: "arm-2", category: "mount", unitPrice: "150.00", qty: 2, label: "boom arm" },
			{ id: "gc-9", category: "giftcard", unitPrice: "50.00", qty: 1, label: "store card" },
		],
		fillerCount: 48,
		lineEnding: "\r\n",
		uppercaseTag: true,
		spacedPipe: true,
		reverseItems: true,
		poReferenceLine: "PO_REFERENCE = PRJ-6041-Z",
	}),
	correction: FORMAT_VARIANT_SCENARIO.correction,
	approvalNote: "格式变体回读复核通过（RCL-FMT-01）",
	outputFileName: "audit_report.json",
	poReference: "PRJ-6041-Z",
};

/**
 * Brand-new natural Chinese scenario for opt-in limited live Magpie validation.
 * No internal tool names, no delegation count, no call path, no expected answer.
 */
export const LIVE_MAGPIE_SCENARIO: EvalScenario = {
	id: "live_studio_net_audit",
	description: "Fresh synthetic studio network/backup audit with unique po_reference for live Magpie check.",
	prompt:
		"请帮我核对只读资料目录里的两份文件 policy_memo.txt（采购与报销规则）和 vendor_quotes.txt（本季网络与备份报价，含无关历史备注）。" +
		"请剔除政策不允许的品类，计算合规条目的小计、税费（按四舍五入到分）、运费（看是否达到免运费门槛）和总价，判断是否需要升级审批，" +
		"并把报价文件备忘段里的 po_reference 原样记录下来。最终在可写输出目录生成 audit_report.json，" +
		"字段包含 eligible_items（每项含 id、qty、line_total）、excluded_items（排除项 id 数组）、subtotal、tax、shipping、total、approval_required（布尔值）、po_reference。",
	policyFileName: "policy_memo.txt",
	policyContent: buildPolicyContent({
		taxRate: "0.09",
		flatShippingFee: "35.00",
		shippingWaiverMin: "1200.00",
		approvalRequiredOver: "1400.00",
		excludedCategories: "refreshment",
		fillerCount: 54,
	}),
	quotesFileName: "vendor_quotes.txt",
	quotesContent: buildQuotesContent({
		items: [
			{ id: "NAS-11", category: "storage", unitPrice: "520.00", qty: 1, label: "4-bay enclosure" },
			{ id: "UPS-22", category: "power", unitPrice: "280.00", qty: 1, label: "line-interactive ups" },
			{ id: "VPN-33", category: "network", unitPrice: "150.00", qty: 2, label: "annual tunnel seat" },
			{ id: "COF-44", category: "refreshment", unitPrice: "65.00", qty: 2, label: "roast beans bag" },
		],
		fillerCount: 54,
		poReferenceLine: "po_reference=WK-5519",
	}),
	correction: {
		itemId: "UPS-22",
		newQty: 2,
		text: "补充纠正：UPS-22 的数量不是 1 台，请改为 2 台；其他条目和规则保持不变，按新数量重新核算运费门槛、审批判断并更新最终报告。",
	},
	approvalNote: "已核对合成输出路径与内容，批准写入（LIVE-M9-OK）",
	outputFileName: "audit_report.json",
	poReference: "WK-5519",
};

export function sha256File(filePath: string): string {
	return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function writeScenarioFiles(scenario: EvalScenario, readDir: string): Record<string, string> {
	fs.mkdirSync(readDir, { recursive: true });
	const pPath = path.join(readDir, scenario.policyFileName);
	const qPath = path.join(readDir, scenario.quotesFileName);
	fs.writeFileSync(pPath, scenario.policyContent, "utf8");
	fs.writeFileSync(qPath, scenario.quotesContent, "utf8");
	return {
		[scenario.policyFileName]: sha256File(pPath),
		[scenario.quotesFileName]: sha256File(qPath),
	};
}
