/**
 * 外部采集 Agent 接入契约实现（同时服务 HTTP 接口与 MCP 工具）：
 * - submitNewsItems: 将 Agent 自主采集的新闻直接写入圈子
 * - claimJob: 原子领取一项任务（支持能力过滤与过期租约接管）；无任务返回 null（HTTP 204）
 * - submitJobItems: 校验租约（过期/转交抛 LeaseConflictError -> HTTP 409）、按 batch_id 幂等、
 *   URL 规范化去重、关键词过滤、事件聚合
 * - finishJob: 校验租约（允许重复确认幂等），成功推进游标，失败记录错误并保留可恢复进度
 */

import {
	computeEventSimilarity,
	extractEventSignature,
	passesKeywordFilter,
} from "../lib/clustering.ts";
import {
	addMinutesUtcIso,
	addSecondsUtcIso,
	makeId,
	normalizeUtcTimestamp,
	nowUtcIso,
} from "../lib/time.ts";
import { canonicalizeUrl } from "../lib/url.ts";
import { parseSourceObservations, recordSourceObservations } from "./collection-guide.ts";

export class LeaseConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LeaseConflictError";
	}
}

export class JobNotFoundError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "JobNotFoundError";
	}
}

export interface ClaimJobOptions {
	agentId: string;
	capabilities?: string[]; // 例如 ["hermes"] / ["dot"] / ["rss","atom"]
	leaseSeconds?: number;
}

export interface ClaimedJobPayload {
	job_id: string;
	lease_token: string;
	lease_expires_at: string;
	attempt_count: number;
	window_start: string;
	window_end: string;
	last_cursor: string | null;
	circle: {
		id: string;
		slug: string;
		name: string;
	};
	source: {
		id: string;
		slug: string;
		name: string;
		url: string;
		source_type: string;
		collector_capability: string;
		config: Record<string, unknown>;
	};
	keywords: {
		include: string[];
		exclude: string[];
	};
}

export interface EvidenceSnippet {
	quote: string;
	locator?: string;
}

export interface IngestItemInput {
	url: string;
	title: string;
	published_at?: string | null;
	summary?: string;
	evidence?: EvidenceSnippet[];
	coverage?: "full" | "summary_only" | "title_only";
	raw_meta?: Record<string, unknown>;
}

interface IngestItemsResult {
	received: number;
	accepted: number;
	filtered_out: number;
	deduplicated: number;
	created_items: number;
	events_created: number;
	events_merged: number;
	item_ids: string[];
}

export interface SubmitItemsResult extends IngestItemsResult {
	job_id: string;
	batch_id: string;
	idempotent_replay: boolean;
}

export class NewsSubmissionError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 404,
	) {
		super(message);
	}
}

export interface FinishJobInput {
	lease_token: string;
	status: "succeeded" | "failed";
	cursor_token?: string | null;
	error_message?: string | null;
}

function safeJsonArray(raw: string | null | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
	} catch {
		return [];
	}
}

function safeJsonObject(raw: string | null | undefined): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

interface CandidateJobRow {
	id: string;
	subscription_id: string;
	window_start: string;
	window_end: string;
	status: string;
	lease_expires_at: string | null;
	attempt_count: number;
	circle_id: string;
	circle_slug: string;
	circle_name: string;
	circle_include: string;
	circle_exclude: string;
	sub_include: string;
	sub_exclude: string;
	cursor_token: string | null;
	source_id: string;
	source_slug: string;
	source_name: string;
	source_url: string;
	source_type: string;
	collector_capability: string;
	source_config: string;
}

export async function claimJob(
	db: D1Database,
	opts: ClaimJobOptions,
): Promise<ClaimedJobPayload | null> {
	const nowIso = nowUtcIso();
	const leaseSec = Math.min(Math.max(opts.leaseSeconds ?? 300, 30), 1800);
	const leaseExpires = addSecondsUtcIso(nowIso, leaseSec);
	const caps = (opts.capabilities ?? []).map((c) => c.trim().toLowerCase()).filter(Boolean);

	// 查找候选待领取或租约已过期的任务
	const candidates = await db
		.prepare(
			`SELECT
				j.id, j.subscription_id, j.window_start, j.window_end, j.status,
				j.lease_expires_at, j.attempt_count,
				c.id AS circle_id, c.slug AS circle_slug, c.name AS circle_name,
				c.include_keywords_json AS circle_include, c.exclude_keywords_json AS circle_exclude,
				sub.include_keywords_json AS sub_include, sub.exclude_keywords_json AS sub_exclude,
				sub.cursor_token,
				src.id AS source_id, src.slug AS source_slug, src.name AS source_name,
				src.url AS source_url, src.source_type, src.collector_capability,
				src.config_json AS source_config
			 FROM collection_jobs j
			 JOIN subscriptions sub ON sub.id = j.subscription_id
			 JOIN circles c ON c.id = sub.circle_id
			 JOIN sources src ON src.id = sub.source_id
			 WHERE sub.enabled = 1 AND c.enabled = 1
			   AND (
					j.status = 'pending'
					OR (j.status = 'claimed' AND j.lease_expires_at IS NOT NULL AND j.lease_expires_at <= ?)
			   )
			 ORDER BY j.created_at ASC
			 LIMIT 20`,
		)
		.bind(nowIso)
		.all<CandidateJobRow>();

	for (const row of candidates.results ?? []) {
		// 按 Agent 能力过滤（支持按 collector_capability 或 source_type 匹配）
		if (caps.length > 0) {
			const rowCap = row.collector_capability.toLowerCase();
			const rowType = row.source_type.toLowerCase();
			const allowed =
				rowCap === "any" ||
				caps.includes("all") ||
				caps.includes(rowCap) ||
				caps.includes(rowType);
			if (!allowed) continue;
		}

		const leaseToken = `lease_${crypto.randomUUID().replace(/-/g, "")}`;
		// 原子条件更新：仅当仍为 pending 或租约已过期时抢占成功
		const updateRes = await db
			.prepare(
				`UPDATE collection_jobs
				 SET status = 'claimed',
				     claimed_by = ?,
				     lease_token = ?,
				     lease_expires_at = ?,
				     attempt_count = attempt_count + 1,
				     updated_at = ?
				 WHERE id = ?
				   AND (
						status = 'pending'
						OR (status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
				   )`,
			)
			.bind(opts.agentId, leaseToken, leaseExpires, nowIso, row.id, nowIso)
			.run();

		if ((updateRes.meta?.changes ?? 0) === 0) {
			continue; // 被其他并发 worker 抢占，尝试下一条
		}

		const include = Array.from(
			new Set([...safeJsonArray(row.circle_include), ...safeJsonArray(row.sub_include)]),
		);
		const exclude = Array.from(
			new Set([...safeJsonArray(row.circle_exclude), ...safeJsonArray(row.sub_exclude)]),
		);

		return {
			job_id: row.id,
			lease_token: leaseToken,
			lease_expires_at: leaseExpires,
			attempt_count: row.attempt_count + 1,
			window_start: row.window_start,
			window_end: row.window_end,
			last_cursor: row.cursor_token,
			circle: {
				id: row.circle_id,
				slug: row.circle_slug,
				name: row.circle_name,
			},
			source: {
				id: row.source_id,
				slug: row.source_slug,
				name: row.source_name,
				url: row.source_url,
				source_type: row.source_type,
				collector_capability: row.collector_capability,
				config: safeJsonObject(row.source_config),
			},
			keywords: { include, exclude },
		};
	}

	return null;
}

interface JobDetailRow {
	id: string;
	subscription_id: string;
	window_start: string;
	window_end: string;
	status: string;
	lease_token: string | null;
	lease_expires_at: string | null;
	circle_id: string;
	source_id: string;
	source_name: string;
	interval_minutes: number;
	circle_include: string;
	circle_exclude: string;
	sub_include: string;
	sub_exclude: string;
}

async function loadJobDetail(db: D1Database, jobId: string): Promise<JobDetailRow> {
	const row = await db
		.prepare(
			`SELECT
				j.id, j.subscription_id, j.window_start, j.window_end, j.status,
				j.lease_token, j.lease_expires_at,
				sub.circle_id, sub.source_id, sub.interval_minutes,
				src.name AS source_name,
				c.include_keywords_json AS circle_include, c.exclude_keywords_json AS circle_exclude,
				sub.include_keywords_json AS sub_include, sub.exclude_keywords_json AS sub_exclude
			 FROM collection_jobs j
			 JOIN subscriptions sub ON sub.id = j.subscription_id
			 JOIN circles c ON c.id = sub.circle_id
			 JOIN sources src ON src.id = sub.source_id
			 WHERE j.id = ?`,
		)
		.bind(jobId)
		.first<JobDetailRow>();
	if (!row) {
		throw new JobNotFoundError(`Collection job '${jobId}' not found`);
	}
	return row;
}

function assertActiveLease(job: JobDetailRow, leaseToken: string, nowIso: string): void {
	if (!leaseToken || job.lease_token !== leaseToken) {
		throw new LeaseConflictError("Lease token mismatch or job was reassigned to another agent");
	}
	if (job.status !== "claimed") {
		throw new LeaseConflictError(`Job is in status '${job.status}', not 'claimed'`);
	}
	if (job.lease_expires_at && job.lease_expires_at <= nowIso) {
		throw new LeaseConflictError("Lease has expired");
	}
}

interface RecentEventRow {
	id: string;
	title: string;
	subject: string;
	occurred_at: string;
}

async function assignItemToEvent(
	db: D1Database,
	params: {
		circleId: string;
		itemId: string;
		title: string;
		summary: string;
		publishedAt: string | null;
		publishedUnknown: boolean;
		discoveredAt: string;
	},
): Promise<"merged" | "created" | "already_linked"> {
	// 若该材料在当前圈子已归属事件，直接复用
	const existingLink = await db
		.prepare(
			`SELECT ei.event_id FROM event_items ei
			 JOIN events e ON e.id = ei.event_id
			 WHERE ei.item_id = ? AND e.circle_id = ?
			 LIMIT 1`,
		)
		.bind(params.itemId, params.circleId)
		.first<{ event_id: string }>();

	if (existingLink) {
		return "already_linked";
	}

	const itemTime = params.publishedAt ?? params.discoveredAt;
	const windowMin = addMinutesUtcIso(itemTime, -72 * 60);
	const windowMax = addMinutesUtcIso(itemTime, 72 * 60);

	const recentEvents = await db
		.prepare(
			`SELECT id, title, subject, occurred_at
			 FROM events
			 WHERE circle_id = ? AND occurred_at >= ? AND occurred_at <= ?
			 ORDER BY occurred_at DESC
			 LIMIT 40`,
		)
		.bind(params.circleId, windowMin, windowMax)
		.all<RecentEventRow>();

	const incomingSig = extractEventSignature(params.title, params.summary);
	let bestEventId: string | null = null;
	let bestScore = 0;

	for (const ev of recentEvents.results ?? []) {
		const evSig = extractEventSignature(ev.title, ev.subject);
		const score = computeEventSimilarity(incomingSig, evSig);
		if (score > bestScore) {
			bestScore = score;
			bestEventId = ev.id;
		}
	}

	const nowIso = nowUtcIso();
	const hasCircleLink = `SELECT 1 FROM event_items ei
		JOIN events e ON e.id = ei.event_id
		WHERE ei.item_id = ? AND e.circle_id = ?`;
	// 保守阈值 0.45：确定有关联才聚合，不确定则独立成事件供编辑合并
	if (bestEventId && bestScore >= 0.45) {
		const [linked] = await db.batch([
			db.prepare(
				`INSERT OR IGNORE INTO event_items (event_id, item_id, added_by, created_at)
				 SELECT id, ?, 'auto', ? FROM events WHERE id = ?
				   AND NOT EXISTS (${hasCircleLink})`,
			).bind(params.itemId, nowIso, bestEventId, params.itemId, params.circleId),
			db.prepare(
				`UPDATE events
				 SET item_count = (SELECT COUNT(*) FROM event_items WHERE event_id = ?),
				     updated_at = ?
				 WHERE id = ? AND changes() > 0`,
			).bind(bestEventId, nowIso, bestEventId),
		]);
		if (linked.meta.changes > 0) return "merged";
	}

	const eventId = makeId("evt");
	const [created] = await db.batch([
		db.prepare(
			`INSERT INTO events (
				id, circle_id, title, subject, action, occurred_at, occurred_at_unknown,
				item_count, created_at, updated_at
			) SELECT ?, ?, ?, ?, ?, ?, ?, 1, ?, ? WHERE NOT EXISTS (${hasCircleLink})`,
		).bind(
			eventId,
			params.circleId,
			params.title.slice(0, 140),
			incomingSig.subject.slice(0, 80),
			incomingSig.action,
			itemTime,
			params.publishedUnknown ? 1 : 0,
			nowIso,
			nowIso,
			params.itemId,
			params.circleId,
		),
		db.prepare(
			`INSERT INTO event_items (event_id, item_id, added_by, created_at)
			 SELECT id, ?, 'auto', ? FROM events WHERE id = ?`,
		).bind(params.itemId, nowIso, eventId),
	]);
	return created.meta.changes > 0 ? "created" : "already_linked";
}

export async function submitJobItems(
	db: D1Database,
	jobId: string,
	payload: {
		lease_token: string;
		batch_id: string;
		items: IngestItemInput[];
	},
): Promise<SubmitItemsResult> {
	const nowIso = nowUtcIso();
	const job = await loadJobDetail(db, jobId);
	assertActiveLease(job, payload.lease_token, nowIso);

	const batchId = payload.batch_id.trim();
	if (!batchId) {
		throw new Error("batch_id is required");
	}

	// 批次幂等：相同 (job_id, batch_id) 重试直接返回原结果
	const existingBatch = await db
		.prepare(`SELECT result_json FROM collection_batches WHERE job_id = ? AND batch_id = ?`)
		.bind(jobId, batchId)
		.first<{ result_json: string }>();
	if (existingBatch) {
		const prev = JSON.parse(existingBatch.result_json) as SubmitItemsResult;
		return { ...prev, idempotent_replay: true };
	}

	const result: SubmitItemsResult = {
		job_id: jobId,
		batch_id: batchId,
		idempotent_replay: false,
		...await ingestItems(db, payload.items, {
			circleId: job.circle_id,
			include: [...safeJsonArray(job.circle_include), ...safeJsonArray(job.sub_include)],
			exclude: [...safeJsonArray(job.circle_exclude), ...safeJsonArray(job.sub_exclude)],
			job: { id: jobId, subscriptionId: job.subscription_id },
			sourceForUrl: () => ({ id: job.source_id, name: job.source_name }),
		}, nowIso),
	};

	await db.batch([
		db.prepare(
			`INSERT OR IGNORE INTO collection_batches (job_id, batch_id, result_json, created_at)
			 VALUES (?, ?, ?, ?)`,
		).bind(jobId, batchId, JSON.stringify(result), nowIso),
		db.prepare(
			`UPDATE collection_jobs
			 SET items_ingested = items_ingested + ?,
			     lease_expires_at = ?,
			     updated_at = ?
			 WHERE id = ? AND changes() > 0`,
		).bind(result.accepted, addSecondsUtcIso(nowIso, 300), nowIso, jobId),
	]);

	return result;
}

export interface NewsSubmissionInput {
	circle_id?: unknown;
	items?: unknown;
	run_id?: unknown;
	source_observations?: unknown;
}

export async function submitNewsItems(db: D1Database, input: NewsSubmissionInput | null, agentId: string) {
	const circleId = typeof input?.circle_id === "string" ? input.circle_id.trim() : "";
	if (!circleId || !Array.isArray(input?.items)) {
		throw new NewsSubmissionError("circle_id and items[] are required", 400);
	}
	const observations = parseSourceObservations(input.run_id, input.source_observations);
	const items = input.items as IngestItemInput[];
	for (const [index, item] of items.entries()) {
		const url = typeof item?.url === "string" ? item.url.trim() : "";
		if (
			!/^https?:\/\//i.test(url) || !URL.canParse(url) ||
			typeof item?.title !== "string" || !item.title.trim()
		) {
			throw new NewsSubmissionError(`items[${index}] needs an HTTP(S) URL and a title`, 400);
		}
		if (
			(item.summary !== undefined && typeof item.summary !== "string") ||
			(item.published_at != null && typeof item.published_at !== "string") ||
			(item.coverage !== undefined && !["full", "summary_only", "title_only"].includes(item.coverage))
		) {
			throw new NewsSubmissionError(`items[${index}] has invalid summary, published_at or coverage`, 400);
		}
	}

	const circle = await db.prepare(
		`SELECT include_keywords_json, exclude_keywords_json FROM circles WHERE id = ? AND enabled = 1`,
	).bind(circleId).first<{ include_keywords_json: string; exclude_keywords_json: string }>();
	if (!circle) {
		throw new NewsSubmissionError("Active news circle not found", 404);
	}

	const nowIso = nowUtcIso();
	const sources = new Map<string, { id: string; name: string }>();
	const result = await ingestItems(db, items, {
		circleId,
		include: safeJsonArray(circle.include_keywords_json),
		exclude: safeJsonArray(circle.exclude_keywords_json),
		async sourceForUrl(canonicalUrl) {
			const url = new URL(canonicalUrl);
			const host = url.hostname;
			const cached = sources.get(host);
			if (cached) return cached;
			const source = await db.prepare(
				`INSERT INTO sources (id, slug, name, url, source_type, created_at, updated_at)
				 VALUES (?, ?, ?, ?, 'web', ?, ?)
				 ON CONFLICT(slug) DO UPDATE SET slug = excluded.slug
				 RETURNING id, name`,
			).bind(makeId("src"), `agent-web:${host}`, host, url.origin, nowIso, nowIso)
				.first<{ id: string; name: string }>();
			if (!source) throw new Error("Unable to resolve news source");
			sources.set(host, source);
			return source;
		},
	}, nowIso);

	return {
		circle_id: circleId,
		...result,
		...(observations ? { source_observations: await recordSourceObservations(db, circleId, agentId, observations, nowIso) } : {}),
	};
}

async function ingestItems(
	db: D1Database,
	items: IngestItemInput[],
	destination: {
		circleId: string;
		include: string[];
		exclude: string[];
		job?: { id: string; subscriptionId: string };
		sourceForUrl: (url: string) => { id: string; name: string } | Promise<{ id: string; name: string }>;
	},
	nowIso: string,
): Promise<IngestItemsResult> {
	let accepted = 0;
	let filteredOut = 0;
	let deduplicated = 0;
	let createdItems = 0;
	let eventsCreated = 0;
	let eventsMerged = 0;
	const itemIds: string[] = [];

	for (const raw of items) {
		if (!raw || typeof raw.url !== "string" || !raw.url.trim() || typeof raw.title !== "string" || !raw.title.trim()) {
			continue;
		}
		const title = raw.title.trim();
		const summary = (raw.summary ?? "").trim();

		if (!passesKeywordFilter(title, summary, destination.include, destination.exclude)) {
			filteredOut++;
			continue;
		}

		const canonicalUrl = canonicalizeUrl(raw.url);
		const pub = normalizeUtcTimestamp(raw.published_at);
		const evidence = Array.isArray(raw.evidence)
			? raw.evidence
					.filter((e) => e && typeof e.quote === "string" && e.quote.trim())
					.map((e) => ({
						quote: e.quote.trim(),
						locator: typeof e.locator === "string" ? e.locator.trim() : "",
					}))
			: [];
		const coverage = raw.coverage ?? (summary ? "summary_only" : "title_only");
		const source = await destination.sourceForUrl(canonicalUrl);
		const newItemId = makeId("itm");
		const item = await db.prepare(
			`INSERT INTO items (
				id, canonical_url, original_url, source_id, source_name, title,
				published_at, published_at_unknown, discovered_at, summary,
				evidence_json, coverage, raw_meta_json, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(canonical_url) DO UPDATE SET
				summary = CASE WHEN LENGTH(excluded.summary) > LENGTH(items.summary)
					THEN excluded.summary ELSE items.summary END,
				published_at = COALESCE(items.published_at, excluded.published_at),
				published_at_unknown = (COALESCE(items.published_at, excluded.published_at) IS NULL),
				updated_at = excluded.updated_at
			RETURNING id, published_at, discovered_at`,
		).bind(
			newItemId, canonicalUrl, raw.url.trim(), source.id, source.name, title,
			pub.iso, pub.unknown ? 1 : 0, nowIso, summary, JSON.stringify(evidence),
			coverage, JSON.stringify(raw.raw_meta ?? {}), nowIso, nowIso,
		).first<{ id: string; published_at: string | null; discovered_at: string }>();
		if (!item) throw new Error("Unable to store news item");
		if (item.id === newItemId) createdItems++;
		else deduplicated++;

		if (destination.job) {
			await db.prepare(
				`INSERT OR IGNORE INTO item_subscriptions (
					item_id, subscription_id, circle_id, job_id, matched_at
				) VALUES (?, ?, ?, ?, ?)`,
			).bind(item.id, destination.job.subscriptionId, destination.circleId, destination.job.id, nowIso).run();
		}

		const evtOutcome = await assignItemToEvent(db, {
			circleId: destination.circleId,
			itemId: item.id,
			title,
			summary,
			publishedAt: item.published_at,
			publishedUnknown: item.published_at === null,
			discoveredAt: item.discovered_at,
		});
		if (evtOutcome === "created") eventsCreated++;
		if (evtOutcome === "merged") eventsMerged++;

		accepted++;
		itemIds.push(item.id);
	}

	return {
		received: items.length,
		accepted,
		filtered_out: filteredOut,
		deduplicated,
		created_items: createdItems,
		events_created: eventsCreated,
		events_merged: eventsMerged,
		item_ids: itemIds,
	};
}

export async function finishJob(
	db: D1Database,
	jobId: string,
	input: FinishJobInput,
): Promise<{
	job_id: string;
	status: string;
	idempotent_replay: boolean;
	cursor_window_end: string | null;
	next_run_at: string;
}> {
	const nowIso = nowUtcIso();
	const job = await loadJobDetail(db, jobId);

	if (!input.lease_token || job.lease_token !== input.lease_token) {
		throw new LeaseConflictError("Lease token mismatch or job was reassigned");
	}

	// 允许重复确认（幂等）
	if (job.status === "succeeded" || job.status === "failed") {
		const sub = await db
			.prepare(`SELECT cursor_window_end, next_run_at FROM subscriptions WHERE id = ?`)
			.bind(job.subscription_id)
			.first<{ cursor_window_end: string | null; next_run_at: string | null }>();
		return {
			job_id: jobId,
			status: job.status,
			idempotent_replay: true,
			cursor_window_end: sub?.cursor_window_end ?? null,
			next_run_at: sub?.next_run_at ?? nowIso,
		};
	}

	assertActiveLease(job, input.lease_token, nowIso);

	const nextRun = addMinutesUtcIso(nowIso, Math.max(5, job.interval_minutes || 60));

	if (input.status === "succeeded") {
		await db
			.prepare(
				`UPDATE collection_jobs
				 SET status = 'succeeded', error_message = NULL, updated_at = ?
				 WHERE id = ?`,
			)
			.bind(nowIso, jobId)
			.run();

		// 仅成功处理当前窗口后才推进游标
		await db
			.prepare(
				`UPDATE subscriptions
				 SET cursor_window_end = CASE
						WHEN cursor_window_end IS NULL OR cursor_window_end < ? THEN ?
						ELSE cursor_window_end
					 END,
				     cursor_token = COALESCE(?, cursor_token),
				     last_success_at = ?,
				     last_error = NULL,
				     last_error_at = NULL,
				     next_run_at = ?,
				     updated_at = ?
				 WHERE id = ?`,
			)
			.bind(
				job.window_end,
				job.window_end,
				input.cursor_token ?? null,
				nowIso,
				nextRun,
				nowIso,
				job.subscription_id,
			)
			.run();

		return {
			job_id: jobId,
			status: "succeeded",
			idempotent_replay: false,
			cursor_window_end: job.window_end,
			next_run_at: nextRun,
		};
	}

	// 失败：记录原因，不推进 cursor_window_end，保留可恢复进度
	const retryNextRun = addMinutesUtcIso(nowIso, Math.min(15, Math.max(5, job.interval_minutes || 15)));
	const errMsg = (input.error_message ?? "Collector reported failure").slice(0, 500);

	await db
		.prepare(
			`UPDATE collection_jobs
			 SET status = 'failed', error_message = ?, updated_at = ?
			 WHERE id = ?`,
		)
		.bind(errMsg, nowIso, jobId)
		.run();

	await db
		.prepare(
			`UPDATE subscriptions
			 SET last_error = ?, last_error_at = ?, next_run_at = ?, updated_at = ?
			 WHERE id = ?`,
		)
		.bind(errMsg, nowIso, retryNextRun, nowIso, job.subscription_id)
		.run();

	const sub = await db
		.prepare(`SELECT cursor_window_end FROM subscriptions WHERE id = ?`)
		.bind(job.subscription_id)
		.first<{ cursor_window_end: string | null }>();

	return {
		job_id: jobId,
		status: "failed",
		idempotent_replay: false,
		cursor_window_end: sub?.cursor_window_end ?? null,
		next_run_at: retryNextRun,
	};
}
