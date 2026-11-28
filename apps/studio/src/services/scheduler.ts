/**
 * 采集任务调度器（供 Cloudflare Cron Triggers 与编辑手动触发调用）。
 *
 * 规则：
 * - 为每个已启用且到期的订阅生成带时间窗口 [window_start, window_end] 的采集任务。
 * - window_start 取上次已完成窗口 cursor_window_end；首次运行默认回看 72 小时。
 * - 若该订阅已有未完成的 pending/claimed 任务，则不重复排队。
 * - collection_jobs 上有 UNIQUE(subscription_id, window_start, window_end) 约束兜底。
 */

import { addMinutesUtcIso, makeId, nowUtcIso } from "../lib/time.ts";

interface DueSubscriptionRow {
	id: string;
	circle_id: string;
	source_id: string;
	interval_minutes: number;
	cursor_window_end: string | null;
	next_run_at: string | null;
}

export interface ScheduleRunSummary {
	ran_at: string;
	checked_subscriptions: number;
	jobs_created: number;
	skipped_active: number;
	created_job_ids: string[];
}

const DEFAULT_INITIAL_LOOKBACK_MINUTES = 72 * 60;

export async function enqueueDueJobs(
	db: D1Database,
	options: { subscriptionId?: string; force?: boolean; now?: Date } = {},
): Promise<ScheduleRunSummary> {
	const nowIso = nowUtcIso(options.now ?? new Date());
	let rows: DueSubscriptionRow[];

	if (options.subscriptionId) {
		const res = await db
			.prepare(
				`SELECT s.id, s.circle_id, s.source_id, s.interval_minutes, s.cursor_window_end, s.next_run_at
				 FROM subscriptions s
				 JOIN circles c ON c.id = s.circle_id
				 WHERE s.id = ? AND (? = 1 OR (s.enabled = 1 AND c.enabled = 1))`,
			)
			.bind(options.subscriptionId, options.force ? 1 : 0)
			.all<DueSubscriptionRow>();
		rows = res.results ?? [];
	} else {
		const res = await db
			.prepare(
				`SELECT s.id, s.circle_id, s.source_id, s.interval_minutes, s.cursor_window_end, s.next_run_at
				 FROM subscriptions s
				 JOIN circles c ON c.id = s.circle_id
				 WHERE s.enabled = 1 AND c.enabled = 1
				   AND (? = 1 OR s.next_run_at IS NULL OR s.next_run_at <= ?)`,
			)
			.bind(options.force ? 1 : 0, nowIso)
			.all<DueSubscriptionRow>();
		rows = res.results ?? [];
	}

	let jobsCreated = 0;
	let skippedActive = 0;
	const createdJobIds: string[] = [];

	for (const sub of rows) {
		// 检查是否已有进行中或待领取任务
		const active = await db
			.prepare(
				`SELECT id FROM collection_jobs
				 WHERE subscription_id = ? AND status IN ('pending', 'claimed')
				 LIMIT 1`,
			)
			.bind(sub.id)
			.first<{ id: string }>();

		if (active) {
			skippedActive++;
			continue;
		}

		const windowStart =
			sub.cursor_window_end ?? addMinutesUtcIso(nowIso, -DEFAULT_INITIAL_LOOKBACK_MINUTES);
		const windowEnd = nowIso;
		const jobId = makeId("job");

		const inserted = await db
			.prepare(
				`INSERT OR IGNORE INTO collection_jobs (
					id, subscription_id, window_start, window_end, status,
					attempt_count, items_ingested, created_at, updated_at
				) VALUES (?, ?, ?, ?, 'pending', 0, 0, ?, ?)`,
			)
			.bind(jobId, sub.id, windowStart, windowEnd, nowIso, nowIso)
			.run();

		if ((inserted.meta?.changes ?? 0) > 0) {
			jobsCreated++;
			createdJobIds.push(jobId);
			const nextRun = addMinutesUtcIso(nowIso, Math.max(5, sub.interval_minutes || 60));
			await db
				.prepare(`UPDATE subscriptions SET next_run_at = ?, updated_at = ? WHERE id = ?`)
				.bind(nextRun, nowIso, sub.id)
				.run();
		}
	}

	return {
		ran_at: nowIso,
		checked_subscriptions: rows.length,
		jobs_created: jobsCreated,
		skipped_active: skippedActive,
		created_job_ids: createdJobIds,
	};
}
