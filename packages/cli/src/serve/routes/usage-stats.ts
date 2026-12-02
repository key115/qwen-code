/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Read-only usage-dashboard surface behind the Web Shell Daemon Status
 * "统计 / Usage" tab. Serves the selected range's (`today`/`week`/`month`)
 * flattened token totals plus a trailing per-day heatmap, computed by core's
 * `buildUsageDashboard` from token ledgers in the registered workspaces' own
 * runtime roots and the global session history (`usage_record.jsonl` unioned with
 * a replay of recent transcripts) for sessions, tool calls, changed lines and
 * skills. A
 * day the ledger covers replaces that day's session-record tokens rather than
 * adding to them. The load is read-only (never writes `~/.qwen`).
 *
 * Open GET (no `mutate` gate), consistent with `GET /daemon/status` and
 * `GET /scheduled-tasks`: it exposes only aggregate local usage counts.
 *
 * The heavy step — the session history can replay recent transcripts — is
 * cached once (range-independent, and covering the widest heatmap window), so
 * toggling Today/7D/30D re-aggregates cheaply from a single disk read instead of
 * re-loading per range, and concurrent requests coalesce onto the in-flight load.
 *
 * 日本語
 * Web Shell の「デーモン状態」画面にある「统计 / Usage」タブの裏側にある、読み取り専用の利用状況ダッシュボード API。
 * 選択された期間（`today`/`week`/`month`）のトークン合計（フラット化したもの）と、直近の日別ヒートマップを返す。
 * これらは core の `buildUsageDashboard` が、登録済みワークスペースの各ランタイムルートにあるトークン台帳（ledger）と、
 * グローバルなセッション履歴（`usage_record.jsonl` に直近のトランスクリプトの再生結果を合わせたもの）から、
 * セッション数・ツール呼び出し数・変更行数・スキルについて計算する。
 * 台帳がカバーしている日は、その日のセッション記録のトークン数に「加算」するのではなく「置き換え」る。
 * 読み込みは読み取り専用（`~/.qwen` には決して書き込まない）。
 *
 * `GET /daemon/status` や `GET /scheduled-tasks` と同様に、変更系ゲート（`mutate`）の無い公開 GET である。
 * 公開するのはローカルの利用状況の集計値のみだからである。
 *
 * 重い処理（セッション履歴は直近のトランスクリプトを再生しうる）は 1 回だけキャッシュする（期間に依存せず、
 * 最も広いヒートマップの範囲をカバーする）。そのため Today/7D/30D の切り替えは期間ごとに読み直すのではなく、
 * 1 回のディスク読み込みから安価に再集計でき、同時リクエストは実行中の読み込みに相乗り（coalesce）する。
 *
 * 【補足】登録元: packages/cli/src/serve/server.ts の registerUsageStatsRoutes()。
 * 集計ロジック本体は packages/core/src/services/usage-dashboard-service.ts。
 */

import type { Application } from 'express';
import {
  buildUsageDashboard,
  loadUsageDashboardSources,
  type UsageDashboardSources,
} from '@qwen-code/qwen-code-core/services/usage-dashboard-service.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';

// 【補足】ヒートマップの既定日数（約半年）と許容範囲、ソースキャッシュの既定有効期間（60 秒）。
const DEFAULT_HEATMAP_DAYS = 183;
const MIN_HEATMAP_DAYS = 1;
const MAX_HEATMAP_DAYS = 366;
const DEFAULT_CACHE_TTL_MS = 60_000;

// The summary window the UI toggle exposes (Today / 7D / 30D). A subset of
// core's `TimeRange`; core maps week→7 days and month→30 days.
// UI の切り替え（Today / 7D / 30D）で選べる集計期間。core の `TimeRange` の部分集合で、
// core 側で week→7 日、month→30 日に対応付けられる。
const USAGE_RANGES = ['today', 'week', 'month'] as const;
type UsageRange = (typeof USAGE_RANGES)[number];

export interface RegisterUsageStatsRoutesDeps {
  /** Injectable for tests; defaults to core's disk-backed source loader. （テスト用に差し替え可能。既定は core のディスクから読むローダー） */
  loadSources?: () => Promise<UsageDashboardSources>;
  /** Coalescing/refresh window for the cached sources. Defaults to 60s. （キャッシュしたソースを共有・再読み込みする間隔。既定 60 秒） */
  cacheTtlMs?: number;
  /** Resolved ledger roots for the current daemon's registered workspaces. （現在のデーモンに登録されたワークスペースの台帳ルートディレクトリ一覧） */
  getLedgerRuntimeBaseDirs?: () => readonly string[];
}

/** Parse `?range=`; anything invalid falls back to `today` (matches core). （`?range=` を解析する。不正値は core と同じく `today` にフォールバック） */
function parseRange(raw: unknown): UsageRange {
  return typeof raw === 'string' &&
    (USAGE_RANGES as readonly string[]).includes(raw)
    ? (raw as UsageRange)
    : 'today';
}

/** Parse + clamp `?heatmapDays=`; anything invalid falls back to the default. （`?heatmapDays=` を解析して範囲内に丸める。不正値は既定値にフォールバック） */
function parseHeatmapDays(raw: unknown): number {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return DEFAULT_HEATMAP_DAYS;
  }
  const value = Number.parseInt(raw, 10);
  return Math.min(MAX_HEATMAP_DAYS, Math.max(MIN_HEATMAP_DAYS, value));
}

export function registerUsageStatsRoutes(
  app: Application,
  deps: RegisterUsageStatsRoutesDeps = {},
): void {
  const loadSources =
    deps.loadSources ??
    (() => loadUsageDashboardSources(deps.getLedgerRuntimeBaseDirs?.()));
  const ttlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;

  // Closure-scoped, range-independent source cache (one daemon per process).
  // A pending load is always reused regardless of age, so concurrent requests
  // share one load even when it runs longer than the TTL (the slow transcript-
  // replay path). The TTL window only starts once the load settles; a rejected
  // load clears the cache so the next request retries (and is consumed here so
  // a failed load never surfaces as an unhandled rejection).
  //
  // 日本語
  // クロージャ内に閉じた、期間に依存しないソースキャッシュ（1 プロセスにデーモンは 1 つ）。
  // 読み込み中の Promise は経過時間に関係なく常に再利用するので、読み込みが TTL より長くかかる場合
  // （遅いトランスクリプト再生の経路）でも同時リクエストは 1 回の読み込みを共有する。TTL の計測は読み込みが
  // 完了してから始まる。失敗した読み込みはキャッシュを消去して次のリクエストで再試行させる（さらにここで
  // reject を消費しておくので、読み込み失敗が未処理の Promise reject として表面化することはない）。
  // 【補足】settledAt === null は「読み込み中」を表す。
  interface SourcesCache {
    promise: Promise<UsageDashboardSources>;
    settledAt: number | null;
  }
  let cache: SourcesCache | null = null;

  // 【補足】キャッシュが無い、または完了から TTL を過ぎていれば新しく読み込みを開始する。
  // `cache === entry` の確認は、より新しい読み込みに置き換わった後で古い読み込みの結果が
  // キャッシュ状態を上書きしないようにするため。
  const getSources = (): Promise<UsageDashboardSources> => {
    const now = Date.now();
    const fresh =
      cache !== null &&
      (cache.settledAt === null || now - cache.settledAt < ttlMs);
    if (!fresh) {
      const entry: SourcesCache = { promise: loadSources(), settledAt: null };
      cache = entry;
      entry.promise.then(
        () => {
          if (cache === entry) entry.settledAt = Date.now();
        },
        () => {
          if (cache === entry) cache = null;
        },
      );
    }
    return cache!.promise;
  };

  // 【補足】キャッシュ済みのソースから、要求された期間とヒートマップ日数で毎回集計し直して返す。
  // 読み込み失敗時は stderr にログを出し、500（usage_dashboard_failed）を返す。
  app.get('/usage/dashboard', async (req, res) => {
    const range = parseRange(req.query['range']);
    const heatmapDays = parseHeatmapDays(req.query['heatmapDays']);
    try {
      const { records, ledgerDaily, runtimeScopes } = await getSources();
      const dashboard = buildUsageDashboard(
        records,
        { range, heatmapDays },
        ledgerDaily,
        runtimeScopes,
      );
      res.status(200).json(dashboard);
    } catch (err) {
      writeStderrLine(
        `qwen serve: GET /usage/dashboard failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to load usage dashboard',
        code: 'usage_dashboard_failed',
      });
    }
  });
}
