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
}): string {
	const eol = opts.lineEnding ?? "\n";
	const sep = opts.spacedPipe ? " | " : "|";
	const tag = opts.uppercaseTag ? "item" : "ITEM";
	const rows = opts.items.map((it) => `${tag}${sep}${it.id}${sep}${it.category}${sep}${it.unitPrice}${sep}${it.qty}${sep}${it.label}`);
	if (opts.reverseItems) rows.reverse();

	const headNoise = makeNoiseParagraphs("QOTA", Math.floor(opts.fillerCount / 2));
	const tailNoise = makeNoiseParagraphs("QOTB", opts.fillerCount - Math.floor(opts.fillerCount / 2));

	return [
		"# Synthetic Vendor Quotes Sheet (Offline Eval Only)",
		...headNoise,
		"[QUOTE_ITEMS_START]",
		...rows,
		"[QUOTE_ITEMS_END]",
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
