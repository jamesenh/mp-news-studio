/**
 * Cloudflare Workflows 后台图文编排：
 * - full_draft：冻结快照 -> 写稿（保留证据引用）-> 独立步骤生成封面与每张正文图 -> 保存版本（冲突自动成候选版本）
 * - rewrite_block：单独重写指定段落
 * - generate_image：单张图片独立重做（封面或正文块），失败不影响正文和其他配图
 */

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
	generateImageBytes,
	generateStructuredDraft,
	rewriteSingleBlock,
	type ArticleBlock,
} from "../lib/ai_provider.ts";
import { nowUtcIso } from "../lib/time.ts";
import {
	getArticleDetail,
	getTopicWithSnapshot,
	saveArticleVersion,
} from "../services/articles.ts";
import { storeAssetInR2 } from "../services/assets.ts";

export interface GenerationWorkflowParams {
	job_id: string;
	job_type: "full_draft" | "rewrite_block" | "generate_image";
	topic_id?: string;
	article_id: string;
	base_version: number;
	// rewrite_block / generate_image 专用参数
	target_block_id?: string;
	target_purpose?: "cover" | "body";
	instruction?: string;
	image_prompt?: string;
}

export class ArticleGenerationWorkflow extends WorkflowEntrypoint<Env, GenerationWorkflowParams> {
	async run(event: WorkflowEvent<GenerationWorkflowParams>, step: WorkflowStep) {
		const params = event.payload;
		const db = this.env.DB;

		const markJob = async (
			status: string,
			currentStep: string,
			result?: Record<string, unknown>,
			errorMessage?: string | null,
		) => {
			await db
				.prepare(
					`UPDATE generation_jobs
					 SET status = ?, current_step = ?, result_json = COALESCE(?, result_json),
					     error_message = ?, updated_at = ?
					 WHERE id = ?`,
				)
				.bind(
					status,
					currentStep,
					result ? JSON.stringify(result) : null,
					errorMessage ?? null,
					nowUtcIso(),
					params.job_id,
				)
				.run();
		};

		try {
			if (params.job_type === "full_draft") {
				await step.do("mark-writing", async () => {
					await markJob("running", "writing");
					return { ok: true };
				});

				// 1. 撰写结构化稿件（保留证据引用 ID）
				const draft = await step.do("generate-structured-draft", async () => {
					if (!params.topic_id) throw new Error("topic_id is required for full_draft");
					const snap = await getTopicWithSnapshot(this.env.DB, params.topic_id);
					if (!snap) throw new Error(`Topic '${params.topic_id}' not found`);
					return generateStructuredDraft(this.env, snap.topic, snap.inputs);
				});

				// 2. 独立生成封面图（失败不阻断正文落库）
				await step.do("mark-generating-images", async () => {
					await markJob("running", "generating_images");
					return { ok: true };
				});

				let coverAssetId: string | null = null;
				let coverError: string | null = null;
				const imageStepConfig = {
					retries: { limit: 1, delay: "2 seconds" as const, backoff: "linear" as const },
					timeout: "60 seconds" as const,
				};
				try {
					const coverRes = await step.do("generate-cover-image", imageStepConfig, async () => {
						const img = await generateImageBytes(this.env, {
							prompt: draft.cover_prompt,
							purpose: "cover",
							titleHint: draft.title,
						});
						const stored = await storeAssetInR2(this.env, {
							articleId: params.article_id,
							purpose: "cover",
							bytes: img.bytes,
							mimeType: img.mimeType,
							width: img.width,
							height: img.height,
							prompt: draft.cover_prompt,
						});
						return { asset_id: stored.id };
					});
					coverAssetId = coverRes.asset_id;
				} catch (err) {
					coverError = err instanceof Error ? err.message : String(err);
				}

				// 3. 为每张正文图分配独立步骤，单图失败只标记该图，不影响其余配图与正文
				const finalBlocks: ArticleBlock[] = [];
				let failedImages = coverError ? 1 : 0;

				for (let idx = 0; idx < draft.blocks.length; idx++) {
					const blk = draft.blocks[idx];
					if (blk.type !== "image") {
						finalBlocks.push(blk);
						continue;
					}
					const prompt = blk.image_prompt || `${draft.title} 插图 ${idx + 1}`;
					try {
						const imgRes = await step.do(`generate-body-image-${blk.id}`, imageStepConfig, async () => {
							const img = await generateImageBytes(this.env, {
								prompt,
								purpose: "body",
								titleHint: blk.caption || draft.title,
							});
							const stored = await storeAssetInR2(this.env, {
								articleId: params.article_id,
								purpose: "body",
								bytes: img.bytes,
								mimeType: img.mimeType,
								width: img.width,
								height: img.height,
								prompt,
							});
							return { asset_id: stored.id };
						});
						finalBlocks.push({
							...blk,
							asset_id: imgRes.asset_id,
							image_status: "ready",
							image_error: null,
						});
					} catch (err) {
						failedImages++;
						finalBlocks.push({
							...blk,
							asset_id: null,
							image_status: "failed",
							image_error: err instanceof Error ? err.message : String(err),
						});
					}
				}

				// 4. 保存稿件版本（若期间被编辑手动改动，则自动存为候选版本）
				const saved = await step.do("save-generated-version", async () => {
					return saveArticleVersion(this.env.DB, params.article_id, {
						base_version: params.base_version,
						title: draft.title,
						digest: draft.digest,
						cover_asset_id: coverAssetId,
						blocks: finalBlocks,
						created_by: `workflow:${draft.provider}`,
						mode: "background",
					});
				});

				await step.do("finalize-full-draft", async () => {
					await markJob(
						failedImages > 0 ? "partial_failed" : "succeeded",
						"completed",
						{
							...saved,
							provider: draft.provider,
							cover_asset_id: coverAssetId,
							cover_error: coverError,
							failed_images: failedImages,
						},
						coverError,
					);
					return { ok: true };
				});
				return saved;
			}

			if (params.job_type === "rewrite_block") {
				await step.do("mark-rewriting", async () => {
					await markJob("running", "rewriting_block");
					return { ok: true };
				});

				const saved = await step.do("execute-rewrite-block", async () => {
					const detail = await getArticleDetail(this.env.DB, params.article_id);
					if (!detail?.current) throw new Error("Article not found");
					const blocks = [...detail.current.blocks];
					const idx = blocks.findIndex((b) => b.id === params.target_block_id);
					if (idx === -1) throw new Error(`Block '${params.target_block_id}' not found`);

					const rewritten = await rewriteSingleBlock(
						this.env,
						blocks[idx],
						params.instruction || "精简表达并增强可读性",
						detail.snapshot_inputs,
					);
					blocks[idx] = {
						...blocks[idx],
						text: rewritten.text,
						needs_verification: rewritten.needs_verification,
					};

					return saveArticleVersion(this.env.DB, params.article_id, {
						base_version: params.base_version,
						title: detail.current.title,
						digest: detail.current.digest,
						cover_asset_id: detail.current.cover_asset_id,
						blocks,
						public_sources: detail.current.public_sources,
						created_by: "workflow:rewrite_block",
						mode: "background",
					});
				});

				await step.do("finalize-rewrite", async () => {
					await markJob("succeeded", "completed", saved);
					return { ok: true };
				});
				return saved;
			}

			if (params.job_type === "generate_image") {
				await step.do("mark-regenerating-image", async () => {
					await markJob("running", "generating_single_image");
					return { ok: true };
				});

				const detail = await step.do("load-article-for-image", async () => {
					const d = await getArticleDetail(this.env.DB, params.article_id);
					if (!d?.current) throw new Error("Article not found");
					return {
						title: d.current.title,
						digest: d.current.digest,
						cover_asset_id: d.current.cover_asset_id,
						blocks: d.current.blocks,
						public_sources: d.current.public_sources,
					};
				});

				const purpose = params.target_purpose === "cover" ? "cover" : "body";
				const targetBlock =
					purpose === "body"
						? detail.blocks.find((b) => b.id === params.target_block_id)
						: undefined;
				const prompt =
					params.image_prompt?.trim() ||
					targetBlock?.image_prompt ||
					`${detail.title} ${purpose === "cover" ? "封面图" : "正文配图"}`;

				const singleImageConfig = {
					retries: { limit: 1, delay: "2 seconds" as const, backoff: "linear" as const },
					timeout: "60 seconds" as const,
				};
				const assetRes = await step.do("generate-and-store-single-image", singleImageConfig, async () => {
					const img = await generateImageBytes(this.env, {
						prompt,
						purpose,
						titleHint: targetBlock?.caption || detail.title,
					});
					const stored = await storeAssetInR2(this.env, {
						articleId: params.article_id,
						purpose,
						bytes: img.bytes,
						mimeType: img.mimeType,
						width: img.width,
						height: img.height,
						prompt,
					});
					return { asset_id: stored.id };
				});

				const saved = await step.do("attach-regenerated-image", async () => {
					const nextBlocks = detail.blocks.map((b) =>
						purpose === "body" && b.id === params.target_block_id
							? {
									...b,
									asset_id: assetRes.asset_id,
									image_prompt: prompt,
									image_status: "ready" as const,
									image_error: null,
								}
							: b,
					);
					return saveArticleVersion(this.env.DB, params.article_id, {
						base_version: params.base_version,
						title: detail.title,
						digest: detail.digest,
						cover_asset_id: purpose === "cover" ? assetRes.asset_id : detail.cover_asset_id,
						blocks: nextBlocks,
						public_sources: detail.public_sources,
						created_by: "workflow:generate_image",
						mode: "background",
					});
				});

				await step.do("finalize-single-image", async () => {
					await markJob("succeeded", "completed", { ...saved, asset_id: assetRes.asset_id });
					return { ok: true };
				});
				return saved;
			}

			throw new Error(`Unsupported job_type: ${params.job_type}`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			await markJob("failed", "failed", { error: msg }, msg);
			throw err;
		}
	}
}
