/**
 * Streamable HTTP MCP Server 端点（/mcp）：
 * 同时向 ChatGPT Dot / ChatGPT MCP / Hermes 暴露两类工具：
 * 1. 新闻采集工具：list_active_subscriptions / get_collection_guide / submit_news_items
 * 2. 写稿与配图协作工具：list_writing_jobs / get_topic_snapshot / submit_article_draft / upload_article_asset / get_article_asset
 *
 * 这样 ChatGPT 或 Hermes 可直接读取你在手机上勾选并冻结好的选题快照，
 * 复用反 AI 检测写作 skill 或自有额度写稿与生图，再安全回传到站点（受版本锁与候选版本机制保护）。
 */

import { Buffer } from "node:buffer";
import type { ArticleBlock } from "./lib/ai_provider.ts";
import { jsonResponse } from "./lib/http.ts";
import { makeId, nowUtcIso } from "./lib/time.ts";
import {
	ArticleVersionNotFoundError,
	getArticleDetail,
	saveArticleVersion,
	type PublicSource,
} from "./services/articles.ts";
import { decodeBase64ToBytes, readAssetResponse, storeAssetInR2 } from "./services/assets.ts";
import {
	COLLECTION_METHODS,
	COLLECTION_OUTCOMES,
	CollectionGuideError,
	getCollectionGuide,
	MAX_GUIDE_METHODS,
	MAX_SOURCE_OBSERVATIONS,
} from "./services/collection-guide.ts";
import { listActiveSubscriptionsForAgent } from "./services/editor.ts";
import {
	claimJob,
	finishJob,
	JobNotFoundError,
	LeaseConflictError,
	NewsSubmissionError,
	submitJobItems,
	submitNewsItems,
	type IngestItemInput,
} from "./services/ingestion.ts";

interface JsonRpcRequest {
	jsonrpc: "2.0";
	id?: string | number | null;
	method: string;
	params?: Record<string, unknown>;
}

const MCP_TOOLS = [
	// ---- 采集工具 ----
	{
		name: "submit_news_items",
		description:
			"Submit independently collected news to an active circle. Include source_observations and a stable run_id to update the shared collection guide with methods you actually tried. Use an empty items array when reporting observations only.",
		inputSchema: {
			type: "object",
			properties: {
				circle_id: { type: "string", description: "An active circle ID from list_active_subscriptions." },
				run_id: {
					type: "string", pattern: "^[a-zA-Z0-9_.:-]{1,128}$",
					description: "Generate a unique ID for this run when reporting observations. Reuse it on retry.",
				},
				source_observations: {
					type: "array", maxItems: MAX_SOURCE_OBSERVATIONS,
					items: {
						type: "object",
						properties: {
							source_name: { type: "string", maxLength: 100 },
							method: { type: "string", enum: COLLECTION_METHODS },
							endpoint: { type: "string", maxLength: 1024, description: "Public HTTP(S) entry point without credentials or run-specific query parameters." },
							query_template: {
								type: "object", maxProperties: 6, additionalProperties: { type: "string", maxLength: 160 },
								description: "Reusable non-secret query parameters, e.g. {\"query\":\"{topic}\",\"tags\":\"story\"}.",
							},
							query_used: { type: "string", maxLength: 240 },
							outcome: { type: "string", enum: COLLECTION_OUTCOMES },
							result_url: { type: "string", maxLength: 1024, description: "Optional original result URL discovered by this method." },
						},
						required: ["source_name", "method", "endpoint", "outcome"],
					},
				},
				items: {
					type: "array",
					description: "Prefer Simplified Chinese for titles and summaries. Technical terms and proper names may retain their original wording.",
					items: {
						type: "object",
						properties: {
							url: { type: "string", description: "Original article or post HTTP(S) URL." },
							title: { type: "string" },
							summary: { type: "string" },
							published_at: { type: ["string", "null"], description: "ISO 8601 UTC timestamp, or null when unknown." },
							coverage: { type: "string", enum: ["full", "summary_only", "title_only"] },
							evidence: {
								type: "array",
								items: {
									type: "object",
									properties: {
										quote: { type: "string", description: "Verbatim excerpt in the source's original language." },
										locator: { type: "string" },
									},
									required: ["quote"],
								},
							},
						},
						required: ["url", "title"],
					},
				},
			},
			required: ["circle_id", "items"],
		},
	},
	{
		name: "list_active_subscriptions",
		description: "List active news circles, their keyword rules, and optional sources to guide your search.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "get_collection_guide",
		description: "Read the latest shared collection guide before searching a circle. Returns a short list of reusable methods recently verified by Agents, with configured sources as a fallback. You can also discover sources outside the guide.",
		inputSchema: {
			type: "object",
			properties: {
				circle_id: { type: "string", description: "An active circle ID from list_active_subscriptions." },
				methods: { type: "array", items: { type: "string", enum: COLLECTION_METHODS }, minItems: 1, maxItems: COLLECTION_METHODS.length },
				limit: { type: "integer", minimum: 1, maximum: MAX_GUIDE_METHODS, default: 6 },
			},
			required: ["circle_id"],
		},
	},
	// ---- 外部 Agent 写稿与配图工具 ----
	{
		name: "list_writing_jobs",
		description:
			"List articles/topics waiting for an external agent (ChatGPT/Hermes) to write or illustrate, or recent draft articles.",
		inputSchema: {
			type: "object",
			properties: {
				status: {
					type: "string",
					description: "Optional filter: 'awaiting_agent' (default) or 'all'.",
				},
				limit: { type: "integer" },
			},
		},
	},
	{
		name: "get_topic_snapshot",
		description:
			"Read an article's frozen topic brief (including writing_requirements), selected source materials, and current draft. For a revision, pass version to also receive the exact base draft in requested_draft.",
		inputSchema: {
			type: "object",
			properties: {
				article_id: { type: "string" },
				version: { type: "integer", minimum: 1, description: "Optional exact draft version to revise." },
			},
			required: ["article_id"],
		},
	},
	{
		name: "upload_article_asset",
		description:
			"Upload a cover or inline illustration (base64 encoded PNG/JPEG/WEBP/SVG) to the private R2 bucket and return a stable asset_id. Optionally attaches to cover or a specific block_id.",
		inputSchema: {
			type: "object",
			properties: {
				article_id: { type: "string" },
				purpose: { type: "string", enum: ["cover", "body"] },
				mime_type: { type: "string", description: "e.g. image/png, image/jpeg, image/webp" },
				content_base64: { type: "string" },
				prompt: { type: "string" },
			},
			required: ["article_id", "purpose", "mime_type", "content_base64"],
		},
	},
	{
		name: "get_article_asset",
		description: "Read an existing cover or inline image belonging to this article. Use the asset_id from the draft to inspect the original image before revising it.",
		inputSchema: {
			type: "object",
			properties: {
				article_id: { type: "string" },
				asset_id: { type: "string" },
			},
			required: ["article_id", "asset_id"],
		},
	},
	{
		name: "submit_article_draft",
		description:
			"Submit a structured draft with citation_item_ids. Set as_candidate to true for an editorial revision that must be reviewed before becoming the current version. Concurrent edits also cause the draft to be saved as a candidate.",
		inputSchema: {
			type: "object",
			properties: {
				article_id: { type: "string" },
				base_version: { type: "integer" },
				as_candidate: { type: "boolean", description: "Save as a candidate based on the exact base_version." },
				title: { type: "string" },
				digest: { type: "string" },
				cover_asset_id: { type: ["string", "null"] },
				blocks: {
					type: "array",
					description:
						"Structured blocks: { id?, type: heading|paragraph|quote|list|image|divider, level?, text?, items?, citation_item_ids?, needs_verification?, asset_id?, caption?, image_prompt? }",
					items: { type: "object" },
				},
				public_sources: {
					type: "array",
					items: {
						type: "object",
						properties: {
							title: { type: "string" },
							url: { type: "string" },
							source: { type: "string" },
						},
						required: ["title", "url"],
					},
				},
				job_id: { type: "string", description: "Optional generation_job ID to mark succeeded." },
			},
			required: ["article_id", "base_version", "title", "blocks"],
		},
	},
];

function rpcResult(id: string | number | null | undefined, result: unknown): Response {
	return jsonResponse({ jsonrpc: "2.0", id: id ?? null, result });
}

function rpcError(
	id: string | number | null | undefined,
	code: number,
	message: string,
	status: number = 200,
): Response {
	return jsonResponse({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status);
}

export async function listWritingJobsForAgent(
	db: D1Database,
	statusFilter: string = "awaiting_agent",
	limit: number = 20,
) {
	const safeLimit = Math.min(Math.max(limit || 20, 1), 50);
	const sql =
		statusFilter === "all"
			? `SELECT gj.id AS job_id, gj.status AS job_status, gj.job_type, gj.article_id, gj.topic_id,
			          gj.base_version, gj.created_at, t.title AS topic_title, t.angle, t.audience,
			          t.article_type, t.image_requirements, t.writing_requirements, a.current_version
			   FROM generation_jobs gj
			   LEFT JOIN topics t ON t.id = gj.topic_id
			   LEFT JOIN articles a ON a.id = gj.article_id
			   ORDER BY gj.created_at DESC LIMIT ?`
			: `SELECT gj.id AS job_id, gj.status AS job_status, gj.job_type, gj.article_id, gj.topic_id,
			          gj.base_version, gj.created_at, t.title AS topic_title, t.angle, t.audience,
			          t.article_type, t.image_requirements, t.writing_requirements, a.current_version
			   FROM generation_jobs gj
			   LEFT JOIN topics t ON t.id = gj.topic_id
			   LEFT JOIN articles a ON a.id = gj.article_id
			   WHERE gj.status = ?
			   ORDER BY gj.created_at DESC LIMIT ?`;

	const stmt =
		statusFilter === "all"
			? db.prepare(sql).bind(safeLimit)
			: db.prepare(sql).bind(statusFilter, safeLimit);
	const rows = await stmt.all<Record<string, unknown>>();
	return rows.results ?? [];
}

export async function submitExternalAgentDraft(
	env: Env,
	callerIdentity: string,
	args: {
		article_id: string;
		base_version: number;
		title: string;
		digest?: string;
		cover_asset_id?: string | null;
		blocks: Array<Partial<ArticleBlock>>;
		public_sources?: PublicSource[];
		job_id?: string;
		as_candidate?: boolean;
	},
) {
	const normalizedBlocks: ArticleBlock[] = (args.blocks ?? []).map((b) => ({
		id: b.id ? String(b.id) : makeId("blk"),
		type: (b.type as ArticleBlock["type"]) || "paragraph",
		level: b.level,
		text: b.text,
		items: Array.isArray(b.items) ? b.items.map(String) : undefined,
		citation_item_ids: Array.isArray(b.citation_item_ids)
			? b.citation_item_ids.map(String)
			: [],
		needs_verification: b.needs_verification || undefined,
		asset_id: b.asset_id ?? null,
		image_prompt: b.image_prompt,
		caption: b.caption,
		image_status:
			b.type === "image"
				? b.asset_id
					? "ready"
					: b.image_status ?? "pending"
				: undefined,
	}));

	const saved = await saveArticleVersion(env.DB, args.article_id, {
		base_version: Number(args.base_version),
		title: args.title,
		digest: args.digest ?? "",
		cover_asset_id: args.cover_asset_id,
		blocks: normalizedBlocks,
		public_sources: args.public_sources,
		created_by: `agent:${callerIdentity}`,
		mode: "background",
		as_candidate: args.as_candidate,
	});

	if (args.job_id) {
		await env.DB.prepare(
			`UPDATE generation_jobs
			 SET status = 'succeeded', current_step = 'completed_by_agent',
			     result_json = ?, updated_at = ?
			 WHERE id = ?`,
		)
			.bind(JSON.stringify(saved), nowUtcIso(), args.job_id)
			.run();
	}

	return saved;
}

export async function handleMcpRequest(
	request: Request,
	env: Env,
	callerIdentity: string,
): Promise<Response> {
	if (request.method === "GET") {
		return jsonResponse({
			name: "mp-studio-mcp",
			version: "0.2.0",
			protocol: "MCP Streamable HTTP (JSON-RPC 2.0 via POST /mcp)",
			tools: MCP_TOOLS.map((t) => t.name),
		});
	}

	if (request.method !== "POST") {
		return rpcError(null, -32600, "Method not allowed; use POST for JSON-RPC", 405);
	}

	let body: JsonRpcRequest;
	try {
		body = (await request.json()) as JsonRpcRequest;
	} catch {
		return rpcError(null, -32700, "Invalid JSON payload", 400);
	}

	if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
		return rpcError(body?.id, -32600, "Invalid JSON-RPC 2.0 request", 400);
	}

	if (body.method === "initialize") {
		return rpcResult(body.id, {
			protocolVersion: "2025-03-26",
			capabilities: { tools: { listChanged: false } },
			serverInfo: { name: "mp-studio-mcp", version: "0.2.0" },
		});
	}

	if (body.method === "notifications/initialized" || body.method === "ping") {
		return rpcResult(body.id, {});
	}

	if (body.method === "tools/list") {
		return rpcResult(body.id, { tools: MCP_TOOLS });
	}

	if (body.method === "tools/call") {
		const params = body.params ?? {};
		const name = String(params.name ?? "");
		const args = (params.arguments ?? {}) as Record<string, unknown>;

		try {
			let data: unknown;
			if (name === "submit_news_items") {
				data = await submitNewsItems(env.DB, args, callerIdentity);
			} else if (name === "list_active_subscriptions") {
				data = { circles: await listActiveSubscriptionsForAgent(env.DB) };
			} else if (name === "get_collection_guide") {
				data = await getCollectionGuide(env.DB, args);
			} else if (name === "claim_collection_job") {
				const claimed = await claimJob(env.DB, {
					agentId: String(args.agent_id ?? callerIdentity),
					capabilities: Array.isArray(args.capabilities) ? args.capabilities.map(String) : undefined,
					leaseSeconds: typeof args.lease_seconds === "number" ? args.lease_seconds : undefined,
				});
				data = { job: claimed };
			} else if (name === "submit_collection_items") {
				data = await submitJobItems(env.DB, String(args.job_id ?? ""), {
					lease_token: String(args.lease_token ?? ""),
					batch_id: String(args.batch_id ?? ""),
					items: Array.isArray(args.items) ? (args.items as IngestItemInput[]) : [],
				});
			} else if (name === "finish_collection_job") {
				data = await finishJob(env.DB, String(args.job_id ?? ""), {
					lease_token: String(args.lease_token ?? ""),
					status: args.status === "failed" ? "failed" : "succeeded",
					cursor_token: typeof args.cursor_token === "string" ? args.cursor_token : null,
					error_message: typeof args.error_message === "string" ? args.error_message : null,
				});
			} else if (name === "list_writing_jobs") {
				data = {
					jobs: await listWritingJobsForAgent(
						env.DB,
						typeof args.status === "string" ? args.status : "awaiting_agent",
						typeof args.limit === "number" ? args.limit : 20,
					),
				};
			} else if (name === "get_topic_snapshot") {
				const version = args.version;
				if (version !== undefined && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)) {
					throw new Error("version must be a positive integer");
				}
				const detail = await getArticleDetail(env.DB, String(args.article_id ?? ""), version);
				if (!detail) throw new Error(`Article '${args.article_id}' not found`);
				data = detail;
			} else if (name === "upload_article_asset") {
				const bytes = decodeBase64ToBytes(String(args.content_base64 ?? ""));
				const stored = await storeAssetInR2(env, {
					articleId: String(args.article_id ?? ""),
					purpose: args.purpose === "cover" ? "cover" : "body",
					bytes,
					mimeType: String(args.mime_type ?? "image/png"),
					prompt: typeof args.prompt === "string" ? args.prompt : null,
				});
				data = { asset_id: stored.id, r2_key: stored.r2_key, mime_type: stored.mime_type };
			} else if (name === "get_article_asset") {
				const assetId = String(args.asset_id ?? "");
				const asset = await readAssetResponse(env, assetId, String(args.article_id ?? ""));
				if (!asset) throw new Error(`Asset '${assetId}' not found for this article`);
				const mimeType = asset.headers.get("Content-Type") ?? "";
				if (!mimeType.startsWith("image/")) throw new Error("Asset is not an image");
				return rpcResult(body.id, {
					content: [{ type: "image", mimeType, data: Buffer.from(await asset.arrayBuffer()).toString("base64") }],
				});
			} else if (name === "submit_article_draft") {
				const asCandidate = args.as_candidate === true;
				const baseVersion = Number(args.base_version ?? (asCandidate ? NaN : 1));
				if (asCandidate && (!Number.isSafeInteger(baseVersion) || baseVersion < 1)) {
					throw new Error("A positive base_version is required for a candidate revision");
				}
				data = await submitExternalAgentDraft(env, callerIdentity, {
					article_id: String(args.article_id ?? ""),
					base_version: baseVersion,
					as_candidate: asCandidate,
					title: String(args.title ?? ""),
					digest: typeof args.digest === "string" ? args.digest : "",
					cover_asset_id:
						args.cover_asset_id === null || typeof args.cover_asset_id === "string"
							? args.cover_asset_id
							: undefined,
					blocks: Array.isArray(args.blocks) ? (args.blocks as Array<Partial<ArticleBlock>>) : [],
					public_sources: Array.isArray(args.public_sources)
						? (args.public_sources as PublicSource[])
						: undefined,
					job_id: typeof args.job_id === "string" ? args.job_id : undefined,
				});
			} else {
				return rpcError(body.id, -32601, `Unknown MCP tool: ${name}`);
			}

			return rpcResult(body.id, {
				content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
				structuredContent: data,
				isError: false,
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			const code =
				err instanceof LeaseConflictError
					? "LEASE_CONFLICT"
					: err instanceof JobNotFoundError
						? "JOB_NOT_FOUND"
						: err instanceof NewsSubmissionError || err instanceof CollectionGuideError
							? err.status === 404 ? "CIRCLE_NOT_FOUND" : "INVALID_PAYLOAD"
						: err instanceof ArticleVersionNotFoundError
							? "VERSION_NOT_FOUND"
						: "TOOL_ERROR";
			return rpcResult(body.id, {
				content: [{ type: "text", text: JSON.stringify({ error: code, message: msg }) }],
				isError: true,
			});
		}
	}

	return rpcError(body.id, -32601, `Method not found: ${body.method}`);
}
