/**
 * 模型适配层：支持任意 OpenAI 兼容接口（文字 /chat/completions 与图片 /images/generations）。
 * 当尚未配置 LLM_API_KEY / IMAGE_API_KEY 时，提供基于冻结证据快照的结构化兜底，
 * 保证全链路开发与跨端验收不依赖特定模型供应商。
 */

import { makeId } from "./time.ts";

export interface SnapshotItem {
	id: string;
	item_id: string;
	snapshot_title: string;
	snapshot_url: string;
	snapshot_source_name: string;
	snapshot_published_at: string | null;
	snapshot_summary: string;
	snapshot_evidence: Array<{ quote: string; locator?: string }>;
}

export interface ArticleBlock {
	id: string;
	type: "heading" | "paragraph" | "quote" | "list" | "image" | "divider";
	level?: number;
	text?: string;
	items?: string[];
	citation_item_ids?: string[];
	needs_verification?: string;
	asset_id?: string | null;
	image_prompt?: string;
	caption?: string;
	image_status?: "pending" | "ready" | "failed";
	image_error?: string | null;
}

export interface GeneratedDraftResult {
	title: string;
	digest: string;
	blocks: ArticleBlock[];
	cover_prompt: string;
	provider: "openai_compatible" | "structured_fallback";
}

export interface TopicBrief {
	id: string;
	title: string;
	angle: string;
	audience: string;
	article_type: string;
	image_requirements: string;
	writing_requirements: string;
}

function hasTextProvider(env: Env): boolean {
	return Boolean(env.LLM_API_BASE_URL?.trim() && env.LLM_API_KEY?.trim());
}

function hasImageProvider(env: Env): boolean {
	return Boolean(env.IMAGE_API_BASE_URL?.trim() && env.IMAGE_API_KEY?.trim());
}

function normalizeEndpoint(base: string, suffix: string): string {
	const cleaned = base.trim().replace(/\/+$/, "");
	if (cleaned.endsWith(suffix)) return cleaned;
	return `${cleaned}${suffix}`;
}

export async function suggestAngles(
	env: Env,
	items: Array<{ title: string; source_name: string; summary: string }>,
): Promise<Array<{ angle: string; article_type: string; audience: string; reason: string }>> {
	if (items.length === 0) return [];

	if (hasTextProvider(env)) {
		try {
			const endpoint = normalizeEndpoint(env.LLM_API_BASE_URL, "/chat/completions");
			const resp = await fetch(endpoint, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${env.LLM_API_KEY}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model: env.LLM_MODEL || "gpt-4.1-mini",
					temperature: 0.6,
					response_format: { type: "json_object" },
					messages: [
						{
							role: "system",
							content:
								'你是资深科技公众号主编。根据所选新闻素材给出 3 个有差异化的中文选题角度，严格返回 JSON：{"suggestions":[{"angle":"...","article_type":"analysis|roundup|deep_dive","audience":"...","reason":"..."}]}',
						},
						{
							role: "user",
							content: JSON.stringify(items.slice(0, 8)),
						},
					],
				}),
			});
			if (resp.ok) {
				const data = (await resp.json()) as {
					choices?: Array<{ message?: { content?: string } }>;
				};
				const content = data.choices?.[0]?.message?.content;
				if (content) {
					const parsed = JSON.parse(content) as {
						suggestions?: Array<{
							angle: string;
							article_type: string;
							audience: string;
							reason: string;
						}>;
					};
					if (Array.isArray(parsed.suggestions) && parsed.suggestions.length > 0) {
						return parsed.suggestions.slice(0, 4);
					}
				}
			}
		} catch (e) {
			console.error(JSON.stringify({ event: "suggest_angles_fallback", error: String(e) }));
		}
	}

	const firstTitle = items[0].title.slice(0, 32);
	if (items.length === 1) {
		return [
			{
				angle: `「${firstTitle}」实测与影响：老用户现在值得升级或跟进吗？`,
				article_type: "analysis",
				audience: "一线 AI 从业者与重度工具用户",
				reason: "单条核心动态最适合做决策向解读，直接回答值不值得用。",
			},
			{
				angle: `拆解「${firstTitle}」背后的技术路线与生态信号`,
				article_type: "deep_dive",
				audience: "AI 工程师与技术决策者",
				reason: "面向技术读者，聚焦架构变化、边界限制与落地成本。",
			},
		];
	}

	return [
		{
			angle: `交叉对比 ${items.length} 条动态：官方公告和社区反馈有哪些一致与分歧？`,
			article_type: "analysis",
			audience: "关注 AI 产品与工程实践的读者",
			reason: "多源对照能突出真实体感差异，避免单一官宣口吻。",
		},
		{
			angle: `今日 AI 圈早报：值得花 3 分钟看完的 ${items.length} 个关键变化`,
			article_type: "roundup",
			audience: "泛科技与 AI 行业读者",
			reason: "把多条独立事件串成一条清晰脉络，适合高频早报栏目。",
		},
		{
			angle: `从「${firstTitle}」等新动态看接下来 3 个月的工作流趋势`,
			article_type: "deep_dive",
			audience: "AI 产品经理与独立开发者",
			reason: "提炼跨事件共性趋势，给出可落地的动作清单。",
		},
	];
}

export async function generateStructuredDraft(
	env: Env,
	topic: TopicBrief,
	snapshotItems: SnapshotItem[],
): Promise<GeneratedDraftResult> {
	if (hasTextProvider(env)) {
		try {
			const endpoint = normalizeEndpoint(env.LLM_API_BASE_URL, "/chat/completions");
			const materialBrief = snapshotItems.map((it) => ({
				item_id: it.item_id,
				source: it.snapshot_source_name,
				title: it.snapshot_title,
				published_at: it.snapshot_published_at ?? "发布时间未知",
				summary: it.snapshot_summary,
				evidence: it.snapshot_evidence,
				url: it.snapshot_url,
			}));

			const systemPrompt = [
				"你是一名严谨的中文科技公众号编辑。请仅基于提供的素材快照撰写结构化公众号稿件。",
				"结合写作要求安排篇幅、结构、语言和配图，并遵守事实与引用要求。",
				"严格要求：",
				"1. 禁止编造素材里没有的日期、价格、跑分或引语；如素材之间存在矛盾或依据不足，在该段落的 needs_verification 字段明确标出待核实点。",
				"2. 每个包含事实陈述的 paragraph / quote 块必须填写 citation_item_ids（引用素材的 item_id 数组）。",
				"3. 文中安排 1~2 个 image 块，提供清晰的 image_prompt（用于生成手绘信息图/概念配图）与中文 caption。",
				'4. 仅返回合法 JSON：{"title":"<=32字标题","digest":"<=110字摘要","cover_prompt":"封面图英文/中文画面描述","blocks":[{"type":"heading|paragraph|quote|list|image","level":2,"text":"...","items":["..."],"citation_item_ids":["itm_..."],"needs_verification":"","image_prompt":"...","caption":"..."}]}',
			].join("\n");

			const resp = await fetch(endpoint, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${env.LLM_API_KEY}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model: env.LLM_MODEL || "gpt-4.1-mini",
					temperature: 0.5,
					response_format: { type: "json_object" },
					messages: [
						{ role: "system", content: systemPrompt },
						{
							role: "user",
							content: JSON.stringify({
								angle: topic.angle || topic.title,
								audience: topic.audience || "AI 行业与工程实践读者",
								article_type: topic.article_type,
								writing_requirements: topic.writing_requirements,
								image_requirements: topic.image_requirements || "简洁手绘信息图风格",
								materials: materialBrief,
							}),
						},
					],
				}),
			});

			if (resp.ok) {
				const data = (await resp.json()) as {
					choices?: Array<{ message?: { content?: string } }>;
				};
				const raw = data.choices?.[0]?.message?.content;
				if (raw) {
					const parsed = JSON.parse(raw) as {
						title?: string;
						digest?: string;
						cover_prompt?: string;
						blocks?: Array<Partial<ArticleBlock>>;
					};
					if (parsed.title && Array.isArray(parsed.blocks) && parsed.blocks.length > 0) {
						const validIds = new Set(snapshotItems.map((i) => i.item_id));
						const normalizedBlocks: ArticleBlock[] = parsed.blocks.map((b) => ({
							id: makeId("blk"),
							type: (b.type as ArticleBlock["type"]) || "paragraph",
							level: b.level,
							text: b.text,
							items: Array.isArray(b.items) ? b.items.map(String) : undefined,
							citation_item_ids: Array.isArray(b.citation_item_ids)
								? b.citation_item_ids.filter((id) => validIds.has(String(id)))
								: [],
							needs_verification: b.needs_verification || undefined,
							image_prompt: b.image_prompt,
							caption: b.caption,
							image_status: b.type === "image" ? "pending" : undefined,
						}));
						return {
							title: parsed.title.slice(0, 64),
							digest: (parsed.digest || "").slice(0, 120),
							blocks: normalizedBlocks,
							cover_prompt: parsed.cover_prompt || `${parsed.title} editorial cover`,
							provider: "openai_compatible",
						};
					}
				}
			}
		} catch (e) {
			console.error(JSON.stringify({ event: "llm_generate_fallback", error: String(e) }));
		}
	}

	// ---- 未配置外部 LLM Key 时的结构化证据兜底稿 ----
	const headline = (topic.angle || topic.title || snapshotItems[0]?.snapshot_title || "AI 圈子动态解读").slice(0, 48);
	const allIds = snapshotItems.map((s) => s.item_id);
	const missingDateItems = snapshotItems.filter((s) => !s.snapshot_published_at);

	const blocks: ArticleBlock[] = [
		{
			id: makeId("blk"),
			type: "heading",
			level: 2,
			text: "一、先看核心事实",
		},
		{
			id: makeId("blk"),
			type: "paragraph",
			text: `本次选题围绕「${topic.angle || topic.title}」，汇总了来自 ${Array.from(
				new Set(snapshotItems.map((s) => s.snapshot_source_name)),
			).join("、")} 的 ${snapshotItems.length} 份原始材料。面向读者：${topic.audience || "关注 AI 动态与工程实践的读者"}。`,
			citation_item_ids: allIds,
			needs_verification:
				missingDateItems.length > 0
					? `有 ${missingDateItems.length} 份素材缺少原始发布时间，正式发表前请核对时间线。`
					: undefined,
		},
		{
			id: makeId("blk"),
			type: "image",
			image_prompt: `${headline} — ${topic.image_requirements || "手绘信息图，梳理核心变化与时间线"}`,
			caption: "图 1：核心事件脉络与关键信息对比",
			image_status: "pending",
		},
	];

	for (let idx = 0; idx < snapshotItems.length; idx++) {
		const it = snapshotItems[idx];
		const dateLabel = it.snapshot_published_at
			? it.snapshot_published_at.slice(0, 10)
			: "发布时间未知";
		blocks.push({
			id: makeId("blk"),
			type: "heading",
			level: 2,
			text: `${idx + 2}、${it.snapshot_source_name}：${it.snapshot_title.slice(0, 36)}`,
		});
		blocks.push({
			id: makeId("blk"),
			type: "paragraph",
			text:
				it.snapshot_summary ||
				`该材料仅包含标题「${it.snapshot_title}」（${dateLabel}），建议编辑点开原文补充具体细节与数据。`,
			citation_item_ids: [it.item_id],
			needs_verification: !it.snapshot_summary
				? "该条素材目前仅有标题，缺少正文依据，请人工核对原文后再定稿。"
				: !it.snapshot_published_at
					? "该条素材发布时间未知，请核实原始发布日期。"
					: undefined,
		});
		if (it.snapshot_evidence.length > 0) {
			blocks.push({
				id: makeId("blk"),
				type: "quote",
				text: `原文摘录：${it.snapshot_evidence[0].quote}`,
				citation_item_ids: [it.item_id],
			});
		}
	}

	blocks.push({
		id: makeId("blk"),
		type: "heading",
		level: 2,
		text: "写在最后：给读者的判断建议",
	});
	blocks.push({
		id: makeId("blk"),
		type: "paragraph",
		text: "以上初稿基于冻结选材快照自动整理，各段落均保留了来源材料 ID。你可以在编辑页直接点击证据标签回溯原文，对任意段落单独重写，或将此选题交给 ChatGPT / Hermes 通过 MCP 做深度人味化改写。",
		citation_item_ids: allIds,
	});

	return {
		title: headline,
		digest: `基于 ${snapshotItems.length} 份一线来源整理的「${headline}」结构化解读草稿。`.slice(0, 120),
		blocks,
		cover_prompt: `${headline} — 封面视觉：${topic.image_requirements || "简洁现代科技手绘蓝调信息图"}`,
		provider: "structured_fallback",
	};
}

export async function rewriteSingleBlock(
	env: Env,
	block: ArticleBlock,
	instruction: string,
	snapshotItems: SnapshotItem[],
): Promise<{ text: string; needs_verification?: string }> {
	if (hasTextProvider(env)) {
		try {
			const endpoint = normalizeEndpoint(env.LLM_API_BASE_URL, "/chat/completions");
			const cited = snapshotItems.filter((s) => (block.citation_item_ids ?? []).includes(s.item_id));
			const resp = await fetch(endpoint, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${env.LLM_API_KEY}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					model: env.LLM_MODEL || "gpt-4.1-mini",
					temperature: 0.6,
					response_format: { type: "json_object" },
					messages: [
						{
							role: "system",
							content:
								'你是公众号编辑助手。按要求改写指定段落，不要捏造新事实。返回 JSON：{"text":"改写后正文","needs_verification":"如有依据不足写明，否则空串"}',
						},
						{
							role: "user",
							content: JSON.stringify({
								original_text: block.text ?? "",
								instruction,
								cited_materials: cited,
							}),
						},
					],
				}),
			});
			if (resp.ok) {
				const data = (await resp.json()) as {
					choices?: Array<{ message?: { content?: string } }>;
				};
				const parsed = JSON.parse(data.choices?.[0]?.message?.content ?? "{}") as {
					text?: string;
					needs_verification?: string;
				};
				if (parsed.text) {
					return {
						text: parsed.text,
						needs_verification: parsed.needs_verification || undefined,
					};
				}
			}
		} catch (e) {
			console.error(JSON.stringify({ event: "rewrite_block_fallback", error: String(e) }));
		}
	}

	const base = (block.text ?? "").trim();
	return {
		text: `${base}\n（已按「${instruction}」要求标记待润色；接入 OpenAI 兼容文字模型或通过 ChatGPT/Hermes MCP 即可自动完成深度改写。）`,
		needs_verification: block.needs_verification,
	};
}

export async function generateImageBytes(
	env: Env,
	params: {
		prompt: string;
		purpose: "cover" | "body";
		titleHint: string;
	},
): Promise<{ bytes: Uint8Array; mimeType: string; width: number; height: number }> {
	// 显式测试触发器：允许在验收测试中模拟单图失败以验证“单张图片失败可独立重做”
	if (params.prompt.includes("[SIMULATE_IMAGE_FAILURE]")) {
		throw new Error("Simulated single-image generation failure for recovery verification");
	}

	if (hasImageProvider(env)) {
		const endpoint = normalizeEndpoint(env.IMAGE_API_BASE_URL, "/images/generations");
		const size = params.purpose === "cover" ? "1536x1024" : "1024x1024";
		const resp = await fetch(endpoint, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${env.IMAGE_API_KEY}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: env.IMAGE_MODEL || "gpt-image-1",
				prompt: params.prompt,
				size,
				response_format: "b64_json",
			}),
		});
		if (!resp.ok) {
			throw new Error(`Image provider HTTP ${resp.status}: ${await resp.text()}`);
		}
		const payload = (await resp.json()) as {
			data?: Array<{ b64_json?: string; url?: string }>;
		};
		const first = payload.data?.[0];
		if (first?.b64_json) {
			const bin = atob(first.b64_json);
			const bytes = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
			return {
				bytes,
				mimeType: "image/png",
				width: params.purpose === "cover" ? 1536 : 1024,
				height: 1024,
			};
		}
		if (first?.url) {
			const imgResp = await fetch(first.url);
			if (!imgResp.ok) throw new Error(`Failed downloading generated image: ${imgResp.status}`);
			const buf = new Uint8Array(await imgResp.arrayBuffer());
			return {
				bytes: buf,
				mimeType: imgResp.headers.get("content-type") || "image/png",
				width: params.purpose === "cover" ? 1536 : 1024,
				height: 1024,
			};
		}
		throw new Error("Image provider returned neither b64_json nor url");
	}

	// ---- 未配置生图 API Key 时的精致 SVG 信息卡占位（存入 R2 私有桶，可站内预览与替换） ----
	const width = params.purpose === "cover" ? 900 : 800;
	const height = params.purpose === "cover" ? 383 : 450;
	const bg = params.purpose === "cover" ? "#eff6ff" : "#f8fafc";
	const accent = params.purpose === "cover" ? "#1d4ed8" : "#0f766e";
	const tag = params.purpose === "cover" ? "COVER VISUAL · 封面配图" : "INLINE FIGURE · 正文插图";

	const esc = (s: string) =>
		s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	const titleLine = esc(params.titleHint.slice(0, 34));
	const promptLine = esc(params.prompt.slice(0, 62));

	const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="${bg}" />
  <rect x="24" y="24" width="${width - 48}" height="${height - 48}" rx="18" fill="#ffffff" stroke="${accent}" stroke-width="3" />
  <rect x="48" y="48" width="230" height="34" rx="17" fill="${accent}" />
  <text x="68" y="70" fill="#ffffff" font-family="sans-serif" font-size="14" font-weight="700">${tag}</text>
  <text x="48" y="148" fill="#0f172a" font-family="sans-serif" font-size="28" font-weight="700">${titleLine}</text>
  <text x="48" y="200" fill="#475569" font-family="sans-serif" font-size="16">${promptLine}</text>
  <line x1="48" y1="${height - 86}" x2="${width - 48}" y2="${height - 86}" stroke="#e2e8f0" stroke-width="2" />
  <text x="48" y="${height - 54}" fill="#64748b" font-family="sans-serif" font-size="13">${esc(env.SITE_DOMAIN || "mp-studio")} · R2 Private Asset (可单图重做 / 上传替换 / 接 OpenAI 兼容生图模型)</text>
</svg>`;

	return {
		bytes: new TextEncoder().encode(svg),
		mimeType: "image/svg+xml",
		width,
		height,
	};
}
