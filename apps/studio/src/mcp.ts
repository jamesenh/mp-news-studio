/**
 * Streamable HTTP MCP Server 端点（/mcp）：
 * 同时向 ChatGPT Dot / ChatGPT MCP / Hermes 暴露两类工具：
 * 1. 新闻采集工具：claim_collection_job / submit_collection_items / finish_collection_job / list_active_subscriptions
 * 2. 写稿与配图协作工具：list_writing_jobs / get_topic_snapshot / submit_article_draft / upload_article_asset
 *
 * 这样 ChatGPT 或 Hermes 可直接读取你在手机上勾选并冻结好的选题快照，
 * 复用反 AI 检测写作 skill 或自有额度写稿与生图，再安全回传到站点（受版本锁与候选版本机制保护）。
 */

import type { ArticleBlock } from "./lib/ai_provider.ts";
import { jsonResponse } from "./lib/http.ts";
import { makeId, nowUtcIso } from "./lib/time.ts";
import {
	getArticleDetail,
	saveArticleVersion,
	type PublicSource,
} from "./services/articles.ts";
import { decodeBase64ToBytes, storeAssetInR2 } from "./services/assets.ts";
import { listCirclesWithSubscriptions } from "./services/editor.ts";
import {
	claimJob,
	finishJob,
	JobNotFoundError,
	LeaseConflictError,
	submitJobItems,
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
		name: "claim_collection_job",
		description:
			"Atomically claim one due news collection job (e.g. X platform watchlist or RSS/web source). Returns { job: null } if none available.",
		inputSchema: {
			type: "object",
			properties: {
				agent_id: { type: "string" },
				capabilities: { type: "array", items: { type: "string" } },
				lease_seconds: { type: "integer" },
			},
			required: ["agent_id"],
		},
	},
	{
		name: "submit_collection_items",
		description:
			"Submit a batch of collected news items for a claimed job. Idempotent by batch_id; deduplicates canonical URLs and auto-clusters events.",
		inputSchema: {
			type: "object",
			properties: {
				job_id: { type: "string" },
				lease_token: { type: "string" },
				batch_id: { type: "string" },
				items: { type: "array", items: { type: "object" } },
			},
			required: ["job_id", "lease_token", "batch_id", "items"],
		},
	},
	{
		name: "finish_collection_job",
		description:
			"Finalize a claimed collection job as succeeded (advancing cursor) or failed (keeping recoverable cursor).",
		inputSchema: {
			type: "object",
			properties: {
				job_id: { type: "string" },
				lease_token: { type: "string" },
				status: { type: "string", enum: ["succeeded", "failed"] },
				cursor_token: { type: ["string", "null"] },
				error_message: { type: ["string", "null"] },
			},
			required: ["job_id", "lease_token", "status"],
		},
	},
	{
		name: "list_active_subscriptions",
		description: "List configured news circles, sources, capabilities, and next run schedules.",
		inputSchema: { type: "object", properties: {} },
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
			"Read an article's frozen topic brief, selected source materials (original URLs, dates, summaries, evidence quotes), and current draft version.",
		inputSchema: {
			type: "object",
			properties: {
				article_id: { type: "string" },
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
		name: "submit_article_draft",
		description:
			"Submit a structured draft written by ChatGPT or Hermes for an article. Preserves citation_item_ids for fact traceability. If the editor modified the article concurrently, saves safely as a candidate version instead of overwriting.",
		inputSchema: {
			type: "object",
			properties: {
				article_id: { type: "string" },
				base_version: { type: "integer" },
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
			          t.article_type, t.image_requirements, a.current_version
			   FROM generation_jobs gj
			   LEFT JOIN topics t ON t.id = gj.topic_id
			   LEFT JOIN articles a ON a.id = gj.article_id
			   ORDER BY gj.created_at DESC LIMIT ?`
			: `SELECT gj.id AS job_id, gj.status AS job_status, gj.job_type, gj.article_id, gj.topic_id,
			          gj.base_version, gj.created_at, t.title AS topic_title, t.angle, t.audience,
			          t.article_type, t.image_requirements, a.current_version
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
			if (name === "claim_collection_job") {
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
			} else if (name === "list_active_subscriptions") {
				data = { circles: await listCirclesWithSubscriptions(env.DB) };
			} else if (name === "list_writing_jobs") {
				data = {
					jobs: await listWritingJobsForAgent(
						env.DB,
						typeof args.status === "string" ? args.status : "awaiting_agent",
						typeof args.limit === "number" ? args.limit : 20,
					),
				};
			} else if (name === "get_topic_snapshot") {
				const detail = await getArticleDetail(env.DB, String(args.article_id ?? ""));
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
			} else if (name === "submit_article_draft") {
				data = await submitExternalAgentDraft(env, callerIdentity, {
					article_id: String(args.article_id ?? ""),
					base_version: Number(args.base_version ?? 1),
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
						: "TOOL_ERROR";
			return rpcResult(body.id, {
				content: [{ type: "text", text: JSON.stringify({ error: code, message: msg }) }],
				isError: true,
			});
		}
	}

	return rpcError(body.id, -32601, `Method not found: ${body.method}`);
}
