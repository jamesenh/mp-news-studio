/**
 * 阶段 4 云端微信发布操作队列（D1 wechat_operations）：
 * - 编辑在网页点击「存入微信草稿箱 / 更新已同步草稿」时创建幂等操作记录；
 * - 独立微信发布服务使用 PUBLISHER_API_TOKEN 拉取待执行任务、读取该稿件正文与 R2 私有图，
 *   执行后回报 media_id / 远端冲突 / 结果待核对 / 错误原因。
 * - 发布身份最小权限：只能读取已显式提交发布操作所关联的稿件与图片资产。
 */

import { makeId, nowUtcIso } from "../lib/time.ts";
import { getArticleDetail, renderArticleWeChatHtml } from "./articles.ts";

export interface WeChatOperationRow {
	id: string;
	account_key: string;
	article_id: string;
	article_version: number;
	action: "draft_add" | "draft_update" | "free_publish";
	idempotency_key: string;
	status: string;
	draft_media_id: string | null;
	publish_id: string | null;
	article_url: string | null;
	error_code: string | null;
	error_message: string | null;
	result_json: string | null;
	created_at: string;
	updated_at: string;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function formatOp(row: WeChatOperationRow) {
	return {
		...row,
		result: parseJsonSafe<Record<string, unknown> | null>(row.result_json, null),
	};
}

export async function createPublishOperation(
	db: D1Database,
	input: {
		account_key?: string;
		default_account_key?: string;
		article_id: string;
		article_version?: number;
		action: "draft_add" | "draft_update" | "free_publish";
		conflict_resolution?: "abort" | "overwrite_remote";
	},
) {
	const accountKey = input.account_key?.trim() || input.default_account_key?.trim() || "default";
	const detail = await getArticleDetail(db, input.article_id);
	if (!detail || !detail.current) {
		throw new Error(`Article '${input.article_id}' not found`);
	}

	const version = input.article_version ?? detail.current_version;
	const action = input.action;
	if (action === "free_publish") {
		throw new Error("当前目标公众号按阶段 1 实测为仅草稿箱权限，请在微信公众平台后台完成发表。");
	}

	// 查找该稿件最近一次已同步成功的草稿 media_id（供 draft_update 复用）
	const prevSynced = await db
		.prepare(
			`SELECT draft_media_id FROM wechat_operations
			 WHERE account_key = ? AND article_id = ?
			   AND draft_media_id IS NOT NULL AND draft_media_id != ''
			 ORDER BY updated_at DESC LIMIT 1`,
		)
		.bind(accountKey, input.article_id)
		.first<{ draft_media_id: string }>();

	if (action === "draft_update" && !prevSynced?.draft_media_id) {
		throw new Error("该稿件尚未同步过微信草稿箱，请先执行「存入微信草稿箱」。");
	}

	const conflictMode = input.conflict_resolution === "overwrite_remote" ? "overwrite_remote" : "abort";
	const idemKey =
		action === "draft_update"
			? `${accountKey}:${input.article_id}:v${version}:draft_update:${conflictMode}`
			: `${accountKey}:${input.article_id}:v${version}:${action}`;

	// 幂等检查：相同账号 + 稿件版本 + 动作重复点击不产生第二笔操作
	const existing = await db
		.prepare(`SELECT * FROM wechat_operations WHERE idempotency_key = ?`)
		.bind(idemKey)
		.first<WeChatOperationRow>();

	if (existing) {
		if (parseJsonSafe<Record<string, unknown>>(existing.result_json, {}).handoff === true ||
			["queued", "running", "succeeded", "processing", "needs_reconciliation"].includes(existing.status)) {
			return { ...formatOp(existing), idempotent_replay: true };
		}
		// 若之前是 failed 或 conflict，重新入队允许恢复
		const now = nowUtcIso();
		await db
			.prepare(
				`UPDATE wechat_operations
				 SET status = 'queued', error_code = NULL, error_message = NULL,
				     result_json = ?, updated_at = ?
				 WHERE id = ? AND status IN ('failed', 'conflict')
				 AND NOT EXISTS (SELECT 1 FROM wechat_operations h WHERE h.account_key = wechat_operations.account_key
				   AND h.article_id = wechat_operations.article_id AND h.status IN ('running', 'needs_reconciliation')
				   AND json_extract(h.result_json, '$.handoff') = 1)`,
			)
			.bind(
				JSON.stringify({
					ui_status: "等待发布服务领取",
					conflict_resolution: conflictMode,
				}),
				now,
				existing.id,
			)
			.run();
		const refreshed = await db
			.prepare(`SELECT * FROM wechat_operations WHERE id = ?`)
			.bind(existing.id)
			.first<WeChatOperationRow>();
		return { ...formatOp(refreshed!), idempotent_replay: false };
	}

	const opId = makeId("wxop");
	const now = nowUtcIso();
	const inserted = await db
		.prepare(
			`INSERT INTO wechat_operations (
				id, account_key, article_id, article_version, action, idempotency_key,
				status, draft_media_id, result_json, created_at, updated_at
			) SELECT ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ? WHERE NOT EXISTS (
				SELECT 1 FROM wechat_operations h WHERE h.account_key = ? AND h.article_id = ?
				AND h.status IN ('running', 'needs_reconciliation') AND json_extract(h.result_json, '$.handoff') = 1
			) ON CONFLICT(idempotency_key) DO NOTHING`,
		)
		.bind(
			opId,
			accountKey,
			input.article_id,
			version,
			action,
			idemKey,
			prevSynced?.draft_media_id ?? null,
			JSON.stringify({
				ui_status: "等待发布服务领取",
				conflict_resolution: conflictMode,
			}),
			now,
			now,
			accountKey,
			input.article_id,
		)
		.run();

	const created = await db
		.prepare(`SELECT * FROM wechat_operations WHERE idempotency_key = ?`)
		.bind(idemKey)
		.first<WeChatOperationRow>();
	if (!created) throw new Error("这篇稿件正在同步或等待人工核对。");
	return { ...formatOp(created), idempotent_replay: (inserted.meta?.changes ?? 0) === 0 };
}

export async function listArticlePublishOperations(db: D1Database, articleId: string) {
	const res = await db
		.prepare(
			`SELECT * FROM wechat_operations
			 WHERE article_id = ?
			 ORDER BY created_at DESC LIMIT 20`,
		)
		.bind(articleId)
		.all<WeChatOperationRow>();
	return (res.results ?? []).map(formatOp);
}

/**
 * 供本地微信发布服务原子领取一笔待执行的发布操作，并打包该版本稿件正文与关联资产清单。
 */
export async function claimNextPublishOperation(db: D1Database, publisherId: string) {
	const candidate = await db
		.prepare(
			`SELECT * FROM wechat_operations
			 WHERE status = 'queued'
			 ORDER BY created_at ASC LIMIT 1`,
		)
		.first<WeChatOperationRow>();

	if (!candidate) return null;

	const now = nowUtcIso();
	const prevResult = parseJsonSafe<Record<string, unknown>>(candidate.result_json, {});
	const claimed = await db
		.prepare(
			`UPDATE wechat_operations
			 SET status = 'running',
			     result_json = ?,
			     updated_at = ?
			 WHERE id = ? AND status = 'queued'`,
		)
		.bind(
			JSON.stringify({
				...prevResult,
				ui_status: "发布服务同步中",
				claimed_by: publisherId,
				claimed_at: now,
			}),
			now,
			candidate.id,
		)
		.run();

	if ((claimed.meta?.changes ?? 0) === 0) {
		return null;
	}

	return buildPublishTask(db, candidate);
}

export async function buildPublishTask(db: D1Database, candidate: WeChatOperationRow) {
	const prevResult = parseJsonSafe<Record<string, unknown>>(candidate.result_json, {});
	const ver = await db
		.prepare(`SELECT * FROM article_versions WHERE article_id = ? AND version = ?`)
		.bind(candidate.article_id, candidate.article_version)
		.first<Record<string, unknown>>();

	if (!ver) {
		await db
			.prepare(
				`UPDATE wechat_operations
				 SET status = 'failed', error_code = 'VERSION_NOT_FOUND', error_message = ?, updated_at = ?
				 WHERE id = ?`,
			)
			.bind(`Article version v${candidate.article_version} not found`, nowUtcIso(), candidate.id)
			.run();
		return null;
	}

	const blocks = parseJsonSafe<Array<Record<string, unknown>>>(ver.blocks_json as string, []);
	const publicSources = parseJsonSafe<Array<{ title: string; url: string; source?: string }>>(
		ver.public_sources_json as string,
		[],
	);

	// 收集该版本引用的所有 R2 asset_id
	const assetIds = new Set<string>();
	const coverAssetId = ver.cover_asset_id ? String(ver.cover_asset_id) : null;
	if (coverAssetId) assetIds.add(coverAssetId);
	for (const b of blocks) {
		if (b.type === "image" && typeof b.asset_id === "string" && b.asset_id) {
			assetIds.add(b.asset_id);
		}
	}

	const assetsMeta: Array<{ id: string; purpose: string; mime_type: string }> = [];
	if (assetIds.size > 0) {
		const idList = Array.from(assetIds);
		const ph = idList.map(() => "?").join(",");
		const rows = await db
			.prepare(`SELECT id, purpose, mime_type FROM assets WHERE id IN (${ph})`)
			.bind(...idList)
			.all<{ id: string; purpose: string; mime_type: string }>();
		assetsMeta.push(...(rows.results ?? []));
	}

	const formalHtml = renderArticleWeChatHtml(blocks as never, publicSources, {
		includeEvidenceMarkers: false,
		assetUrlResolver: (id) => `asset://${id}`,
	});

	return {
		operation_id: candidate.id,
		idempotency_key: candidate.idempotency_key,
		account_key: candidate.account_key,
		article_id: candidate.article_id,
		article_version: candidate.article_version,
		action: candidate.action,
		draft_media_id: candidate.draft_media_id,
		conflict_resolution: String(prevResult.conflict_resolution ?? "abort"),
		article: {
			title: String(ver.title ?? ""),
			digest: String(ver.digest ?? ""),
			cover_asset_id: coverAssetId,
			blocks,
			public_sources: publicSources,
			formal_html: formalHtml,
		},
		assets: assetsMeta,
	};
}

/**
 * 校验发布身份是否被授权读取指定 asset_id（最小权限：仅限某笔已提交发布的稿件所关联资产）。
 */
export async function isAssetAuthorizedForPublisher(db: D1Database, assetId: string): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT a.id FROM assets a
			 JOIN wechat_operations op ON op.article_id = a.article_id
			 WHERE a.id = ?
			 LIMIT 1`,
		)
		.bind(assetId)
		.first<{ id: string }>();
	return Boolean(row);
}

export async function reportPublishOperationResult(
	db: D1Database,
	operationId: string,
	report: {
		status: "succeeded" | "failed" | "conflict" | "needs_reconciliation" | "processing";
		draft_media_id?: string | null;
		publish_id?: string | null;
		article_url?: string | null;
		error_code?: string | null;
		error_message?: string | null;
		result?: Record<string, unknown> | null;
	},
) {
	const existing = await db
		.prepare(`SELECT * FROM wechat_operations WHERE id = ?`)
		.bind(operationId)
		.first<WeChatOperationRow>();
	if (!existing) return null;
	const previous = parseJsonSafe<Record<string, unknown>>(existing.result_json, {});
	const handoff = previous.handoff === true;
	if (handoff && existing.status !== "running") return formatOp(existing);
	const result = handoff ? { ...report.result, handoff: true } : report.result;

	const now = nowUtcIso();
	const written = await db
		.prepare(
			`UPDATE wechat_operations
			 SET status = ?,
			     draft_media_id = COALESCE(?, draft_media_id),
			     publish_id = COALESCE(?, publish_id),
			     article_url = COALESCE(?, article_url),
			     error_code = ?,
			     error_message = ?,
			     result_json = COALESCE(?, result_json),
			     updated_at = ?
			 WHERE id = ? AND (? = 0 OR status = 'running')`,
		)
		.bind(
			report.status,
			report.draft_media_id ?? null,
			report.publish_id ?? null,
			report.article_url ?? null,
			report.error_code ?? null,
			report.error_message ?? null,
			result ? JSON.stringify(result) : null,
			now,
			operationId,
			handoff ? 1 : 0,
		)
		.run();

	if (report.status === "succeeded" && (written.meta?.changes ?? 0) > 0) {
		await db
			.prepare(`UPDATE articles SET status = 'synced_draft', updated_at = ? WHERE id = ? AND current_version = ?`)
			.bind(now, existing.article_id, existing.article_version)
			.run();
	}

	const updated = await db
		.prepare(`SELECT * FROM wechat_operations WHERE id = ?`)
		.bind(operationId)
		.first<WeChatOperationRow>();
	return formatOp(updated!);
}
