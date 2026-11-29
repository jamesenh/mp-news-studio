/**
 * 选题快照、稿件多版本管理（乐观锁冲突保护 + 后台/外部 Agent 候选版本）与微信版式统一渲染。
 */

import type { ArticleBlock, SnapshotItem, TopicBrief } from "../lib/ai_provider.ts";
import { makeId, nowUtcIso } from "../lib/time.ts";

export class VersionConflictError extends Error {
	currentVersion: number;
	constructor(message: string, currentVersion: number) {
		super(message);
		this.name = "VersionConflictError";
		this.currentVersion = currentVersion;
	}
}

export class ArticleVersionNotFoundError extends Error {
	constructor(articleId: string, version: number) {
		super(`Version v${version} not found for article '${articleId}'`);
		this.name = "ArticleVersionNotFoundError";
	}
}

export interface ArticleVersionRow {
	id: string;
	article_id: string;
	version: number;
	base_version: number | null;
	is_candidate: number;
	title: string;
	digest: string;
	cover_asset_id: string | null;
	blocks_json: string;
	public_sources_json: string;
	created_by: string;
	created_at: string;
}

export interface PublicSource {
	title: string;
	url: string;
	source?: string;
}

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

export async function getTopicWithSnapshot(
	db: D1Database,
	topicId: string,
): Promise<{ topic: TopicBrief; inputs: SnapshotItem[] } | null> {
	const topic = await db
		.prepare(`SELECT id, title, angle, audience, article_type, image_requirements, writing_requirements
		          FROM topics WHERE id = ?`)
		.bind(topicId)
		.first<TopicBrief>();
	if (!topic) return null;

	const rows = await db
		.prepare(`SELECT * FROM topic_inputs WHERE topic_id = ? ORDER BY created_at ASC`)
		.bind(topicId)
		.all<Record<string, unknown>>();

	const inputs: SnapshotItem[] = (rows.results ?? []).map((r) => ({
		id: String(r.id),
		item_id: String(r.item_id),
		snapshot_title: String(r.snapshot_title),
		snapshot_url: String(r.snapshot_url),
		snapshot_source_name: String(r.snapshot_source_name),
		snapshot_published_at: r.snapshot_published_at ? String(r.snapshot_published_at) : null,
		snapshot_summary: String(r.snapshot_summary ?? ""),
		snapshot_evidence: safeJson<Array<{ quote: string; locator?: string }>>(
			r.snapshot_evidence_json as string,
			[],
		),
	}));

	return { topic, inputs };
}

export async function freezeItemsIntoTopic(
	db: D1Database,
	topicId: string,
	itemIds: string[],
): Promise<SnapshotItem[]> {
	const uniqueIds = Array.from(new Set(itemIds.map((x) => x.trim()).filter(Boolean)));
	if (uniqueIds.length === 0) return [];

	const now = nowUtcIso();
	const placeholders = uniqueIds.map(() => "?").join(",");
	const rows = await db
		.prepare(
			`SELECT id, title, original_url, source_name, published_at, summary, evidence_json
			 FROM items WHERE id IN (${placeholders})`,
		)
		.bind(...uniqueIds)
		.all<Record<string, unknown>>();

	for (const item of rows.results ?? []) {
		await db
			.prepare(
				`INSERT OR IGNORE INTO topic_inputs (
					id, topic_id, item_id, snapshot_title, snapshot_url,
					snapshot_source_name, snapshot_published_at, snapshot_summary,
					snapshot_evidence_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				makeId("tin"),
				topicId,
				String(item.id),
				String(item.title),
				String(item.original_url),
				String(item.source_name),
				item.published_at ? String(item.published_at) : null,
				String(item.summary ?? ""),
				String(item.evidence_json ?? "[]"),
				now,
			)
			.run();
	}

	const snap = await getTopicWithSnapshot(db, topicId);
	return snap?.inputs ?? [];
}

export async function createTopicArticleAndJob(
	env: Env,
	input: {
		circle_id?: string | null;
		item_ids: string[];
		title?: string;
		angle: string;
		audience?: string;
		article_type?: string;
		image_requirements?: string;
		writing_requirements?: string;
		execution_mode?: "workflow" | "external_agent";
	},
) {
	if (!Array.isArray(input.item_ids) || input.item_ids.length === 0) {
		throw new Error("At least one item_id must be selected to create a topic snapshot");
	}

	const now = nowUtcIso();
	const topicId = makeId("top");
	const articleId = makeId("art");
	const jobId = makeId("gjob");
	const mode = input.execution_mode === "external_agent" ? "external_agent" : "workflow";
	const topicTitle = (input.title?.trim() || input.angle.trim() || "未命名选题").slice(0, 80);

	await env.DB.prepare(
		`INSERT INTO topics (
			id, circle_id, title, angle, audience, article_type, image_requirements, writing_requirements,
			status, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'frozen', ?, ?)`,
	)
		.bind(
			topicId,
			input.circle_id ?? null,
			topicTitle,
			input.angle.trim(),
			(input.audience ?? "").trim(),
			input.article_type ?? "analysis",
			(input.image_requirements ?? "").trim(),
			(input.writing_requirements ?? "").trim(),
			now,
			now,
		)
		.run();

	const frozenInputs = await freezeItemsIntoTopic(env.DB, topicId, input.item_ids);
	if (frozenInputs.length === 0) {
		throw new Error("None of the specified item_ids exist in D1");
	}

	await env.DB.prepare(
		`INSERT INTO articles (id, topic_id, current_version, status, created_at, updated_at)
		 VALUES (?, ?, 1, 'generating', ?, ?)`,
	)
		.bind(articleId, topicId, now, now)
		.run();

	const initialSources: PublicSource[] = frozenInputs.map((f) => ({
		title: f.snapshot_title,
		url: f.snapshot_url,
		source: f.snapshot_source_name,
	}));

	// 创建 v1 初始占位版本，方便手机端立刻打开/离开并在任意端续改
	await env.DB.prepare(
		`INSERT INTO article_versions (
			id, article_id, version, base_version, is_candidate, title, digest,
			cover_asset_id, blocks_json, public_sources_json, created_by, created_at
		) VALUES (?, ?, 1, NULL, 0, ?, '', NULL, '[]', ?, 'editor', ?)`,
	)
		.bind(makeId("aver"), articleId, topicTitle, JSON.stringify(initialSources), now)
		.run();

	const initialStatus = mode === "external_agent" ? "awaiting_agent" : "queued";
	const initialStep = mode === "external_agent" ? "awaiting_agent" : "queued";

	await env.DB.prepare(
		`INSERT INTO generation_jobs (
			id, topic_id, article_id, base_version, job_type, status, current_step,
			created_at, updated_at
		) VALUES (?, ?, ?, 1, 'full_draft', ?, ?, ?, ?)`,
	)
		.bind(jobId, topicId, articleId, initialStatus, initialStep, now, now)
		.run();

	let workflowInstanceId: string | null = null;
	if (mode === "workflow") {
		const instance = await env.ARTICLE_WORKFLOW.create({
			id: jobId,
			params: {
				job_id: jobId,
				job_type: "full_draft",
				topic_id: topicId,
				article_id: articleId,
				base_version: 1,
			},
		});
		workflowInstanceId = instance.id;
		await env.DB.prepare(
			`UPDATE generation_jobs SET workflow_instance_id = ?, updated_at = ? WHERE id = ?`,
		)
			.bind(workflowInstanceId, nowUtcIso(), jobId)
			.run();
	}

	return {
		topic_id: topicId,
		article_id: articleId,
		job_id: jobId,
		workflow_instance_id: workflowInstanceId,
		execution_mode: mode,
		status: initialStatus,
		current_version: 1,
		frozen_input_count: frozenInputs.length,
	};
}

export async function getArticleDetail(db: D1Database, articleId: string, requestedVersion?: number) {
	const art = await db
		.prepare(`SELECT * FROM articles WHERE id = ?`)
		.bind(articleId)
		.first<{ id: string; topic_id: string | null; current_version: number; status: string; created_at: string; updated_at: string }>();
	if (!art) return null;

	const versionsRes = await db
		.prepare(`SELECT * FROM article_versions WHERE article_id = ? ORDER BY version DESC`)
		.bind(articleId)
		.all<ArticleVersionRow>();
	const versions = versionsRes.results ?? [];
	const requestedRow = requestedVersion === undefined
		? undefined
		: versions.find((version) => version.version === requestedVersion);
	if (requestedVersion !== undefined && !requestedRow) {
		throw new ArticleVersionNotFoundError(articleId, requestedVersion);
	}

	const currentRow =
		versions.find((v) => v.version === art.current_version) ?? versions[0] ?? null;

	const candidates = versions
		.filter((v) => v.is_candidate === 1 && v.version > art.current_version)
		.map(formatVersion);

	const jobsRes = await db
		.prepare(`SELECT * FROM generation_jobs WHERE article_id = ? ORDER BY created_at DESC LIMIT 20`)
		.bind(articleId)
		.all<Record<string, unknown>>();

	const topicSnap = art.topic_id ? await getTopicWithSnapshot(db, art.topic_id) : null;

	return {
		id: art.id,
		topic_id: art.topic_id,
		current_version: art.current_version,
		status: art.status,
		created_at: art.created_at,
		updated_at: art.updated_at,
		current: currentRow ? formatVersion(currentRow) : null,
		...(requestedRow ? { requested_draft: formatVersion(requestedRow) } : {}),
		candidates,
		versions: versions.map((v) => ({
			version: v.version,
			base_version: v.base_version,
			is_candidate: Boolean(v.is_candidate),
			title: v.title,
			created_by: v.created_by,
			created_at: v.created_at,
		})),
		topic: topicSnap?.topic ?? null,
		snapshot_inputs: topicSnap?.inputs ?? [],
		generation_jobs: (jobsRes.results ?? []).map((j) => ({
			...j,
			result: safeJson(j.result_json as string, null),
		})),
	};
}

function formatVersion(v: ArticleVersionRow) {
	return {
		id: v.id,
		article_id: v.article_id,
		version: v.version,
		base_version: v.base_version,
		is_candidate: Boolean(v.is_candidate),
		title: v.title,
		digest: v.digest,
		cover_asset_id: v.cover_asset_id,
		blocks: safeJson<ArticleBlock[]>(v.blocks_json, []),
		public_sources: safeJson<PublicSource[]>(v.public_sources_json, []),
		created_by: v.created_by,
		created_at: v.created_at,
	};
}

export async function listArticles(db: D1Database, limit: number = 30) {
	const rows = await db
		.prepare(
			`SELECT
				a.id, a.topic_id, a.current_version, a.status, a.created_at, a.updated_at,
				v.title, v.digest, v.cover_asset_id, v.created_by,
				(SELECT COUNT(*) FROM article_versions cv WHERE cv.article_id = a.id AND cv.is_candidate = 1 AND cv.version > a.current_version) AS candidate_count,
				(SELECT status FROM generation_jobs gj WHERE gj.article_id = a.id ORDER BY gj.created_at DESC LIMIT 1) AS latest_job_status
			 FROM articles a
			 LEFT JOIN article_versions v ON v.article_id = a.id AND v.version = a.current_version
			 ORDER BY a.updated_at DESC
			 LIMIT ?`,
		)
		.bind(Math.min(Math.max(limit, 1), 100))
		.all<Record<string, unknown>>();
	return rows.results ?? [];
}

/**
 * 保存新版本：
 * - mode = 'editor'：严格校验 base_version === current_version；不一致时抛 VersionConflictError (409)，
 *   除非 editor 明确传 force_keep_mine = true 强行基于最新版本号另存。
 * - mode = 'background'（Workflow 或外部 Agent）：起始版本已变化或明确要求 as_candidate 时，保存为候选版本。
 */
export async function saveArticleVersion(
	db: D1Database,
	articleId: string,
	input: {
		base_version: number;
		title: string;
		digest: string;
		cover_asset_id?: string | null;
		blocks: ArticleBlock[];
		public_sources?: PublicSource[];
		created_by: string;
		mode: "editor" | "background";
		force_keep_mine?: boolean;
		as_candidate?: boolean;
	},
) {
	const now = nowUtcIso();
	const versionId = makeId("aver");
	const isBackground = input.mode === "background";
	const asCandidate = isBackground && input.as_candidate === true;

	// 在同一批事务中检查起始版本、分配版本号并更新当前指针。
	const [insert, update] = await db.batch<Record<string, number>>([
		db.prepare(`INSERT INTO article_versions (
				id, article_id, version, base_version, is_candidate, title, digest,
				cover_asset_id, blocks_json, public_sources_json, created_by, created_at
			)
			SELECT ?, a.id,
			       COALESCE((SELECT MAX(v.version) FROM article_versions v WHERE v.article_id = a.id), a.current_version) + 1,
			       ?, CASE WHEN ? OR (? AND a.current_version <> ?) THEN 1 ELSE 0 END,
			       ?, ?, CASE WHEN ? THEN ? ELSE inherited.cover_asset_id END,
			       ?, COALESCE(?, inherited.public_sources_json, '[]'), ?, ?
			FROM articles a
			LEFT JOIN article_versions inherited ON inherited.article_id = a.id
			  AND inherited.version = CASE WHEN ? THEN ? ELSE a.current_version END
			WHERE a.id = ? AND (? OR a.current_version = ?) AND (NOT ? OR inherited.id IS NOT NULL)
			RETURNING version, is_candidate`)
			.bind(
				versionId,
				input.base_version,
				Number(asCandidate),
				Number(isBackground),
				input.base_version,
				input.title.slice(0, 64),
				input.digest.slice(0, 120),
				Number(input.cover_asset_id !== undefined),
				input.cover_asset_id ?? null,
				JSON.stringify(input.blocks),
				input.public_sources === undefined ? null : JSON.stringify(input.public_sources),
				input.created_by,
				now,
				Number(asCandidate),
				input.base_version,
				articleId,
				Number(isBackground || Boolean(input.force_keep_mine)),
				input.base_version,
				Number(asCandidate),
			),
		db.prepare(`UPDATE articles
			SET current_version = CASE WHEN v.is_candidate = 0 THEN v.version ELSE articles.current_version END,
			    status = CASE WHEN v.is_candidate = 0 THEN 'draft' ELSE articles.status END,
			    updated_at = ?
			FROM article_versions v
			WHERE articles.id = ? AND v.article_id = articles.id AND v.id = ?
			RETURNING current_version`)
			.bind(now, articleId, versionId),
	]);

	const saved = insert.results[0];
	if (!saved) {
		const art = await db.prepare(`SELECT current_version FROM articles WHERE id = ?`)
			.bind(articleId)
			.first<{ current_version: number }>();
		if (!art) throw new Error(`Article '${articleId}' not found`);
		if (asCandidate) throw new ArticleVersionNotFoundError(articleId, input.base_version);
		throw new VersionConflictError(
			`版本冲突：你基于 v${input.base_version} 修改，但服务端最新已是 v${art.current_version}。请刷新对比或选择保留你的修改。`,
			art.current_version,
		);
	}

	return {
		article_id: articleId,
		version: saved.version,
		current_version: update.results[0].current_version,
		is_candidate: Boolean(saved.is_candidate),
	};
}

export async function adoptCandidateVersion(db: D1Database, articleId: string, version: number, baseVersion?: number) {
	const [update] = await db.batch([
		db.prepare(`UPDATE articles SET current_version = ?, status = 'draft', updated_at = ?
			WHERE id = ? AND current_version = COALESCE(?, current_version)
			  AND EXISTS (SELECT 1 FROM article_versions WHERE article_id = ? AND version = ?)`)
			.bind(version, nowUtcIso(), articleId, baseVersion ?? null, articleId, version),
		db.prepare(`UPDATE article_versions SET is_candidate = 0
			WHERE article_id = ? AND version = ?
			  AND EXISTS (SELECT 1 FROM articles WHERE id = ? AND current_version = ?)`)
			.bind(articleId, version, articleId, version),
	]);
	if (!update.meta.changes) {
		const art = await db.prepare(`SELECT current_version FROM articles WHERE id = ?`)
			.bind(articleId)
			.first<{ current_version: number }>();
		if (art && baseVersion !== undefined && art.current_version !== baseVersion) {
			throw new VersionConflictError(`当前稿件已更新到 v${art.current_version}，请重新打开后采纳候选稿。`, art.current_version);
		}
		throw new ArticleVersionNotFoundError(articleId, version);
	}
	return { article_id: articleId, current_version: version };
}

/**
 * 从同一份 blocks 渲染微信预览 HTML 与正式可发表内联 HTML：
 * - includeEvidenceMarkers = false 时完全剥离审稿证据标记与待核实提示，确保正式微信稿干净；
 * - 图片地址使用稳定占位 asset://<asset_id>（预览时可替换为鉴权预览 URL）。
 */
export function renderArticleWeChatHtml(
	blocks: ArticleBlock[],
	publicSources: PublicSource[],
	options: {
		assetUrlResolver?: (assetId: string) => string;
		includeEvidenceMarkers?: boolean;
	} = {},
): string {
	const esc = (s: string) =>
		s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	const accent = "#1d4ed8";
	const parts: string[] = [
		`<section style="font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Helvetica Neue',sans-serif;font-size:15px;line-height:1.8;color:#1f2937;letter-spacing:0.3px;">`,
	];

	for (const blk of blocks) {
		if (blk.type === "heading") {
			const txt = esc(blk.text ?? "");
			if ((blk.level ?? 2) <= 2) {
				parts.push(
					`<h2 style="margin:26px 0 12px;padding-left:10px;border-left:4px solid ${accent};font-size:18px;font-weight:700;color:#111827;line-height:1.4;">${txt}</h2>`,
				);
			} else {
				parts.push(
					`<h3 style="margin:20px 0 8px;font-size:16px;font-weight:700;color:#1f2937;line-height:1.45;">${txt}</h3>`,
				);
			}
		} else if (blk.type === "paragraph") {
			parts.push(`<p style="margin:0 0 16px;text-align:justify;">${esc(blk.text ?? "")}</p>`);
		} else if (blk.type === "quote") {
			parts.push(
				`<blockquote style="margin:18px 0;padding:12px 16px;background:#f8fafc;border-left:3px solid ${accent};color:#374151;font-size:14px;line-height:1.7;">${esc(blk.text ?? "")}</blockquote>`,
			);
		} else if (blk.type === "list") {
			const lis = (blk.items ?? []).map((it) => `<li style="margin:6px 0;">${esc(it)}</li>`).join("");
			parts.push(`<ul style="margin:12px 0 16px;padding-left:22px;">${lis}</ul>`);
		} else if (blk.type === "image") {
			const src = blk.asset_id
				? options.assetUrlResolver
					? options.assetUrlResolver(blk.asset_id)
					: `asset://${blk.asset_id}`
				: "";
			const cap = blk.caption
				? `<p style="margin:8px 0 0;text-align:center;font-size:12px;color:#6b7280;">${esc(blk.caption)}</p>`
				: "";
			if (src) {
				parts.push(
					`<section style="margin:20px 0;text-align:center;"><img src="${esc(src)}" alt="${esc(blk.caption || "配图")}" style="display:block;max-width:100%;height:auto;margin:0 auto;border-radius:6px;" />${cap}</section>`,
				);
			} else {
				parts.push(
					`<section style="margin:20px 0;padding:18px;background:#f1f5f9;border-radius:8px;text-align:center;font-size:13px;color:#64748b;">[配图占位：${esc(blk.image_status === "failed" ? "生成失败，可单独重做" : blk.caption || "待生成")}]</section>`,
				);
			}
		} else if (blk.type === "divider") {
			parts.push(`<p style="margin:22px 0;text-align:center;color:#9ca3af;letter-spacing:6px;">● ● ●</p>`);
		}

		if (options.includeEvidenceMarkers && blk.needs_verification) {
			parts.push(
				`<p style="margin:-8px 0 14px;padding:6px 10px;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;font-size:12px;color:#92400e;">⚠ 待核实：${esc(blk.needs_verification)}</p>`,
			);
		}
	}

	if (publicSources.length > 0) {
		const rows = publicSources
			.map(
				(s, i) =>
					`<p style="margin:4px 0;font-size:12px;color:#6b7280;word-break:break-all;">[${i + 1}] ${esc(s.title)}${s.url ? ` (${esc(s.url)})` : ""}</p>`,
			)
			.join("");
		parts.push(
			`<section style="margin-top:28px;padding-top:14px;border-top:1px solid #e5e7eb;"><p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#4b5563;">公开参考来源</p>${rows}</section>`,
		);
	}

	parts.push("</section>");
	return parts.join("\n");
}
