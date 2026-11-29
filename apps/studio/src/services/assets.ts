/**
 * R2 私有图库服务：
 * - 封面和正文原图存入 R2 私有桶（mp-studio-assets）
 * - 稿件仅引用稳定 asset_id，站内预览与发布端均通过鉴权接口读取
 */

import { makeId, nowUtcIso } from "../lib/time.ts";

export interface StoredAsset {
	id: string;
	article_id: string | null;
	purpose: "cover" | "body";
	r2_key: string;
	mime_type: string;
	width: number | null;
	height: number | null;
	content_sha256: string;
	prompt: string | null;
	status: string;
	created_at: string;
}

const MIME_TO_EXT: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/jpg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
	"image/svg+xml": "svg",
};

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

export async function storeAssetInR2(
	env: Env,
	input: {
		articleId: string | null;
		purpose: "cover" | "body";
		bytes: Uint8Array;
		mimeType: string;
		width?: number | null;
		height?: number | null;
		prompt?: string | null;
	},
): Promise<StoredAsset> {
	const assetId = makeId("ast");
	const ext = MIME_TO_EXT[input.mimeType.toLowerCase()] ?? "bin";
	const folder = input.articleId ? `articles/${input.articleId}` : "unassigned";
	const r2Key = `${folder}/${assetId}.${ext}`;
	const sha = await sha256Hex(input.bytes);
	const now = nowUtcIso();

	await env.ASSETS_BUCKET.put(r2Key, input.bytes, {
		httpMetadata: {
			contentType: input.mimeType,
			cacheControl: "private, max-age=3600",
		},
		customMetadata: {
			asset_id: assetId,
			article_id: input.articleId ?? "",
			purpose: input.purpose,
			sha256: sha,
		},
	});

	await env.DB.prepare(
		`INSERT INTO assets (
			id, article_id, purpose, r2_key, mime_type, width, height,
			content_sha256, prompt, status, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)`,
	)
		.bind(
			assetId,
			input.articleId,
			input.purpose,
			r2Key,
			input.mimeType,
			input.width ?? null,
			input.height ?? null,
			sha,
			input.prompt ?? null,
			now,
		)
		.run();

	return {
		id: assetId,
		article_id: input.articleId,
		purpose: input.purpose,
		r2_key: r2Key,
		mime_type: input.mimeType,
		width: input.width ?? null,
		height: input.height ?? null,
		content_sha256: sha,
		prompt: input.prompt ?? null,
		status: "ready",
		created_at: now,
	};
}

export async function getAssetMeta(db: D1Database, assetId: string): Promise<StoredAsset | null> {
	const row = await db
		.prepare(`SELECT * FROM assets WHERE id = ?`)
		.bind(assetId)
		.first<StoredAsset>();
	return row ?? null;
}

export async function readAssetResponse(env: Env, assetId: string, articleId?: string): Promise<Response | null> {
	const meta = await getAssetMeta(env.DB, assetId);
	if (!meta || (articleId !== undefined && meta.article_id !== articleId)) return null;

	const obj = await env.ASSETS_BUCKET.get(meta.r2_key);
	if (!obj) return null;

	const headers = new Headers();
	headers.set("Content-Type", meta.mime_type || "application/octet-stream");
	headers.set("Cache-Control", "private, max-age=300");
	headers.set("X-Asset-Id", meta.id);
	headers.set("X-Content-Sha256", meta.content_sha256);
	return new Response(obj.body, { status: 200, headers });
}

export function decodeBase64ToBytes(b64: string): Uint8Array {
	const cleaned = b64.includes(",") ? b64.split(",", 2)[1] : b64;
	const binary = atob(cleaned.trim());
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}
