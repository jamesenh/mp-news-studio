/**
 * 编辑台数据查询与管理服务（阶段 2：圈子与来源配置、新闻与事件浏览、手动合并/拆分事件）。
 */

import { makeId, nowUtcIso } from "../lib/time.ts";

export async function listCirclesWithSubscriptions(db: D1Database) {
	const circles = await db
		.prepare(`SELECT * FROM circles ORDER BY created_at ASC`)
		.all<{ id: string; slug: string; name: string; description: string; [key: string]: unknown }>();

	const subs = await db
		.prepare(
			`SELECT
				sub.*,
				src.slug AS source_slug,
				src.name AS source_name,
				src.url AS source_url,
				src.source_type,
				src.collector_capability,
				src.config_json AS source_config_json,
				(SELECT COUNT(*) FROM collection_jobs j WHERE j.subscription_id = sub.id AND j.status IN ('pending','claimed')) AS open_jobs,
				(SELECT COUNT(*) FROM item_subscriptions its WHERE its.subscription_id = sub.id) AS total_items
			 FROM subscriptions sub
			 JOIN sources src ON src.id = sub.source_id
			 ORDER BY src.collector_capability ASC, src.name ASC`,
		)
		.all<Record<string, unknown>>();

	const subsByCircle = new Map<string, Record<string, unknown>[]>();
	for (const s of subs.results ?? []) {
		const cid = String(s.circle_id);
		const arr = subsByCircle.get(cid) ?? [];
		arr.push({
			...s,
			enabled: Boolean(s.enabled),
			include_keywords: parseJsonSafe(s.include_keywords_json, []),
			exclude_keywords: parseJsonSafe(s.exclude_keywords_json, []),
			source_config: parseJsonSafe(s.source_config_json, {}),
		});
		subsByCircle.set(cid, arr);
	}

	return (circles.results ?? []).map((c) => ({
		...c,
		enabled: Boolean(c.enabled),
		include_keywords: parseJsonSafe<string[]>(c.include_keywords_json, []),
		exclude_keywords: parseJsonSafe<string[]>(c.exclude_keywords_json, []),
		subscriptions: subsByCircle.get(String(c.id)) ?? [],
	}));
}

export async function listActiveSubscriptionsForAgent(db: D1Database) {
	const circles = await listCirclesWithSubscriptions(db);
	return circles.filter((circle) => circle.enabled).map((circle) => ({
		id: circle.id,
		slug: circle.slug,
		name: circle.name,
		description: circle.description,
		include_keywords: circle.include_keywords,
		exclude_keywords: circle.exclude_keywords,
		subscriptions: circle.subscriptions.filter((source) => source.enabled).map((source) => ({
			id: source.id,
			source_name: source.source_name,
			source_url: source.source_url,
			source_type: source.source_type,
			source_config: source.source_config,
			include_keywords: source.include_keywords,
			exclude_keywords: source.exclude_keywords,
		})),
	}));
}

export async function createCircle(
	db: D1Database,
	body: {
		name: string;
		slug?: string;
		description?: string;
		include_keywords?: string[];
		exclude_keywords?: string[];
	},
) {
	const now = nowUtcIso();
	const id = makeId("circle");
	const slug =
		(body.slug?.trim() || body.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-")).replace(
			/^-|-$/g,
			"",
		) || id;

	await db
		.prepare(
			`INSERT INTO circles (
				id, slug, name, description, include_keywords_json, exclude_keywords_json,
				enabled, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
		)
		.bind(
			id,
			slug,
			body.name.trim(),
			(body.description ?? "").trim(),
			JSON.stringify(body.include_keywords ?? []),
			JSON.stringify(body.exclude_keywords ?? []),
			now,
			now,
		)
		.run();
	return { id, slug, name: body.name.trim() };
}

export async function addSourceSubscription(
	db: D1Database,
	body: {
		circle_id: string;
		name: string;
		url: string;
		source_type: string;
		collector_capability?: string;
		interval_minutes?: number;
		include_keywords?: string[];
		exclude_keywords?: string[];
		config?: Record<string, unknown>;
	},
) {
	const now = nowUtcIso();
	const sourceId = makeId("src");
	const sourceSlug = `${body.source_type}-${sourceId}`;
	const capability =
		body.collector_capability ?? (body.source_type === "x_platform" ? "dot" : "hermes");

	await db
		.prepare(
			`INSERT INTO sources (
				id, slug, name, url, source_type, collector_capability, config_json, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			sourceId,
			sourceSlug,
			body.name.trim(),
			body.url.trim(),
			body.source_type.trim(),
			capability,
			JSON.stringify(body.config ?? {}),
			now,
			now,
		)
		.run();

	const subId = makeId("sub");
	await db
		.prepare(
			`INSERT INTO subscriptions (
				id, circle_id, source_id, include_keywords_json, exclude_keywords_json,
				interval_minutes, enabled, next_run_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
		)
		.bind(
			subId,
			body.circle_id,
			sourceId,
			JSON.stringify(body.include_keywords ?? []),
			JSON.stringify(body.exclude_keywords ?? []),
			Math.max(5, body.interval_minutes ?? 60),
			now,
			now,
			now,
		)
		.run();

	return { subscription_id: subId, source_id: sourceId };
}

export async function updateSubscription(
	db: D1Database,
	subscriptionId: string,
	patch: {
		enabled?: boolean;
		interval_minutes?: number;
		include_keywords?: string[];
		exclude_keywords?: string[];
	},
) {
	const existing = await db
		.prepare(`SELECT * FROM subscriptions WHERE id = ?`)
		.bind(subscriptionId)
		.first<Record<string, unknown>>();
	if (!existing) return null;

	const now = nowUtcIso();
	const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : Number(existing.enabled);
	const interval =
		patch.interval_minutes !== undefined
			? Math.max(5, patch.interval_minutes)
			: Number(existing.interval_minutes);
	const includeJson =
		patch.include_keywords !== undefined
			? JSON.stringify(patch.include_keywords)
			: String(existing.include_keywords_json);
	const excludeJson =
		patch.exclude_keywords !== undefined
			? JSON.stringify(patch.exclude_keywords)
			: String(existing.exclude_keywords_json);

	await db
		.prepare(
			`UPDATE subscriptions
			 SET enabled = ?, interval_minutes = ?, include_keywords_json = ?, exclude_keywords_json = ?, updated_at = ?
			 WHERE id = ?`,
		)
		.bind(enabled, interval, includeJson, excludeJson, now, subscriptionId)
		.run();

	return { id: subscriptionId, enabled: Boolean(enabled), interval_minutes: interval };
}

export async function listEventsWithItems(
	db: D1Database,
	filters: {
		circleId?: string;
		sourceId?: string;
		timeBasis?: "published" | "discovered";
		since?: string;
		query?: string;
		limit?: number;
	},
) {
	const limit = Math.min(Math.max(filters.limit ?? 40, 1), 100);
	const timeBasis = filters.timeBasis === "discovered" ? "discovered" : "published";

	// 先查符合筛选条件的材料，再按事件聚合返回
	const where: string[] = ["1=1"];
	const binds: unknown[] = [];

	if (filters.circleId) {
		where.push("e.circle_id = ?");
		binds.push(filters.circleId);
	}
	if (filters.sourceId) {
		where.push("i.source_id = ?");
		binds.push(filters.sourceId);
	}
	if (filters.since) {
		if (timeBasis === "discovered") {
			where.push("i.discovered_at >= ?");
		} else {
			where.push("COALESCE(i.published_at, i.discovered_at) >= ?");
		}
		binds.push(filters.since);
	}
	if (filters.query && filters.query.trim()) {
		const like = `%${filters.query.trim()}%`;
		where.push("(i.title LIKE ? OR i.summary LIKE ? OR e.title LIKE ?)");
		binds.push(like, like, like);
	}

	const orderCol =
		timeBasis === "discovered" ? "MAX(i.discovered_at)" : "MAX(COALESCE(i.published_at, i.discovered_at))";

	const eventRows = await db
		.prepare(
			`SELECT
				e.id, e.circle_id, e.title, e.subject, e.action, e.occurred_at,
				e.occurred_at_unknown, e.item_count, e.created_at,
				${orderCol} AS sort_time
			 FROM events e
			 JOIN event_items ei ON ei.event_id = e.id
			 JOIN items i ON i.id = ei.item_id
			 WHERE ${where.join(" AND ")}
			 GROUP BY e.id
			 ORDER BY sort_time DESC
			 LIMIT ?`,
		)
		.bind(...binds, limit)
		.all<Record<string, unknown>>();

	const events = eventRows.results ?? [];
	if (events.length === 0) return [];

	const eventIds = events.map((e) => String(e.id));
	const placeholders = eventIds.map(() => "?").join(",");

	const itemRows = await db
		.prepare(
			`SELECT
				ei.event_id, ei.added_by,
				i.id, i.canonical_url, i.original_url, i.source_id, i.source_name,
				i.title, i.published_at, i.published_at_unknown, i.discovered_at,
				i.summary, i.evidence_json, i.coverage
			 FROM event_items ei
			 JOIN items i ON i.id = ei.item_id
			 WHERE ei.event_id IN (${placeholders})
			 ORDER BY COALESCE(i.published_at, i.discovered_at) DESC`,
		)
		.bind(...eventIds)
		.all<Record<string, unknown>>();

	const itemsByEvent = new Map<string, Record<string, unknown>[]>();
	for (const row of itemRows.results ?? []) {
		const eid = String(row.event_id);
		const arr = itemsByEvent.get(eid) ?? [];
		arr.push({
			id: row.id,
			canonical_url: row.canonical_url,
			original_url: row.original_url,
			source_id: row.source_id,
			source_name: row.source_name,
			title: row.title,
			published_at: row.published_at,
			published_at_unknown: Boolean(row.published_at_unknown),
			discovered_at: row.discovered_at,
			summary: row.summary,
			evidence: parseJsonSafe(row.evidence_json, []),
			coverage: row.coverage,
			added_by: row.added_by,
		});
		itemsByEvent.set(eid, arr);
	}

	return events.map((e) => ({
		id: e.id,
		circle_id: e.circle_id,
		title: e.title,
		subject: e.subject,
		action: e.action,
		occurred_at: e.occurred_at,
		occurred_at_unknown: Boolean(e.occurred_at_unknown),
		item_count: (itemsByEvent.get(String(e.id)) ?? []).length,
		items: itemsByEvent.get(String(e.id)) ?? [],
	}));
}

export async function mergeEvents(
	db: D1Database,
	targetEventId: string,
	sourceEventIds: string[],
	newTitle?: string,
) {
	const now = nowUtcIso();
	const filteredSources = sourceEventIds.filter((id) => id && id !== targetEventId);
	if (filteredSources.length === 0) {
		throw new Error("At least one distinct source_event_id is required");
	}

	const target = await db
		.prepare(`SELECT id, title FROM events WHERE id = ?`)
		.bind(targetEventId)
		.first<{ id: string; title: string }>();
	if (!target) {
		throw new Error(`Target event '${targetEventId}' not found`);
	}

	for (const srcId of filteredSources) {
		await db
			.prepare(
				`INSERT OR IGNORE INTO event_items (event_id, item_id, added_by, created_at)
				 SELECT ?, item_id, 'editor', ? FROM event_items WHERE event_id = ?`,
			)
			.bind(targetEventId, now, srcId)
			.run();

		await db.prepare(`DELETE FROM events WHERE id = ?`).bind(srcId).run();
	}

	const titleToUse = newTitle?.trim() || target.title;
	await db
		.prepare(
			`UPDATE events
			 SET title = ?,
			     item_count = (SELECT COUNT(*) FROM event_items WHERE event_id = ?),
			     updated_at = ?
			 WHERE id = ?`,
		)
		.bind(titleToUse, targetEventId, now, targetEventId)
		.run();

	return { merged_into: targetEventId, removed_events: filteredSources, title: titleToUse };
}

export async function splitItemFromEvent(db: D1Database, eventId: string, itemId: string) {
	const now = nowUtcIso();
	const item = await db
		.prepare(
			`SELECT i.*, e.circle_id
			 FROM event_items ei
			 JOIN items i ON i.id = ei.item_id
			 JOIN events e ON e.id = ei.event_id
			 WHERE ei.event_id = ? AND ei.item_id = ?`,
		)
		.bind(eventId, itemId)
		.first<Record<string, unknown>>();

	if (!item) {
		throw new Error("Item not linked to specified event");
	}

	const newEventId = makeId("evt");
	await db
		.prepare(
			`INSERT INTO events (
				id, circle_id, title, subject, action, occurred_at, occurred_at_unknown,
				item_count, created_at, updated_at
			) VALUES (?, ?, ?, '', 'news', ?, ?, 1, ?, ?)`,
		)
		.bind(
			newEventId,
			String(item.circle_id),
			String(item.title).slice(0, 140),
			String(item.published_at ?? item.discovered_at),
			Number(item.published_at_unknown ?? 0),
			now,
			now,
		)
		.run();

	await db
		.prepare(`DELETE FROM event_items WHERE event_id = ? AND item_id = ?`)
		.bind(eventId, itemId)
		.run();

	await db
		.prepare(
			`INSERT INTO event_items (event_id, item_id, added_by, created_at)
			 VALUES (?, ?, 'editor', ?)`,
		)
		.bind(newEventId, itemId, now)
		.run();

	// 更新旧事件计数；若旧事件已空则清理
	const remain = await db
		.prepare(`SELECT COUNT(*) AS cnt FROM event_items WHERE event_id = ?`)
		.bind(eventId)
		.first<{ cnt: number }>();

	if ((remain?.cnt ?? 0) === 0) {
		await db.prepare(`DELETE FROM events WHERE id = ?`).bind(eventId).run();
	} else {
		await db
			.prepare(`UPDATE events SET item_count = ?, updated_at = ? WHERE id = ?`)
			.bind(remain?.cnt ?? 0, now, eventId)
			.run();
	}

	return { source_event_id: eventId, new_event_id: newEventId, item_id: itemId };
}

export async function listRecentJobs(db: D1Database, limit: number = 30) {
	const rows = await db
		.prepare(
			`SELECT
				j.*,
				src.name AS source_name,
				src.source_type,
				src.collector_capability,
				c.name AS circle_name
			 FROM collection_jobs j
			 JOIN subscriptions sub ON sub.id = j.subscription_id
			 JOIN sources src ON src.id = sub.source_id
			 JOIN circles c ON c.id = sub.circle_id
			 ORDER BY j.created_at DESC
			 LIMIT ?`,
		)
		.bind(Math.min(Math.max(limit, 1), 100))
		.all<Record<string, unknown>>();
	return rows.results ?? [];
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== "string") return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}
