import { addMinutesUtcIso, nowUtcIso } from "../lib/time.ts";

export const COLLECTION_METHODS = ["feed", "api", "browser", "web_search"] as const;
export const COLLECTION_OUTCOMES = ["found", "no_updates", "access_blocked", "error"] as const;
export const MAX_SOURCE_OBSERVATIONS = 12;
export const MAX_GUIDE_METHODS = 8;

const HISTORY_DAYS = 30;
const DISCOVERY_DAYS = 7;
const MINUTES_PER_DAY = 1440;
const EDITOR_METHODS_PAGE_SIZE = 20;
const CREDENTIAL_PARAM = /^(authorization|.*(?:token|password|secret)|api[-_]?key|key|signature|sig|x-amz-credential)$/i;

type Method = typeof COLLECTION_METHODS[number];
type Outcome = typeof COLLECTION_OUTCOMES[number];

interface Observation {
	name: string;
	method: Method;
	endpoint: string;
	queryTemplate: Record<string, string>;
	queryUsed: string | null;
	outcome: Outcome;
	resultUrl: string | null;
}

interface MethodRow {
	source_name: string;
	method: Method;
	endpoint: string;
}

interface LearnedMethodRow extends MethodRow {
	id: string;
	query_template_json: string;
	found_runs: number;
	verified_runs: number;
	last_verified_at: string;
}

export class CollectionGuideError extends Error {
	constructor(message: string, readonly status: 400 | 404 = 400) {
		super(message);
	}
}

function isMethod(value: unknown): value is Method {
	return COLLECTION_METHODS.some((method) => method === value);
}

function readHttpUrl(value: unknown, field: string): string {
	const raw = typeof value === "string" ? value.trim() : "";
	const url = raw.length <= 1024 ? URL.parse(raw) : null;
	if (
		!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password ||
		Array.from(url.searchParams.keys()).some((key) => CREDENTIAL_PARAM.test(key))
	) {
		throw new CollectionGuideError(`${field} must be an HTTP(S) URL without credentials (max 1024 characters)`);
	}
	url.searchParams.sort();
	return url.href;
}

function readQueryTemplate(value: unknown, field: string): Record<string, string> {
	if (value === undefined) return {};
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new CollectionGuideError(`${field} must be an object`);
	}
	const entries = Object.entries(value);
	if (entries.length > 6 || entries.some(([key, part]) =>
		!/^[a-zA-Z0-9_.-]{1,48}$/.test(key) || CREDENTIAL_PARAM.test(key) ||
		typeof part !== "string" || part.length > 160
	)) {
		throw new CollectionGuideError(`${field} accepts up to 6 non-credential string parameters of up to 160 characters`);
	}
	return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
}

export function parseSourceObservations(runId: unknown, raw: unknown) {
	if (raw === undefined) return null;
	if (!Array.isArray(raw) || raw.length > MAX_SOURCE_OBSERVATIONS) {
		throw new CollectionGuideError(`source_observations must be an array of at most ${MAX_SOURCE_OBSERVATIONS} observations`);
	}
	if (!raw.length) return null;
	if (typeof runId !== "string" || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(runId)) {
		throw new CollectionGuideError("A run_id of 1–128 letters, numbers, or _ . : - is required with source_observations");
	}

	const observations: Observation[] = raw.map((value: unknown, index) => {
		const field = `source_observations[${index}]`;
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			throw new CollectionGuideError(`${field} must be an object`);
		}
		const entry = value as Record<string, unknown>;
		const name = typeof entry.source_name === "string" ? entry.source_name.trim() : "";
		const method = entry.method;
		const outcome = COLLECTION_OUTCOMES.find((candidate) => candidate === entry.outcome);
		if (!name || name.length > 100 || !isMethod(method) || !outcome) {
			throw new CollectionGuideError(`${field} needs a source_name (max 100 characters), method, and outcome`);
		}
		const queryUsed = entry.query_used;
		if (queryUsed !== undefined && (typeof queryUsed !== "string" || queryUsed.length > 240)) {
			throw new CollectionGuideError(`${field}.query_used must be a string of up to 240 characters`);
		}
		return {
			name,
			method,
			endpoint: readHttpUrl(entry.endpoint, `${field}.endpoint`),
			queryTemplate: readQueryTemplate(entry.query_template, `${field}.query_template`),
			queryUsed: queryUsed?.trim() || null,
			outcome,
			resultUrl: entry.result_url === undefined ? null : readHttpUrl(entry.result_url, `${field}.result_url`),
		};
	});
	return { runId, observations };
}

export async function recordSourceObservations(
	db: D1Database,
	circleId: string,
	agentId: string,
	batch: NonNullable<ReturnType<typeof parseSourceObservations>>,
	now: string,
) {
	const insertMethod = db.prepare(
		`INSERT INTO collection_methods (id, source_name, method, endpoint, query_template_json)
		 VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
	);
	const insertObservation = db.prepare(
		`INSERT INTO collection_observations
		 (circle_id, run_id, method_id, agent_id, outcome, query_used, result_url, observed_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(circle_id, run_id, method_id) DO NOTHING`,
	);
	const writes = await Promise.all(batch.observations.map(async (entry) => {
		const template = JSON.stringify(entry.queryTemplate);
		const identity = JSON.stringify([entry.method, entry.endpoint, template]);
		const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
		const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
		const id = `method_${hex}`;
		return {
			method: insertMethod.bind(id, entry.name, entry.method, entry.endpoint, template),
			observation: insertObservation.bind(
				circleId, batch.runId, id, agentId.slice(0, 150), entry.outcome, entry.queryUsed, entry.resultUrl, now,
			),
		};
	}));
	const results = await db.batch([
		...writes.map((write) => write.method),
		...writes.map((write) => write.observation),
		db.prepare("DELETE FROM collection_observations WHERE circle_id = ? AND observed_at < ?")
			.bind(circleId, addMinutesUtcIso(now, -HISTORY_DAYS * MINUTES_PER_DAY)),
	]);
	const recorded = results.slice(writes.length, writes.length * 2)
		.reduce((total, result) => total + (result.meta.changes ?? 0), 0);
	return { recorded, duplicates: writes.length - recorded };
}

export async function getCollectionGuide(
	db: D1Database,
	args: { circle_id?: unknown; methods?: unknown; limit?: unknown },
) {
	const circleId = typeof args.circle_id === "string" ? args.circle_id.trim() : "";
	if (!circleId) throw new CollectionGuideError("circle_id is required");
	const methods = args.methods ?? COLLECTION_METHODS;
	if (!Array.isArray(methods) || !methods.length || methods.length > COLLECTION_METHODS.length || !methods.every(isMethod)) {
		throw new CollectionGuideError("methods must be a non-empty array of feed, api, browser, or web_search");
	}
	const limit = args.limit ?? 6;
	if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_GUIDE_METHODS) {
		throw new CollectionGuideError(`limit must be an integer between 1 and ${MAX_GUIDE_METHODS}`);
	}
	const circle = await db.prepare(
		`SELECT id, name, description, include_keywords_json, exclude_keywords_json
		 FROM circles WHERE id = ? AND enabled = 1`,
	).bind(circleId).first<{
		id: string; name: string; description: string; include_keywords_json: string; exclude_keywords_json: string;
	}>();
	if (!circle) throw new CollectionGuideError("Active news circle not found", 404);

	const now = nowUtcIso();
	const methodFilter = JSON.stringify(methods);
	const learned = await db.prepare(
		`WITH stats AS (
			SELECT m.id, m.source_name, m.method, m.endpoint, m.query_template_json,
			       COUNT(*) FILTER (WHERE o.outcome = 'found') AS found_runs,
			       COUNT(*) AS verified_runs, MAX(o.observed_at) AS last_verified_at,
			       MIN(o.observed_at) AS first_verified_at
			FROM collection_observations o JOIN collection_methods m ON m.id = o.method_id
			WHERE o.circle_id = ? AND o.observed_at >= ? AND o.outcome IN ('found', 'no_updates')
			  AND m.method IN (SELECT value FROM json_each(?))
			GROUP BY m.id
		), recent AS (
			SELECT id FROM stats WHERE first_verified_at >= ? AND found_runs > 0
			ORDER BY first_verified_at DESC, id LIMIT 1
		)
		SELECT id, source_name, method, endpoint, query_template_json, found_runs, verified_runs, last_verified_at
		FROM stats ORDER BY id IN (SELECT id FROM recent) DESC, found_runs DESC, last_verified_at DESC, id LIMIT ?`,
	).bind(
		circleId, addMinutesUtcIso(now, -HISTORY_DAYS * MINUTES_PER_DAY), methodFilter,
		addMinutesUtcIso(now, -DISCOVERY_DAYS * MINUTES_PER_DAY), limit,
	).all<LearnedMethodRow>();
	const guide = learned.results.map(({ query_template_json, ...row }) => ({
		...row, query_template: JSON.parse(query_template_json) as Record<string, string>,
	}));

	const configured = guide.length < limit ? await db.prepare(
		`WITH configured AS (
			SELECT s.id, s.name AS source_name, s.url AS endpoint,
			       CASE s.source_type WHEN 'rss' THEN 'feed' WHEN 'atom' THEN 'feed'
			         WHEN 'x_platform' THEN 'browser' WHEN 'web' THEN 'browser' WHEN 'api' THEN 'api' END AS method
			FROM subscriptions sub JOIN sources s ON s.id = sub.source_id
			WHERE sub.circle_id = ? AND sub.enabled = 1
		)
		SELECT id, source_name, endpoint, method FROM configured
		WHERE method IN (SELECT value FROM json_each(?)) ORDER BY source_name, id LIMIT ?`,
	).bind(circleId, methodFilter, limit + guide.length).all<MethodRow & { id: string }>() : null;
	const seen = new Set(guide.map((row) => `${row.method}\n${row.endpoint}`));
	const fallback = (configured?.results ?? []).filter((row) => {
		const key = `${row.method}\n${row.endpoint}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	}).slice(0, limit - guide.length);

	return {
		circle: {
			id: circle.id,
			name: circle.name,
			description: circle.description,
			include_keywords: JSON.parse(circle.include_keywords_json) as string[],
			exclude_keywords: JSON.parse(circle.exclude_keywords_json) as string[],
		},
		submission_guidance: "回传新闻时，标题、摘要等自行撰写的内容优先使用简体中文。技术术语、产品名和项目名可保留原文。证据 quote 按原文逐字引用。",
		methods: [
			...guide.map((row) => ({ ...row, origin: "agent" as const })),
			...fallback.map((row) => ({ ...row, origin: "subscription" as const })),
		],
	};
}

export async function listCollectionMethodsForEditor(db: D1Database, circleId: string, offset: number) {
	if (!Number.isSafeInteger(offset) || offset < 0) {
		throw new CollectionGuideError("offset must be a non-negative integer");
	}
	const circle = await db.prepare("SELECT id FROM circles WHERE id = ?").bind(circleId).first();
	if (!circle) throw new CollectionGuideError("News circle not found", 404);

	const cutoff = addMinutesUtcIso(nowUtcIso(), -HISTORY_DAYS * MINUTES_PER_DAY);
	const page = await db.prepare(
		`WITH attempts AS (
			SELECT method_id, outcome, observed_at, agent_id, query_used, result_url,
			       ROW_NUMBER() OVER (PARTITION BY method_id ORDER BY observed_at DESC, run_id DESC) AS recency
			FROM collection_observations WHERE circle_id = ? AND observed_at >= ?
		)
		SELECT m.id, m.source_name, m.method, m.endpoint, m.query_template_json,
		       COUNT(*) FILTER (WHERE a.outcome IN ('found', 'no_updates')) AS verified_runs,
		       COUNT(*) FILTER (WHERE a.outcome = 'found') AS found_runs,
		       MAX(a.observed_at) FILTER (WHERE a.outcome IN ('found', 'no_updates')) AS last_verified_at,
		       MAX(a.observed_at) FILTER (WHERE a.outcome = 'found') AS last_found_at,
		       MAX(a.observed_at) FILTER (WHERE a.recency = 1) AS latest_attempt_at,
		       MAX(a.outcome) FILTER (WHERE a.recency = 1) AS latest_outcome,
		       MAX(a.agent_id) FILTER (WHERE a.recency = 1) AS latest_agent_id,
		       MAX(a.query_used) FILTER (WHERE a.recency = 1) AS latest_query_used,
		       MAX(a.result_url) FILTER (WHERE a.recency = 1 AND a.outcome = 'found') AS latest_result_url
		FROM attempts a JOIN collection_methods m ON m.id = a.method_id
		GROUP BY m.id
		ORDER BY latest_attempt_at DESC, m.source_name COLLATE NOCASE, m.id
		LIMIT ? OFFSET ?`,
	).bind(circleId, cutoff, EDITOR_METHODS_PAGE_SIZE + 1, offset).all<
		Omit<LearnedMethodRow, "last_verified_at"> & {
			last_verified_at: string | null;
			last_found_at: string | null;
			latest_attempt_at: string;
			latest_outcome: Outcome;
			latest_agent_id: string;
			latest_query_used: string | null;
			latest_result_url: string | null;
		}
	>();

	return {
		history_days: HISTORY_DAYS,
		page_size: EDITOR_METHODS_PAGE_SIZE,
		methods: page.results.slice(0, EDITOR_METHODS_PAGE_SIZE).map(({ query_template_json, ...row }) => ({
			...row, query_template: JSON.parse(query_template_json) as Record<string, string>,
		})),
		next_offset: page.results.length > EDITOR_METHODS_PAGE_SIZE ? offset + EDITOR_METHODS_PAGE_SIZE : null,
	};
}
