import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

function loadLocalEnv(): Record<string, string> {
	const result: Record<string, string> = {};
	const dir = path.dirname(fileURLToPath(import.meta.url));
	const envPath = path.resolve(dir, ".env.local");
	if (!fs.existsSync(envPath)) return result;
	for (const raw of fs.readFileSync(envPath, "utf-8").split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#") || !line.includes("=")) continue;
		const idx = line.indexOf("=");
		const k = line.slice(0, idx).trim();
		const v = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, "");
		if (k) result[k] = v;
	}
	return result;
}

const localEnv = loadLocalEnv();
const envOf = (key: string, fallback: string = ""): string =>
	process.env[key]?.trim() || localEnv[key]?.trim() || fallback;

const customDomain = envOf("MP_STUDIO_DOMAIN");
const d1Id = envOf("MP_STUDIO_D1_ID");
const d1Name = envOf("MP_STUDIO_D1_NAME", "mp-studio-db");
const r2Bucket = envOf("MP_STUDIO_R2_BUCKET", "mp-studio-assets");
const workerName = envOf("MP_STUDIO_WORKER_NAME", "mp-studio");

export default defineConfig({
	worker: {
		name: workerName,
		compatibilityDate: "2026-11-23",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint,
		...(customDomain ? { domains: [customDomain] } : {}),
		triggers: [
			triggers.scheduled({ schedule: "*/15 * * * *" }),
		],
		exports: {
			ArticleGenerationWorkflow: exports.workflow({
				name: `${workerName}-article-generation`,
			}),
		},
		observability: {
			enabled: true,
			logs: {
				enabled: true,
				headSamplingRate: 1,
			},
			traces: {
				enabled: true,
				headSamplingRate: 0.1,
			},
		},
		env: {
			DB: bindings.d1({
				...(d1Id ? { id: d1Id } : {}),
				name: d1Name,
			}),
			ASSETS_BUCKET: bindings.r2({
				name: r2Bucket,
			}),
			ARTICLE_WORKFLOW: bindings.workflow({
				name: `${workerName}-article-generation`,
				worker: workerName,
				exportName: "ArticleGenerationWorkflow",
			}),
			APP_TIMEZONE: bindings.text(envOf("APP_TIMEZONE", "Asia/Shanghai")),
			SITE_DOMAIN: bindings.text(customDomain || `${workerName}.workers.dev`),
			DEFAULT_WECHAT_ACCOUNT: bindings.text(envOf("MP_DEFAULT_WECHAT_ACCOUNT", "default")),
			ACCESS_TEAM_DOMAIN: bindings.text(envOf("ACCESS_TEAM_DOMAIN")),
			ACCESS_AUD: bindings.text(envOf("ACCESS_AUD")),
			// OpenAI 兼容接口配置（留空时走内置结构化兜底，配好供应商即刻生效）
			LLM_API_BASE_URL: bindings.text(envOf("LLM_API_BASE_URL")),
			LLM_MODEL: bindings.text(envOf("LLM_MODEL", "gpt-4.1-mini")),
			IMAGE_API_BASE_URL: bindings.text(envOf("IMAGE_API_BASE_URL")),
			IMAGE_MODEL: bindings.text(envOf("IMAGE_MODEL", "gpt-image-1")),
			LLM_API_KEY: bindings.secret(),
			IMAGE_API_KEY: bindings.secret(),
			AGENT_API_TOKEN: bindings.secret(),
			EDITOR_API_TOKEN: bindings.secret(),
			PUBLISHER_API_TOKEN: bindings.secret(),
		},
	},
});
