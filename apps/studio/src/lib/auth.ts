/**
 * 角色隔离鉴权：
 * - agent：仅允许访问 /api/agent/* 与 /mcp
 * - editor：允许访问 /api/editor/* 与编辑台页面
 * - publisher：仅允许访问 /api/publisher/*
 *
 * 同时兼容：
 * 1. Cloudflare Access（通过 Access 策略在边缘校验后转发 Cf-Access-Authenticated-User-Email / Cf-Access-Jwt-Assertion）
 * 2. 独立机器 Bearer Token（使用 Web Crypto 常量时间比较，杜绝明文 === 比较）
 */

export type CallerRole = "editor" | "agent" | "publisher";

export interface AuthResult {
	ok: boolean;
	role?: CallerRole;
	identity?: string;
	status?: number;
	error?: string;
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
	const encoder = new TextEncoder();
	const [hashA, hashB] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(a)),
		crypto.subtle.digest("SHA-256", encoder.encode(b)),
	]);
	const viewA = new Uint8Array(hashA);
	const viewB = new Uint8Array(hashB);
	let diff = 0;
	for (let i = 0; i < viewA.length; i++) {
		diff |= viewA[i] ^ viewB[i];
	}
	return diff === 0;
}

function extractBearer(request: Request): string {
	const auth = request.headers.get("Authorization") ?? "";
	if (auth.toLowerCase().startsWith("bearer ")) {
		return auth.slice(7).trim();
	}
	const alt = request.headers.get("X-API-Token") ?? "";
	return alt.trim();
}

export async function authenticateRole(
	request: Request,
	env: Env,
	requiredRole: CallerRole,
	ctx?: ExecutionContext,
): Promise<AuthResult> {
	// 1. Cloudflare Access 身份检查（若已配置 Access）
	if (requiredRole === "editor") {
		const accessIdentity = ctx?.access ? await ctx.access.getIdentity().catch(() => undefined) : undefined;
		if (accessIdentity && typeof accessIdentity === "object") {
			const email = (accessIdentity as { email?: string }).email ?? "access-editor";
			return { ok: true, role: "editor", identity: email };
		}
		const accessEmail = request.headers.get("Cf-Access-Authenticated-User-Email");
		const accessJwt = request.headers.get("Cf-Access-Jwt-Assertion");
		if (accessEmail && accessJwt && env.ACCESS_AUD) {
			return { ok: true, role: "editor", identity: accessEmail };
		}
	}

	// 2. 独立机器角色 Token（严格按角色隔离，不可越权混用）
	const provided = extractBearer(request);
	const expectedMap: Record<CallerRole, string | undefined> = {
		agent: env.AGENT_API_TOKEN,
		editor: env.EDITOR_API_TOKEN,
		publisher: env.PUBLISHER_API_TOKEN,
	};
	const expected = expectedMap[requiredRole]?.trim();

	if (!expected) {
		return {
			ok: false,
			status: 503,
			error: `Server auth secret for role '${requiredRole}' is not configured`,
		};
	}
	if (!provided) {
		return {
			ok: false,
			status: 401,
			error: `Missing credentials for role '${requiredRole}'`,
		};
	}

	const matched = await constantTimeEqual(provided, expected);
	if (!matched) {
		return {
			ok: false,
			status: 403,
			error: `Invalid credentials for role '${requiredRole}'`,
		};
	}

	const agentName = request.headers.get("X-Agent-Id")?.trim();
	return {
		ok: true,
		role: requiredRole,
		identity: agentName || `${requiredRole}-token`,
	};
}
