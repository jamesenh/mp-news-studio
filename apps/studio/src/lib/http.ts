export function jsonResponse(
	data: unknown,
	status: number = 200,
	extraHeaders: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
			...extraHeaders,
		},
	});
}

export function errorResponse(status: number, code: string, message: string, details?: unknown): Response {
	return jsonResponse(
		{
			error: {
				code,
				message,
				...(details !== undefined ? { details } : {}),
			},
		},
		status,
	);
}

export async function parseJsonBody<T>(request: Request): Promise<T | null> {
	try {
		return (await request.json()) as T;
	} catch {
		return null;
	}
}
