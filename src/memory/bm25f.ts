import { collapseWhitespace, stripZeroWidth } from "./text.ts";
import { tokenizeBilingual } from "./tokenizer.ts";
import type { Bm25fSearchHit, MemoryCategory, StructuredMemoryEntry } from "./types.ts";

/**
 * Trivial conversational fillers (CJK + Latin) that should NEVER trigger memory recall.
 */
const CONVERSATIONAL_FILLERS = new Set([
	// Chinese
	"好",
	"好的",
	"好呀",
	"好哒",
	"好滴",
	"行",
	"行的",
	"可以",
	"嗯",
	"嗯嗯",
	"嗯哼",
	"哦",
	"哦哦",
	"噢",
	"啊",
	"呀",
	"谢谢",
	"谢了",
	"感谢",
	"多谢",
	"非常感谢",
	"好的谢谢",
	"收到",
	"明白",
	"明白了",
	"了解",
	"知道了",
	"没问题",
	"没有问题",
	"继续",
	"请继续",
	"开始",
	"开始吧",
	"下一步",
	"加油",
	"赞",
	"不错",
	"太好了",
	"厉害",
	"你好",
	"您好",
	"嗨",
	"哈喽",
	"在吗",
	"再见",
	"拜拜",
	"不用了",
	"算了",
	// English
	"ok",
	"okay",
	"k",
	"kk",
	"yes",
	"yeah",
	"yep",
	"yup",
	"no",
	"nope",
	"nah",
	"thanks",
	"thank you",
	"thx",
	"ty",
	"got it",
	"understood",
	"sure",
	"sounds good",
	"cool",
	"great",
	"nice",
	"awesome",
	"continue",
	"go on",
	"go ahead",
	"next",
	"proceed",
	"hi",
	"hello",
	"hey",
	"bye",
	"goodbye",
]);

const FILLER_STRIP_RE =
	/^[\s.,!?;:~`"'()[\]{}<>·，。！？；：、…—～「」『』《》【】（）]+|[\s.,!?;:~`"'()[\]{}<>·，。！？；：、…—～「」『』《》【】（）]+$/g;

export function isConversationalFiller(rawQuery: string): boolean {
	const cleaned = collapseWhitespace(stripZeroWidth(rawQuery)).replace(FILLER_STRIP_RE, "").toLowerCase();
	if (!cleaned) return true;
	if (CONVERSATIONAL_FILLERS.has(cleaned)) return true;
	// Also catch repeated short filler combos like "好的，谢谢" or "ok thanks"
	const parts = cleaned
		.split(/[\s,，、.!！?？;；]+/)
		.map((p) => p.trim())
		.filter(Boolean);
	if (parts.length > 0 && parts.length <= 3 && parts.every((p) => CONVERSATIONAL_FILLERS.has(p))) {
		return true;
	}
	return false;
}

export interface Bm25fFieldWeights {
	title: number;
	aliases: number;
	keywords: number;
	abstract: number;
	body: number;
}

export interface Bm25fFieldB {
	title: number;
	aliases: number;
	keywords: number;
	abstract: number;
	body: number;
}

export interface Bm25fOptions {
	k1?: number;
	weights?: Partial<Bm25fFieldWeights>;
	b?: Partial<Bm25fFieldB>;
}

const DEFAULT_K1 = 1.2;
const DEFAULT_WEIGHTS: Bm25fFieldWeights = {
	title: 3.0,
	aliases: 2.5,
	keywords: 2.0,
	abstract: 1.0,
	body: 0.5,
};
const DEFAULT_B: Bm25fFieldB = {
	title: 0.75,
	aliases: 0.6,
	keywords: 0.6,
	abstract: 0.5,
	body: 0.75,
};

interface IndexedDoc {
	entry: StructuredMemoryEntry;
	tfTitle: Map<string, number>;
	tfAliases: Map<string, number>;
	tfKeywords: Map<string, number>;
	tfAbstract: Map<string, number>;
	tfBody: Map<string, number>;
	lenTitle: number;
	lenAliases: number;
	lenKeywords: number;
	lenAbstract: number;
	lenBody: number;
	allTerms: Set<string>;
}

function countTermFrequencies(tokens: readonly string[]): Map<string, number> {
	const tf = new Map<string, number>();
	for (const tok of tokens) {
		tf.set(tok, (tf.get(tok) ?? 0) + 1);
	}
	return tf;
}

/**
 * In-memory BM25F search engine indexing `title`, `keywords`, and `aliases`
 * with CJK/Latin tokenization and conversational filler skipping.
 */
export class Bm25fIndex {
	private readonly k1: number;
	private readonly weights: Bm25fFieldWeights;
	private readonly b: Bm25fFieldB;
	private readonly docs = new Map<string, IndexedDoc>();
	private readonly df = new Map<string, number>();
	private avgLenTitle = 0;
	private avgLenAliases = 0;
	private avgLenKeywords = 0;
	private avgLenAbstract = 0;
	private avgLenBody = 0;

	constructor(options: Bm25fOptions = {}) {
		this.k1 = options.k1 ?? DEFAULT_K1;
		this.weights = { ...DEFAULT_WEIGHTS, ...options.weights };
		this.b = { ...DEFAULT_B, ...options.b };
	}

	get size(): number {
		return this.docs.size;
	}

	clear(): void {
		this.docs.clear();
		this.df.clear();
		this.avgLenTitle = 0;
		this.avgLenAliases = 0;
		this.avgLenKeywords = 0;
		this.avgLenAbstract = 0;
		this.avgLenBody = 0;
	}

	rebuild(entries: readonly StructuredMemoryEntry[]): void {
		this.clear();
		for (const entry of entries) {
			if (entry.frontmatter.status !== "active") continue;
			this.addDocInternal(entry);
		}
		this.recomputeStats();
	}

	upsert(entry: StructuredMemoryEntry): void {
		this.remove(entry.relativePath);
		if (entry.frontmatter.status !== "active") return;
		this.addDocInternal(entry);
		this.recomputeStats();
	}

	remove(relativePath: string): void {
		const prev = this.docs.get(relativePath);
		if (!prev) return;
		this.docs.delete(relativePath);
		for (const term of prev.allTerms) {
			const next = (this.df.get(term) ?? 1) - 1;
			if (next <= 0) this.df.delete(term);
			else this.df.set(term, next);
		}
		this.recomputeStats();
	}

	private addDocInternal(entry: StructuredMemoryEntry): void {
		const titleTokens = tokenizeBilingual(entry.frontmatter.title);
		const aliasTokens = tokenizeBilingual(entry.frontmatter.aliases.join(" "));
		const keywordTokens = tokenizeBilingual(entry.frontmatter.keywords.join(" "));
		const abstractTokens = tokenizeBilingual(entry.frontmatter.abstract);
		const bodyTokens = tokenizeBilingual(entry.body);

		const tfTitle = countTermFrequencies(titleTokens);
		const tfAliases = countTermFrequencies(aliasTokens);
		const tfKeywords = countTermFrequencies(keywordTokens);
		const tfAbstract = countTermFrequencies(abstractTokens);
		const tfBody = countTermFrequencies(bodyTokens);
		const allTerms = new Set<string>([
			...tfTitle.keys(),
			...tfAliases.keys(),
			...tfKeywords.keys(),
			...tfAbstract.keys(),
			...tfBody.keys(),
		]);

		this.docs.set(entry.relativePath, {
			entry,
			tfTitle,
			tfAliases,
			tfKeywords,
			tfAbstract,
			tfBody,
			lenTitle: titleTokens.length,
			lenAliases: aliasTokens.length,
			lenKeywords: keywordTokens.length,
			lenAbstract: abstractTokens.length,
			lenBody: bodyTokens.length,
			allTerms,
		});

		for (const term of allTerms) {
			this.df.set(term, (this.df.get(term) ?? 0) + 1);
		}
	}

	private recomputeStats(): void {
		const n = this.docs.size;
		if (n === 0) {
			this.avgLenTitle = 0;
			this.avgLenAliases = 0;
			this.avgLenKeywords = 0;
			this.avgLenAbstract = 0;
			this.avgLenBody = 0;
			return;
		}
		let sumT = 0;
		let sumA = 0;
		let sumK = 0;
		let sumAbs = 0;
		let sumBody = 0;
		for (const doc of this.docs.values()) {
			sumT += doc.lenTitle;
			sumA += doc.lenAliases;
			sumK += doc.lenKeywords;
			sumAbs += doc.lenAbstract;
			sumBody += doc.lenBody;
		}
		this.avgLenTitle = sumT / n;
		this.avgLenAliases = sumA / n;
		this.avgLenKeywords = sumK / n;
		this.avgLenAbstract = sumAbs / n;
		this.avgLenBody = sumBody / n;
	}

	search(
		rawQuery: string,
		options?: {
			category?: MemoryCategory;
			limit?: number;
			minScore?: number;
			skipFillers?: boolean;
		},
	): Bm25fSearchHit[] {
		if (this.docs.size === 0) return [];
		const skipFillers = options?.skipFillers !== false;
		if (skipFillers && isConversationalFiller(rawQuery)) return [];

		const queryTokens = Array.from(new Set(tokenizeBilingual(rawQuery))).slice(0, 24);
		if (queryTokens.length === 0) return [];

		const n = this.docs.size;
		const limit = Math.max(1, Math.min(50, Math.floor(options?.limit ?? 8)));
		const minScore = options?.minScore ?? 0;

		const scored: Array<{ doc: IndexedDoc; score: number }> = [];
		for (const doc of this.docs.values()) {
			if (options?.category && doc.entry.category !== options.category) continue;
			let score = 0;
			for (const term of queryTokens) {
				const tfT = doc.tfTitle.get(term) ?? 0;
				const tfA = doc.tfAliases.get(term) ?? 0;
				const tfK = doc.tfKeywords.get(term) ?? 0;
				const tfAbs = doc.tfAbstract.get(term) ?? 0;
				const tfB = doc.tfBody.get(term) ?? 0;
				if (tfT === 0 && tfA === 0 && tfK === 0 && tfAbs === 0 && tfB === 0) continue;

				const normT =
					tfT > 0 && this.avgLenTitle > 0
						? tfT / (1 - this.b.title + this.b.title * (doc.lenTitle / this.avgLenTitle))
						: tfT;
				const normA =
					tfA > 0 && this.avgLenAliases > 0
						? tfA / (1 - this.b.aliases + this.b.aliases * (doc.lenAliases / this.avgLenAliases))
						: tfA;
				const normK =
					tfK > 0 && this.avgLenKeywords > 0
						? tfK / (1 - this.b.keywords + this.b.keywords * (doc.lenKeywords / this.avgLenKeywords))
						: tfK;
				const normAbs =
					tfAbs > 0 && this.avgLenAbstract > 0
						? tfAbs / (1 - this.b.abstract + this.b.abstract * (doc.lenAbstract / this.avgLenAbstract))
						: tfAbs;
				const normB =
					tfB > 0 && this.avgLenBody > 0
						? tfB / (1 - this.b.body + this.b.body * (doc.lenBody / this.avgLenBody))
						: tfB;

				const pseudoTf =
					this.weights.title * normT +
					this.weights.aliases * normA +
					this.weights.keywords * normK +
					this.weights.abstract * normAbs +
					this.weights.body * normB;
				const docFreq = this.df.get(term) ?? 0;
				const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
				score += idf * ((pseudoTf * (this.k1 + 1)) / (pseudoTf + this.k1));
			}
			if (score > minScore) {
				scored.push({ doc, score });
			}
		}

		scored.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			return b.doc.entry.frontmatter.updatedAt.localeCompare(a.doc.entry.frontmatter.updatedAt);
		});

		return scored.slice(0, limit).map(({ doc, score }) => ({
			relativePath: doc.entry.relativePath,
			category: doc.entry.category,
			title: doc.entry.frontmatter.title,
			abstract: doc.entry.frontmatter.abstract,
			keywords: [...doc.entry.frontmatter.keywords],
			aliases: [...doc.entry.frontmatter.aliases],
			source: doc.entry.frontmatter.source,
			status: doc.entry.frontmatter.status,
			score: Number(score.toFixed(4)),
			...(doc.entry.frontmatter.key ? { key: doc.entry.frontmatter.key } : {}),
			...(typeof doc.entry.frontmatter.version === "number" ? { version: doc.entry.frontmatter.version } : {}),
			updatedAt: doc.entry.frontmatter.updatedAt,
		}));
	}
}
