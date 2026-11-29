import { makeId, nowUtcIso } from "../lib/time.ts";
import { buildPublishTask, type WeChatOperationRow } from "./publishing.ts";

type DraftAction = "draft_add" | "draft_update";
interface Ticket {
	origin: string;
	article_id: string;
	article_version: number;
	account_key: string;
	action: DraftAction;
	draft_media_id: string | null;
	expires_at: number;
}

const encode = (text: string) => new TextEncoder().encode(text);
const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64url = (value: string) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const signedData = (payload: string) => encode(`mp-studio:draft-handoff:v1:${payload}`);
const keyFor = (secret: string) => crypto.subtle.importKey("raw", encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

// Shared with the atomic claim: an earlier successful operation determines the target.
const latestMedia = `(SELECT op.draft_media_id FROM wechat_operations op
	WHERE op.account_key = ? AND op.article_id = a.id AND op.status = 'succeeded'
	  AND op.draft_media_id IS NOT NULL AND op.draft_media_id <> ''
	ORDER BY op.updated_at DESC, op.id DESC LIMIT 1)`;

export async function issueDraftHandoff(db: D1Database, secret: string, origin: string, accountKey: string, articleId: string, version: number) {
	const saved = await db.prepare(`SELECT v.title, ${latestMedia} AS draft_media_id
		FROM articles a JOIN article_versions v ON v.article_id = a.id AND v.version = a.current_version
		WHERE a.id = ? AND a.current_version = ? AND v.is_candidate = 0`)
		.bind(accountKey, articleId, version).first<{ title: string; draft_media_id: string | null }>();
	if (!saved || !saved.title.trim()) return null;
	const data: Ticket = {
		origin, account_key: accountKey, article_id: articleId, article_version: version,
		action: saved.draft_media_id ? "draft_update" : "draft_add", draft_media_id: saved.draft_media_id,
		expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
	};
	const payload = base64url(encode(JSON.stringify(data)));
	const mac = await crypto.subtle.sign("HMAC", await keyFor(secret), signedData(payload));
	return { ...data, title: saved.title, ticket: `${payload}.${base64url(new Uint8Array(mac))}` };
}

export async function verifyDraftHandoff(secret: string, origin: string, ticket: unknown): Promise<Ticket | null> {
	if (typeof ticket !== "string" || ticket.length > 4096 || !/^[\w-]+\.[\w-]{43}$/.test(ticket)) return null;
	const [payload, mac] = ticket.split(".");
	try {
		if (!await crypto.subtle.verify("HMAC", await keyFor(secret), fromBase64url(mac), signedData(payload))) return null;
		const data: Ticket = JSON.parse(new TextDecoder().decode(fromBase64url(payload)));
		return data.origin === origin && data.expires_at > Math.floor(Date.now() / 1000) ? data : null;
	} catch {
		return null;
	}
}

export async function claimDraftHandoff(db: D1Database, ticket: Ticket, publisherId: string) {
	const { account_key: account, article_id: article, article_version: version, action, draft_media_id: media } = ticket;
	const key = `${account}:${article}:v${version}:${action}${action === "draft_update" ? ":abort" : ""}`;
	const now = nowUtcIso();
	// No queue entry: eligibility checks and acquisition are one SQLite write, including
	// other versions of this draft and successful/uncertain legacy attempts.
	const op = await db.prepare(`INSERT INTO wechat_operations (
		id, account_key, article_id, article_version, action, idempotency_key, status, draft_media_id,
		result_json, created_at, updated_at
	) SELECT ?, ?, a.id, v.version, ?, ?, 'running', ?, ?, ?, ?
		FROM articles a JOIN article_versions v ON v.article_id = a.id AND v.version = a.current_version
		WHERE a.id = ? AND a.current_version = ? AND v.is_candidate = 0
		  AND ${latestMedia} IS ?
		  AND NOT EXISTS (SELECT 1 FROM wechat_operations prior WHERE prior.account_key = ? AND prior.article_id = a.id
		    AND (prior.status IN ('queued', 'running', 'processing', 'needs_reconciliation')
		      OR (prior.article_version = v.version AND prior.status = 'succeeded')))
		ON CONFLICT(idempotency_key) DO NOTHING RETURNING *`)
		.bind(makeId("wxop"), account, action, key, media,
			JSON.stringify({ handoff: true, conflict_resolution: "abort", claimed_by: publisherId, expires_at: ticket.expires_at, ui_status: "发布服务同步中" }),
			now, now, article, version, account, media, account).first<WeChatOperationRow>();
	if (op) return { task: await buildPublishTask(db, op), operation: null };
	const prior = await db.prepare(`SELECT id AS operation_id, action, article_version, status, draft_media_id, error_code,
		COALESCE(json_extract(result_json, '$.readback_verified'), 0) AS readback_verified
		FROM wechat_operations WHERE account_key = ? AND article_id = ? AND article_version = ?
		AND (idempotency_key = ? OR status = 'succeeded') ORDER BY status = 'succeeded' DESC, updated_at DESC LIMIT 1`)
		.bind(account, article, version, key).first();
	return { task: null, operation: prior };
}

export async function checkDraftHandoff(db: D1Database, operationId: string): Promise<boolean> {
	const match = await db.prepare(`SELECT op.id FROM wechat_operations op JOIN articles a ON a.id = op.article_id
		WHERE op.id = ? AND op.status = 'running' AND a.current_version = op.article_version
		  AND json_extract(op.result_json, '$.handoff') = 1 AND json_extract(op.result_json, '$.expires_at') > ?`)
		.bind(operationId, Math.floor(Date.now() / 1000)).first();
	return Boolean(match);
}