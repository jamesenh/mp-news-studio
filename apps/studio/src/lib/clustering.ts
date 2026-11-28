/**
 * 轻量且保守的事件聚合：
 * - 先按主体/版本/实体词与关键词重叠度 + 72 小时时间窗匹配
 * - 不确定时独立成事件，供编辑在界面手动合并或拆分
 */

const STOP_WORDS = new Set([
	"the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "by", "at", "from",
	"is", "are", "was", "were", "be", "has", "have", "new", "now", "announcing", "introducing",
	"launch", "launches", "launched", "release", "releases", "released", "update", "updates",
	"using", "how", "why", "what", "when", "into", "about", "our", "your", "their", "this", "that",
	"发布", "推出", "更新", "新版", "正式", "体验", "评测", "解读", "如何", "什么", "值得", "公告",
]);

const KNOWN_ENTITIES = [
	"openai", "chatgpt", "gpt-5", "gpt-4", "gpt-4o", "o3", "o4", "sora", "codex",
	"anthropic", "claude", "claude-code", "sonnet", "opus", "haiku",
	"deepmind", "gemini", "gemma", "veo", "imagen", "alphaevolve",
	"deepseek", "qwen", "llama", "mistral", "grok", "xai",
	"huggingface", "transformers", "diffusers", "mcp", "cursor", "windsurf", "hermes",
];

export interface EventSignature {
	subject: string;
	action: string;
	tokens: Set<string>;
	entities: Set<string>;
}

export function tokenizeText(text: string): Set<string> {
	const lowered = text.toLowerCase();
	const tokens = new Set<string>();

	// 英文词、模型名、版本号（如 gpt-5.1 / claude-4 / v2.0 / 2.1.3）
	const latinMatches = lowered.match(/[a-z0-9][a-z0-9._-]{1,}/g) ?? [];
	for (const raw of latinMatches) {
		const clean = raw.replace(/^[._-]+|[._-]+$/g, "");
		if (clean.length >= 2 && !STOP_WORDS.has(clean)) {
			tokens.add(clean);
		}
	}

	// 中文连续片段做 2-gram 切分，覆盖常见中文新闻标题重叠
	const cjkChunks = lowered.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
	for (const chunk of cjkChunks) {
		if (chunk.length <= 4 && !STOP_WORDS.has(chunk)) {
			tokens.add(chunk);
		}
		for (let i = 0; i < chunk.length - 1; i++) {
			const gram = chunk.slice(i, i + 2);
			if (!STOP_WORDS.has(gram)) {
				tokens.add(gram);
			}
		}
	}

	return tokens;
}

export function extractEventSignature(title: string, summary: string = ""): EventSignature {
	const combined = `${title} ${summary.slice(0, 240)}`.toLowerCase();
	const titleTokens = tokenizeText(title);
	const entities = new Set<string>();

	for (const ent of KNOWN_ENTITIES) {
		if (combined.includes(ent)) {
			entities.add(ent);
		}
	}

	// 版本号（例如 v2.0 / 2.1.5 / 4.5）视为强实体特征
	const versions = combined.match(/\bv?\d+\.\d+(?:\.\d+)?\b/g) ?? [];
	for (const v of versions) {
		entities.add(v.replace(/^v/, ""));
	}

	const subject =
		Array.from(entities).slice(0, 2).join(" / ") ||
		Array.from(titleTokens).slice(0, 2).join(" ") ||
		title.slice(0, 24);

	let action = "news";
	if (/release|launch|announc|发布|推出|开源|上线/i.test(title)) {
		action = "release";
	} else if (/benchmark|review|experience|体验|实测|评测|对比/i.test(title)) {
		action = "review";
	} else if (/security|vuln|cve|漏洞|故障|outage|下线/i.test(title)) {
		action = "incident";
	}

	return { subject, action, tokens: titleTokens, entities };
}

export function computeEventSimilarity(a: EventSignature, b: EventSignature): number {
	const unionTokens = new Set([...a.tokens, ...b.tokens]);
	if (unionTokens.size === 0) return 0;

	let tokenOverlap = 0;
	for (const t of a.tokens) {
		if (b.tokens.has(t)) tokenOverlap++;
	}
	const tokenJaccard = tokenOverlap / unionTokens.size;

	let entityOverlap = 0;
	for (const e of a.entities) {
		if (b.entities.has(e)) entityOverlap++;
	}
	const entityUnion = new Set([...a.entities, ...b.entities]).size;
	const entityScore = entityUnion > 0 ? entityOverlap / entityUnion : 0;

	// 强命中：共享至少 2 个核心实体（如 "claude" + "2.0" 或 "openai" + "gpt-5"）且有标题词重叠
	if (entityOverlap >= 2 && tokenOverlap >= 1) {
		return Math.max(0.75, 0.5 * tokenJaccard + 0.5 * entityScore);
	}
	// 共享 1 个核心实体 + 显著标题词重叠
	if (entityOverlap >= 1 && tokenOverlap >= 2) {
		return 0.55 * tokenJaccard + 0.45 * entityScore;
	}
	return tokenJaccard;
}

export function passesKeywordFilter(
	title: string,
	summary: string,
	includeKeywords: string[],
	excludeKeywords: string[],
): boolean {
	const haystack = `${title}\n${summary}`.toLowerCase();

	for (const ex of excludeKeywords) {
		const needle = ex.trim().toLowerCase();
		if (needle && haystack.includes(needle)) {
			return false;
		}
	}

	const activeIncludes = includeKeywords.map((k) => k.trim().toLowerCase()).filter(Boolean);
	if (activeIncludes.length === 0) {
		return true;
	}
	return activeIncludes.some((needle) => haystack.includes(needle));
}
