/**
 * 链接规范化：
 * - 仅清理明确的跟踪参数（utm_*, fbclid, gclid, spm, mc_cid, mc_eid, ref_src 等）
 * - 保留决定文章身份的路径与查询项（如 id, v, p, article, page）
 * - 统一 twitter.com -> x.com 并清理推文链接中的跟踪参数 s / t
 */

const EXACT_TRACKING_PARAMS = new Set([
	"fbclid",
	"gclid",
	"dclid",
	"msclkid",
	"igshid",
	"mc_cid",
	"mc_eid",
	"spm",
	"from",
	"isappinstalled",
	"nsukey",
	"ref",
	"ref_src",
	"ref_url",
	"source",
	"feature",
	"si",
	"share_id",
]);

export function canonicalizeUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return trimmed;
	}

	parsed.protocol = parsed.protocol.toLowerCase();
	parsed.hostname = parsed.hostname.toLowerCase();

	// 统一 twitter.com / mobile.twitter.com / mobile.x.com -> x.com
	if (
		parsed.hostname === "twitter.com" ||
		parsed.hostname === "www.twitter.com" ||
		parsed.hostname === "mobile.twitter.com" ||
		parsed.hostname === "mobile.x.com" ||
		parsed.hostname === "www.x.com"
	) {
		parsed.hostname = "x.com";
	}

	// 默认端口清理
	if (
		(parsed.protocol === "https:" && parsed.port === "443") ||
		(parsed.protocol === "http:" && parsed.port === "80")
	) {
		parsed.port = "";
	}

	const isXStatus = parsed.hostname === "x.com" && /\/status\/\d+/.test(parsed.pathname);

	// 清理跟踪参数并按字母序重排保留参数
	const kept: Array<[string, string]> = [];
	for (const [key, value] of parsed.searchParams.entries()) {
		const lower = key.toLowerCase();
		if (lower.startsWith("utm_") || EXACT_TRACKING_PARAMS.has(lower)) {
			continue;
		}
		if (isXStatus && (lower === "s" || lower === "t")) {
			continue;
		}
		kept.push([key, value]);
	}
	kept.sort(([a], [b]) => a.localeCompare(b));
	parsed.search = "";
	for (const [k, v] of kept) {
		parsed.searchParams.append(k, v);
	}

	// 移除仅作页面锚点的 hash
	parsed.hash = "";

	// 规范化尾斜杠（根路径除外）
	if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
		parsed.pathname = parsed.pathname.replace(/\/+$/, "");
	}

	return parsed.toString();
}
