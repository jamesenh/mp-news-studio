export function nowUtcIso(date: Date = new Date()): string {
	return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function addMinutesUtcIso(baseIso: string, minutes: number): string {
	const ms = Date.parse(baseIso);
	const base = Number.isNaN(ms) ? Date.now() : ms;
	return nowUtcIso(new Date(base + minutes * 60_000));
}

export function addSecondsUtcIso(baseIso: string, seconds: number): string {
	const ms = Date.parse(baseIso);
	const base = Number.isNaN(ms) ? Date.now() : ms;
	return nowUtcIso(new Date(base + seconds * 1_000));
}

export function normalizeUtcTimestamp(input: unknown): { iso: string | null; unknown: boolean } {
	if (typeof input !== "string" || !input.trim()) {
		return { iso: null, unknown: true };
	}
	const parsed = Date.parse(input.trim());
	if (Number.isNaN(parsed)) {
		return { iso: null, unknown: true };
	}
	return { iso: nowUtcIso(new Date(parsed)), unknown: false };
}

export function makeId(prefix: string): string {
	return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}
