import { suggestAngles, type ArticleBlock } from "./lib/ai_provider.ts";
import { authenticateRole } from "./lib/auth.ts";
import { errorResponse, jsonResponse, parseJsonBody } from "./lib/http.ts";
import { makeId, nowUtcIso } from "./lib/time.ts";
import {
	handleMcpRequest,
	listWritingJobsForAgent,
	submitExternalAgentDraft,
} from "./mcp.ts";
import {
	adoptCandidateVersion,
	ArticleVersionNotFoundError,
	createTopicArticleAndJob,
	freezeItemsIntoTopic,
	getArticleDetail,
	listArticles,
	renderArticleWeChatHtml,
	saveArticleVersion,
	VersionConflictError,
	type PublicSource,
} from "./services/articles.ts";
import {
	decodeBase64ToBytes,
	readAssetResponse,
	storeAssetInR2,
} from "./services/assets.ts";
import { CollectionGuideError, getCollectionGuide, listCollectionMethodsForEditor } from "./services/collection-guide.ts";
import { checkDraftHandoff, claimDraftHandoff, issueDraftHandoff, verifyDraftHandoff } from "./services/draft-handoff.ts";
import {
	addSourceSubscription,
	createCircle,
	listActiveSubscriptionsForAgent,
	listCirclesWithSubscriptions,
	listEventsWithItems,
	listRecentJobs,
	mergeEvents,
	splitItemFromEvent,
	updateSubscription,
} from "./services/editor.ts";
import {
	claimJob,
	finishJob,
	JobNotFoundError,
	LeaseConflictError,
	NewsSubmissionError,
	submitJobItems,
	submitNewsItems,
	type IngestItemInput,
	type NewsSubmissionInput,
} from "./services/ingestion.ts";
import {
	claimNextPublishOperation,
	createPublishOperation,
	isAssetAuthorizedForPublisher,
	listArticlePublishOperations,
	reportPublishOperationResult,
} from "./services/publishing.ts";
import { renderStudioHtml } from "./ui.ts";

export { ArticleGenerationWorkflow } from "./workflows/article_generation.ts";

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;
		const method = request.method.toUpperCase();

		console.log(JSON.stringify({ event: "http_request", method, path }));

		try {
			// ---- 公开健康检查 ----
			if (path === "/health" && method === "GET") {
				return jsonResponse({
					ok: true,
					service: "mp-studio",
					domain: env.SITE_DOMAIN,
					timezone: env.APP_TIMEZONE,
					stage: "phase-4-full-loop",
					providers: {
						llm_configured: Boolean(env.LLM_API_BASE_URL?.trim() && env.LLM_API_KEY?.trim()),
						image_configured: Boolean(env.IMAGE_API_BASE_URL?.trim() && env.IMAGE_API_KEY?.trim()),
						external_agent_mcp: "/mcp",
					},
				});
			}

			// ---- 编辑台前端页面 ----
			if (path === "/" && method === "GET") {
				return new Response(renderStudioHtml(env.SITE_DOMAIN), {
					headers: { "Content-Type": "text/html; charset=utf-8" },
				});
			}

			// ---- MCP 端点（ChatGPT Dot / ChatGPT MCP / Hermes，独立 agent 身份） ----
			if (path === "/mcp") {
				const auth = await authenticateRole(request, env, "agent", ctx);
				if (!auth.ok) {
					return errorResponse(auth.status ?? 401, "UNAUTHORIZED", auth.error ?? "Unauthorized");
				}
				return handleMcpRequest(request, env, auth.identity ?? "mcp-agent");
			}

			// ---- Agent HTTP 接口（采集 + 外部写稿配图，独立 agent 身份） ----
			if (path.startsWith("/api/agent/")) {
				const auth = await authenticateRole(request, env, "agent", ctx);
				if (!auth.ok) {
					return errorResponse(auth.status ?? 401, "UNAUTHORIZED", auth.error ?? "Unauthorized");
				}

				if (path === "/api/agent/subscriptions" && method === "GET") {
					return jsonResponse({ circles: await listActiveSubscriptionsForAgent(env.DB) });
				}

				const guideMatch = path.match(/^\/api\/agent\/circles\/([^/]+)\/collection-guide$/);
				if (guideMatch && method === "GET") {
					const methods = url.searchParams.get("methods");
					const limit = url.searchParams.get("limit");
					return jsonResponse(await getCollectionGuide(env.DB, {
						circle_id: decodeURIComponent(guideMatch[1]),
						methods: methods === null ? undefined : methods.split(","),
						limit: limit === null ? undefined : Number(limit),
					}));
				}

				if (path === "/api/agent/news/items" && method === "POST") {
					const body = await parseJsonBody<NewsSubmissionInput>(request);
					return jsonResponse(await submitNewsItems(env.DB, body, auth.identity ?? "agent-token"));
				}

				if (path === "/api/agent/jobs/claim" && method === "POST") {
					const body = (await parseJsonBody<{
						agent_id?: string;
						capabilities?: string[];
						lease_seconds?: number;
					}>(request)) ?? {};

					const claimed = await claimJob(env.DB, {
						agentId: body.agent_id?.trim() || auth.identity || "agent",
						capabilities: Array.isArray(body.capabilities) ? body.capabilities : undefined,
						leaseSeconds: typeof body.lease_seconds === "number" ? body.lease_seconds : undefined,
					});

					if (!claimed) return new Response(null, { status: 204 });
					return jsonResponse(claimed, 200);
				}

				const itemsMatch = path.match(/^\/api\/agent\/jobs\/([^/]+)\/items$/);
				if (itemsMatch && method === "POST") {
					const jobId = decodeURIComponent(itemsMatch[1]);
					const body = await parseJsonBody<{
						lease_token?: string;
						batch_id?: string;
						items?: IngestItemInput[];
					}>(request);
					if (!body || !body.lease_token || !body.batch_id || !Array.isArray(body.items)) {
						return errorResponse(
							400,
							"INVALID_PAYLOAD",
							"lease_token, batch_id and items[] are required",
						);
					}
					return jsonResponse(
						await submitJobItems(env.DB, jobId, {
							lease_token: body.lease_token,
							batch_id: body.batch_id,
							items: body.items,
						}),
					);
				}

				const finishMatch = path.match(/^\/api\/agent\/jobs\/([^/]+)\/finish$/);
				if (finishMatch && method === "POST") {
					const jobId = decodeURIComponent(finishMatch[1]);
					const body = await parseJsonBody<{
						lease_token?: string;
						status?: "succeeded" | "failed";
						cursor_token?: string | null;
						error_message?: string | null;
					}>(request);
					if (!body || !body.lease_token) {
						return errorResponse(400, "INVALID_PAYLOAD", "lease_token is required");
					}
					return jsonResponse(
						await finishJob(env.DB, jobId, {
							lease_token: body.lease_token,
							status: body.status === "failed" ? "failed" : "succeeded",
							cursor_token: body.cursor_token ?? null,
							error_message: body.error_message ?? null,
						}),
					);
				}

				// 外部 Agent 写稿与配图 HTTP 通道（与 MCP 工具共用逻辑）
				if (path === "/api/agent/writing/jobs" && method === "GET") {
					const status = url.searchParams.get("status") ?? "awaiting_agent";
					const limit = Number(url.searchParams.get("limit") ?? "20");
					return jsonResponse({ jobs: await listWritingJobsForAgent(env.DB, status, limit) });
				}

				const snapMatch = path.match(/^\/api\/agent\/articles\/([^/]+)\/snapshot$/);
				if (snapMatch && method === "GET") {
					const versionParam = url.searchParams.get("version");
					const version = versionParam === null ? undefined : Number(versionParam);
					if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) {
						return errorResponse(400, "INVALID_PAYLOAD", "version must be a positive integer");
					}
					const detail = await getArticleDetail(env.DB, decodeURIComponent(snapMatch[1]), version);
					if (!detail) return errorResponse(404, "NOT_FOUND", "Article not found");
					return jsonResponse(detail);
				}

				const draftSubmitMatch = path.match(/^\/api\/agent\/articles\/([^/]+)\/draft$/);
				if (draftSubmitMatch && method === "POST") {
					const articleId = decodeURIComponent(draftSubmitMatch[1]);
					const body = await parseJsonBody<{
						base_version?: number;
						title?: string;
						digest?: string;
						cover_asset_id?: string | null;
						blocks?: Array<Partial<ArticleBlock>>;
						public_sources?: PublicSource[];
						job_id?: string;
						as_candidate?: boolean;
					}>(request);
					if (!body?.title || !Array.isArray(body.blocks)) {
						return errorResponse(400, "INVALID_PAYLOAD", "title and blocks[] are required");
					}
					const asCandidate = body.as_candidate === true;
					const baseVersion = Number(body.base_version ?? (asCandidate ? NaN : 1));
					if (asCandidate && (!Number.isSafeInteger(baseVersion) || baseVersion < 1)) {
						return errorResponse(400, "INVALID_PAYLOAD", "A positive base_version is required for a candidate revision");
					}
					return jsonResponse(
						await submitExternalAgentDraft(env, auth.identity ?? "agent", {
							article_id: articleId,
							base_version: baseVersion,
							as_candidate: asCandidate,
							title: body.title,
							digest: body.digest,
							cover_asset_id: body.cover_asset_id,
							blocks: body.blocks,
							public_sources: body.public_sources,
							job_id: body.job_id,
						}),
					);
				}

				const agentAssetMatch = path.match(/^\/api\/agent\/articles\/([^/]+)\/assets$/);
				if (agentAssetMatch && method === "POST") {
					const articleId = decodeURIComponent(agentAssetMatch[1]);
					const body = await parseJsonBody<{
						purpose?: "cover" | "body";
						mime_type?: string;
						content_base64?: string;
						prompt?: string;
					}>(request);
					if (!body?.content_base64 || !body?.mime_type) {
						return errorResponse(400, "INVALID_PAYLOAD", "mime_type and content_base64 are required");
					}
					const stored = await storeAssetInR2(env, {
						articleId,
						purpose: body.purpose === "cover" ? "cover" : "body",
						bytes: decodeBase64ToBytes(body.content_base64),
						mimeType: body.mime_type,
						prompt: body.prompt ?? null,
					});
					return jsonResponse(stored, 201);
				}

				const agentReadAssetMatch = path.match(/^\/api\/agent\/articles\/([^/]+)\/assets\/([^/]+)$/);
				if (agentReadAssetMatch && method === "GET") {
					const [, articleId, assetId] = agentReadAssetMatch;
					const asset = await readAssetResponse(env, decodeURIComponent(assetId), decodeURIComponent(articleId));
					if (!asset) return errorResponse(404, "NOT_FOUND", "Asset not found");
					asset.headers.set("X-Content-Type-Options", "nosniff");
					asset.headers.set("Content-Disposition", "attachment");
					return asset;
				}

				return errorResponse(404, "NOT_FOUND", `Unknown agent endpoint: ${method} ${path}`);
			}

			// ---- 编辑台 API（独立 editor 身份 / Cloudflare Access） ----
			if (path.startsWith("/api/editor/")) {
				const auth = await authenticateRole(request, env, "editor", ctx);
				if (!auth.ok) {
					return errorResponse(auth.status ?? 401, "UNAUTHORIZED", auth.error ?? "Unauthorized");
				}

				// -- 圈子、来源与调度 --
				if (path === "/api/editor/circles" && method === "GET") {
					return jsonResponse({ circles: await listCirclesWithSubscriptions(env.DB) });
				}

				const collectionMethodsMatch = path.match(/^\/api\/editor\/circles\/([^/]+)\/collection-methods$/);
				if (collectionMethodsMatch && method === "GET") {
					return jsonResponse(await listCollectionMethodsForEditor(
						env.DB, decodeURIComponent(collectionMethodsMatch[1]), Number(url.searchParams.get("offset") ?? 0),
					));
				}

				if (path === "/api/editor/circles" && method === "POST") {
					const body = await parseJsonBody<{
						name?: string;
						slug?: string;
						description?: string;
						include_keywords?: string[];
						exclude_keywords?: string[];
					}>(request);
					if (!body?.name?.trim()) return errorResponse(400, "INVALID_PAYLOAD", "name is required");
					return jsonResponse(
						await createCircle(env.DB, {
							name: body.name,
							slug: body.slug,
							description: body.description,
							include_keywords: body.include_keywords,
							exclude_keywords: body.exclude_keywords,
						}),
						201,
					);
				}

				if (path === "/api/editor/subscriptions" && method === "POST") {
					const body = await parseJsonBody<{
						circle_id?: string;
						name?: string;
						url?: string;
						source_type?: string;
						collector_capability?: string;
						interval_minutes?: number;
						include_keywords?: string[];
						exclude_keywords?: string[];
						config?: Record<string, unknown>;
					}>(request);
					if (!body?.circle_id || !body?.name || !body?.url || !body?.source_type) {
						return errorResponse(400, "INVALID_PAYLOAD", "circle_id, name, url and source_type are required");
					}
					return jsonResponse(
						await addSourceSubscription(env.DB, {
							circle_id: body.circle_id,
							name: body.name,
							url: body.url,
							source_type: body.source_type,
							collector_capability: body.collector_capability,
							interval_minutes: body.interval_minutes,
							include_keywords: body.include_keywords,
							exclude_keywords: body.exclude_keywords,
							config: body.config,
						}),
						201,
					);
				}

				const subMatch = path.match(/^\/api\/editor\/subscriptions\/([^/]+)$/);
				if (subMatch && method === "PATCH") {
					const body = (await parseJsonBody<{
						enabled?: boolean;
						interval_minutes?: number;
						include_keywords?: string[];
						exclude_keywords?: string[];
					}>(request)) ?? {};
					const updated = await updateSubscription(env.DB, decodeURIComponent(subMatch[1]), body);
					if (!updated) return errorResponse(404, "NOT_FOUND", "Subscription not found");
					return jsonResponse(updated);
				}

				if (path === "/api/editor/jobs" && method === "GET") {
					return jsonResponse({ jobs: await listRecentJobs(env.DB, Number(url.searchParams.get("limit") ?? "30")) });
				}

				// -- 新闻与事件 --
				if (path === "/api/editor/events" && method === "GET") {
					return jsonResponse({
						events: await listEventsWithItems(env.DB, {
							circleId: url.searchParams.get("circle_id") || undefined,
							sourceId: url.searchParams.get("source_id") || undefined,
							timeBasis: url.searchParams.get("time_basis") === "discovered" ? "discovered" : "published",
							since: url.searchParams.get("since") || undefined,
							query: url.searchParams.get("q") || undefined,
							limit: Number(url.searchParams.get("limit") ?? "40"),
						}),
					});
				}

				if (path === "/api/editor/events/merge" && method === "POST") {
					const body = await parseJsonBody<{
						target_event_id?: string;
						source_event_ids?: string[];
						title?: string;
					}>(request);
					if (!body?.target_event_id || !Array.isArray(body.source_event_ids)) {
						return errorResponse(400, "INVALID_PAYLOAD", "target_event_id and source_event_ids[] are required");
					}
					return jsonResponse(await mergeEvents(env.DB, body.target_event_id, body.source_event_ids, body.title));
				}

				if (path === "/api/editor/events/split" && method === "POST") {
					const body = await parseJsonBody<{ event_id?: string; item_id?: string }>(request);
					if (!body?.event_id || !body?.item_id) {
						return errorResponse(400, "INVALID_PAYLOAD", "event_id and item_id are required");
					}
					return jsonResponse(await splitItemFromEvent(env.DB, body.event_id, body.item_id));
				}

				// -- 阶段 3：选题、写稿、配图、版本与私有图库 --
				if (path === "/api/editor/topics/suggest-angles" && method === "POST") {
					const body = await parseJsonBody<{ item_ids?: string[] }>(request);
					const ids = (body?.item_ids ?? []).filter(Boolean);
					if (ids.length === 0) return errorResponse(400, "INVALID_PAYLOAD", "item_ids[] is required");
					const placeholders = ids.map(() => "?").join(",");
					const rows = await env.DB.prepare(
						`SELECT title, source_name, summary FROM items WHERE id IN (${placeholders})`,
					)
						.bind(...ids)
						.all<{ title: string; source_name: string; summary: string }>();
					const suggestions = await suggestAngles(env, rows.results ?? []);
					return jsonResponse({ suggestions });
				}

				if (path === "/api/editor/topics" && method === "POST") {
					const body = await parseJsonBody<{
						circle_id?: string;
						item_ids?: string[];
						title?: string;
						angle?: string;
						audience?: string;
						article_type?: string;
						image_requirements?: string;
						writing_requirements?: string;
						execution_mode?: "workflow" | "external_agent";
					}>(request);
					if (!body?.item_ids?.length || !body?.angle?.trim()) {
						return errorResponse(400, "INVALID_PAYLOAD", "item_ids[] and angle are required");
					}
					if (body.writing_requirements !== undefined && typeof body.writing_requirements !== "string") {
						return errorResponse(400, "INVALID_PAYLOAD", "writing_requirements must be a string");
					}
					const created = await createTopicArticleAndJob(env, {
						circle_id: body.circle_id,
						item_ids: body.item_ids,
						title: body.title,
						angle: body.angle,
						audience: body.audience,
						article_type: body.article_type,
						image_requirements: body.image_requirements,
						writing_requirements: body.writing_requirements,
						execution_mode: body.execution_mode,
					});
					// 按方案要求返回 202 Accepted 与任务 ID，编辑可立即离开页面
					return jsonResponse(created, 202);
				}

				const appendMatch = path.match(/^\/api\/editor\/topics\/([^/]+)\/append-items$/);
				if (appendMatch && method === "POST") {
					const body = await parseJsonBody<{ item_ids?: string[] }>(request);
					if (!body?.item_ids?.length) {
						return errorResponse(400, "INVALID_PAYLOAD", "item_ids[] is required");
					}
					const inputs = await freezeItemsIntoTopic(env.DB, decodeURIComponent(appendMatch[1]), body.item_ids);
					return jsonResponse({ snapshot_inputs: inputs });
				}

				if (path === "/api/editor/articles" && method === "GET") {
					return jsonResponse({
						articles: await listArticles(env.DB, Number(url.searchParams.get("limit") ?? "30")),
					});
				}

				const artMatch = path.match(/^\/api\/editor\/articles\/([^/]+)$/);
				if (artMatch && method === "GET") {
					const detail = await getArticleDetail(env.DB, decodeURIComponent(artMatch[1]));
					if (!detail) return errorResponse(404, "NOT_FOUND", "Article not found");
					const previewHtml = detail.current
						? renderArticleWeChatHtml(detail.current.blocks, detail.current.public_sources, {
								includeEvidenceMarkers: false,
								assetUrlResolver: (id) => `asset://${id}`,
							})
						: "";
					return jsonResponse({ ...detail, formal_wechat_html: previewHtml });
				}

				if (artMatch && method === "PUT") {
					const articleId = decodeURIComponent(artMatch[1]);
					const body = await parseJsonBody<{
						base_version?: number;
						title?: string;
						digest?: string;
						cover_asset_id?: string | null;
						blocks?: ArticleBlock[];
						public_sources?: PublicSource[];
						force_keep_mine?: boolean;
					}>(request);
					if (typeof body?.base_version !== "number" || typeof body?.title !== "string" || !Array.isArray(body?.blocks)) {
						return errorResponse(400, "INVALID_PAYLOAD", "base_version, title and blocks[] are required");
					}
					const saved = await saveArticleVersion(env.DB, articleId, {
						base_version: body.base_version,
						title: body.title,
						digest: body.digest ?? "",
						cover_asset_id: body.cover_asset_id,
						blocks: body.blocks,
						public_sources: body.public_sources,
						created_by: auth.identity ?? "editor",
						mode: "editor",
						force_keep_mine: Boolean(body.force_keep_mine),
					});
					return jsonResponse(saved);
				}

				const adoptMatch = path.match(/^\/api\/editor\/articles\/([^/]+)\/adopt-version$/);
				if (adoptMatch && method === "POST") {
					const body = await parseJsonBody<{ version?: number; base_version?: number }>(request);
					if (typeof body?.version !== "number") {
						return errorResponse(400, "INVALID_PAYLOAD", "version is required");
					}
					if (body.base_version !== undefined && (!Number.isSafeInteger(body.base_version) || body.base_version < 1)) {
						return errorResponse(400, "INVALID_PAYLOAD", "base_version must be a positive integer");
					}
					return jsonResponse(await adoptCandidateVersion(env.DB, decodeURIComponent(adoptMatch[1]), body.version, body.base_version));
				}

				const rewriteMatch = path.match(/^\/api\/editor\/articles\/([^/]+)\/rewrite-block$/);
				if (rewriteMatch && method === "POST") {
					const articleId = decodeURIComponent(rewriteMatch[1]);
					const body = await parseJsonBody<{
						base_version?: number;
						block_id?: string;
						instruction?: string;
					}>(request);
					if (!body?.block_id || typeof body.base_version !== "number") {
						return errorResponse(400, "INVALID_PAYLOAD", "base_version and block_id are required");
					}
					const jobId = makeId("gjob");
					const now = nowUtcIso();
					await env.DB.prepare(
						`INSERT INTO generation_jobs (id, article_id, base_version, job_type, status, current_step, created_at, updated_at)
						 VALUES (?, ?, ?, 'rewrite_block', 'queued', 'queued', ?, ?)`,
					)
						.bind(jobId, articleId, body.base_version, now, now)
						.run();
					const inst = await env.ARTICLE_WORKFLOW.create({
						id: jobId,
						params: {
							job_id: jobId,
							job_type: "rewrite_block",
							article_id: articleId,
							base_version: body.base_version,
							target_block_id: body.block_id,
							instruction: body.instruction ?? "精简并增强可读性",
						},
					});
					await env.DB.prepare(`UPDATE generation_jobs SET workflow_instance_id = ? WHERE id = ?`)
						.bind(inst.id, jobId)
						.run();
					return jsonResponse({ job_id: jobId, workflow_instance_id: inst.id, status: "queued" }, 202);
				}

				const regenImgMatch = path.match(/^\/api\/editor\/articles\/([^/]+)\/regenerate-image$/);
				if (regenImgMatch && method === "POST") {
					const articleId = decodeURIComponent(regenImgMatch[1]);
					const body = await parseJsonBody<{
						base_version?: number;
						purpose?: "cover" | "body";
						block_id?: string;
						image_prompt?: string;
					}>(request);
					if (typeof body?.base_version !== "number") {
						return errorResponse(400, "INVALID_PAYLOAD", "base_version is required");
					}
					const purpose = body.purpose === "cover" ? "cover" : "body";
					if (purpose === "body" && !body.block_id) {
						return errorResponse(400, "INVALID_PAYLOAD", "block_id is required when purpose='body'");
					}
					const jobId = makeId("gjob");
					const now = nowUtcIso();
					await env.DB.prepare(
						`INSERT INTO generation_jobs (id, article_id, base_version, job_type, status, current_step, created_at, updated_at)
						 VALUES (?, ?, ?, 'generate_image', 'queued', 'queued', ?, ?)`,
					)
						.bind(jobId, articleId, body.base_version, now, now)
						.run();
					const inst = await env.ARTICLE_WORKFLOW.create({
						id: jobId,
						params: {
							job_id: jobId,
							job_type: "generate_image",
							article_id: articleId,
							base_version: body.base_version,
							target_purpose: purpose,
							target_block_id: body.block_id,
							image_prompt: body.image_prompt,
						},
					});
					await env.DB.prepare(`UPDATE generation_jobs SET workflow_instance_id = ? WHERE id = ?`)
						.bind(inst.id, jobId)
						.run();
					return jsonResponse({ job_id: jobId, workflow_instance_id: inst.id, status: "queued" }, 202);
				}

				const uploadAssetMatch = path.match(/^\/api\/editor\/articles\/([^/]+)\/assets$/);
				if (uploadAssetMatch && method === "POST") {
					const articleId = decodeURIComponent(uploadAssetMatch[1]);
					const body = await parseJsonBody<{
						purpose?: "cover" | "body";
						mime_type?: string;
						content_base64?: string;
						prompt?: string;
					}>(request);
					if (!body?.content_base64 || !body?.mime_type) {
						return errorResponse(400, "INVALID_PAYLOAD", "mime_type and content_base64 are required");
					}
					const stored = await storeAssetInR2(env, {
						articleId,
						purpose: body.purpose === "cover" ? "cover" : "body",
						bytes: decodeBase64ToBytes(body.content_base64),
						mimeType: body.mime_type,
						prompt: body.prompt ?? "editor-upload",
					});
					return jsonResponse(stored, 201);
				}

				const readAssetMatch = path.match(/^\/api\/editor\/assets\/([^/]+)$/);
				if (readAssetMatch && method === "GET") {
					const resp = await readAssetResponse(env, decodeURIComponent(readAssetMatch[1]));
					if (!resp) return errorResponse(404, "NOT_FOUND", "Asset not found");
					return resp;
				}

				const genJobMatch = path.match(/^\/api\/editor\/jobs\/generation\/([^/]+)$/);
				if (genJobMatch && method === "GET") {
					const job = await env.DB.prepare(`SELECT * FROM generation_jobs WHERE id = ?`)
						.bind(decodeURIComponent(genJobMatch[1]))
						.first<Record<string, unknown>>();
					if (!job) return errorResponse(404, "NOT_FOUND", "Generation job not found");
					return jsonResponse({
						...job,
						result: typeof job.result_json === "string" ? JSON.parse(job.result_json) : null,
					});
				}

				// -- 阶段 4：编辑提交微信草稿箱同步/更新操作 --
				const handoffMatch = path.match(/^\/api\/editor\/articles\/([^/]+)\/draft-handoff$/);
				if (handoffMatch && method === "GET") {
					const version = Number(url.searchParams.get("version"));
					if (!Number.isSafeInteger(version) || version < 1) return errorResponse(400, "INVALID_VERSION", "需要指定已保存版本。");
					const secret = env.PUBLISHER_API_TOKEN?.trim();
					if (!secret) return errorResponse(503, "PUBLISHER_NOT_CONFIGURED", "尚未配置微信发布身份。");
					const handoff = await issueDraftHandoff(env.DB, secret, url.origin, env.DEFAULT_WECHAT_ACCOUNT?.trim() || "default", decodeURIComponent(handoffMatch[1]), version);
					return handoff ? jsonResponse(handoff) : errorResponse(409, "DRAFT_VERSION_CHANGED", "无法交接：请刷新并确认当前已保存的稿件和标题。");
				}

				const pubSubmitMatch = path.match(/^\/api\/editor\/articles\/([^/]+)\/publish$/);
				if (pubSubmitMatch && method === "POST") {
					const articleId = decodeURIComponent(pubSubmitMatch[1]);
					const body = (await parseJsonBody<{
						account_key?: string;
						article_version?: number;
						action?: "draft_add" | "draft_update" | "free_publish";
						conflict_resolution?: "abort" | "overwrite_remote";
					}>(request)) ?? {};
					const op = await createPublishOperation(env.DB, {
						account_key: body.account_key,
						default_account_key: env.DEFAULT_WECHAT_ACCOUNT,
						article_id: articleId,
						article_version: body.article_version,
						action: body.action ?? "draft_add",
						conflict_resolution: body.conflict_resolution,
					});
					return jsonResponse(op, 202);
				}

				const pubListMatch = path.match(/^\/api\/editor\/articles\/([^/]+)\/publish-operations$/);
				if (pubListMatch && method === "GET") {
					const ops = await listArticlePublishOperations(env.DB, decodeURIComponent(pubListMatch[1]));
					return jsonResponse({ operations: ops });
				}

				return errorResponse(404, "NOT_FOUND", `Unknown editor endpoint: ${method} ${path}`);
			}

			// ---- 独立微信发布服务接口（严格 publisher 最小权限身份） ----
			if (path.startsWith("/api/publisher/")) {
				const auth = await authenticateRole(request, env, "publisher", ctx);
				if (!auth.ok) {
					return errorResponse(auth.status ?? 401, "UNAUTHORIZED", auth.error ?? "Unauthorized");
				}

				if (path === "/api/publisher/draft-handoffs/claim" && method === "POST") {
					const body = await parseJsonBody<{ ticket?: unknown }>(request);
					const ticket = await verifyDraftHandoff(env.PUBLISHER_API_TOKEN!.trim(), url.origin, body?.ticket);
					if (!ticket) return errorResponse(400, "INVALID_HANDOFF", "交接指令无效或过期，请从原站点重新生成。");
					const claimed = await claimDraftHandoff(env.DB, ticket, auth.identity ?? "publisher-token");
					if (!claimed.task && !claimed.operation) return errorResponse(409, "HANDOFF_NOT_CURRENT_OR_BUSY", "版本或草稿关联已变化，或本稿已有任务在执行/待核对。");
					return jsonResponse(claimed);
				}
				const handoffCheck = path.match(/^\/api\/publisher\/draft-handoffs\/(wxop_[a-zA-Z0-9]+)\/current$/);
				if (handoffCheck && method === "GET") {
					if (!await checkDraftHandoff(env.DB, handoffCheck[1])) return errorResponse(409, "HANDOFF_NOT_CURRENT", "交接已过期或当前稿件版本已变化。");
					return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
				}

				if (path === "/api/publisher/operations/claim" && method === "POST") {
					const body = (await parseJsonBody<{ publisher_id?: string }>(request)) ?? {};
					const claimed = await claimNextPublishOperation(
						env.DB,
						body.publisher_id?.trim() || auth.identity || "wechat-publisher",
					);
					if (!claimed) return new Response(null, { status: 204 });
					return jsonResponse(claimed);
				}

				const pubReportMatch = path.match(/^\/api\/publisher\/operations\/([^/]+)\/report$/);
				if (pubReportMatch && method === "POST") {
					const opId = decodeURIComponent(pubReportMatch[1]);
					const body = await parseJsonBody<{
						status?: "succeeded" | "failed" | "conflict" | "needs_reconciliation" | "processing";
						draft_media_id?: string | null;
						publish_id?: string | null;
						article_url?: string | null;
						error_code?: string | null;
						error_message?: string | null;
						result?: Record<string, unknown> | null;
					}>(request);
					if (!body?.status) {
						return errorResponse(400, "INVALID_PAYLOAD", "status is required");
					}
					const updated = await reportPublishOperationResult(env.DB, opId, {
						status: body.status,
						draft_media_id: body.draft_media_id,
						publish_id: body.publish_id,
						article_url: body.article_url,
						error_code: body.error_code,
						error_message: body.error_message,
						result: body.result,
					});
					if (!updated) return errorResponse(404, "NOT_FOUND", "Operation not found");
					return jsonResponse(updated);
				}

				const pubAssetMatch = path.match(/^\/api\/publisher\/assets\/([^/]+)$/);
				if (pubAssetMatch && method === "GET") {
					const assetId = decodeURIComponent(pubAssetMatch[1]);
					const allowed = await isAssetAuthorizedForPublisher(env.DB, assetId);
					if (!allowed) {
						return errorResponse(
							403,
							"ASSET_NOT_AUTHORIZED",
							"Publisher identity may only read assets referenced by an explicitly submitted publish operation",
						);
					}
					const resp = await readAssetResponse(env, assetId);
					if (!resp) return errorResponse(404, "NOT_FOUND", "Asset not found");
					return resp;
				}

				return errorResponse(404, "NOT_FOUND", `Unknown publisher endpoint: ${method} ${path}`);
			}

			return errorResponse(404, "NOT_FOUND", `Route not found: ${method} ${path}`);
		} catch (err) {
			if (err instanceof ArticleVersionNotFoundError) {
				return errorResponse(404, "VERSION_NOT_FOUND", err.message);
			}
			if (err instanceof VersionConflictError) {
				return errorResponse(409, "VERSION_CONFLICT", err.message, {
					current_version: err.currentVersion,
				});
			}
			if (err instanceof LeaseConflictError) {
				return errorResponse(409, "LEASE_CONFLICT", err.message);
			}
			if (err instanceof JobNotFoundError) {
				return errorResponse(404, "JOB_NOT_FOUND", err.message);
			}
			if (err instanceof NewsSubmissionError || err instanceof CollectionGuideError) {
				return errorResponse(err.status, err.status === 404 ? "CIRCLE_NOT_FOUND" : "INVALID_PAYLOAD", err.message);
			}
			const message = err instanceof Error ? err.message : String(err);
			console.error(JSON.stringify({ event: "http_error", method, path, error: message }));
			return errorResponse(500, "INTERNAL_ERROR", message);
		}
	},
} satisfies ExportedHandler<Env>;
