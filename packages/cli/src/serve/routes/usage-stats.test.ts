/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: usage-stats.ts の registerUsageStatsRoutes() が登録する
// GET /usage/dashboard（トークン使用量ダッシュボード API）のテスト。
// 前半はローダーを差し替えて「ソースキャッシュ・期間（range）切り替え・heatmapDays の丸め」を検証し、
// 後半は一時ディレクトリに QWEN_HOME を向けて実データ（usage_record.jsonl・月別トークン台帳・
// トランスクリプト）を書き込み、core の実ローダー（loadUsageDashboardSources）経由で集計結果を検証する。
// 本番での登録元は packages/cli/src/serve/server.ts（registerUsageStatsRoutes(app, {...})）。
// supertest の request(app) は Express アプリに実ポートを開かずに HTTP リクエストを送るテスト用ライブラリ。
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  getTokenUsageFilePath,
  SessionService,
  Storage,
  type TokenUsageDailyByModel,
  type TokenUsageRecord,
  type UsageDashboardSources,
  type UsageSummaryRecord,
} from '@qwen-code/qwen-code-core';
import { registerUsageStatsRoutes } from './usage-stats.js';

// 【補足】1 日のミリ秒数（86,400,000）。数値リテラル中の `_` は Java と同じく桁区切り。
const DAY = 86_400_000;

/** Session records with no ledger coverage — the fallback attribution path. （台帳（ledger）の裏付けが無いセッション記録だけを渡す。日付の帰属をセッション記録に頼るフォールバック経路を通すためのヘルパー） */
function sources(
  records: UsageSummaryRecord[],
  ledgerDaily: TokenUsageDailyByModel = new Map(),
): UsageDashboardSources {
  return { records, ledgerDaily };
}

// 【補足】テスト用の UsageSummaryRecord（usage_record.jsonl の 1 行に相当するセッション単位の集計）を作る。
// モデル 'qwen-max' 1 つ・リクエスト 1 回分として、指定したトークン数だけを埋める。
// 引数はオブジェクトの分割代入ではなく `o.xxx` で参照し、未指定は `??`（null/undefined のときだけ右辺）で 0 などに補う。
function rec(o: {
  sessionId: string;
  timestamp: number;
  totalTokens?: number;
  inputTokens?: number;
  cachedTokens?: number;
}): UsageSummaryRecord {
  const total = o.totalTokens ?? 0;
  return {
    version: 1,
    sessionId: o.sessionId,
    timestamp: o.timestamp,
    startTime: o.timestamp,
    project: '/p',
    durationMs: 0,
    totalLatencyMs: 0,
    models: {
      'qwen-max': {
        requests: 1,
        inputTokens: o.inputTokens ?? total,
        outputTokens: 0,
        cachedTokens: o.cachedTokens ?? 0,
        thoughtsTokens: 0,
        totalTokens: total,
        totalLatencyMs: 0,
      },
    },
    tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
    files: { linesAdded: 0, linesRemoved: 0 },
  };
}

// 【補足】テスト用の Express アプリを作り、ルートを登録して返す。
// `Parameters<typeof registerUsageStatsRoutes>[1]` は「関数の第 2 引数の型」を取り出す TypeScript のユーティリティ型
// （Java にはない、型から型を計算する仕組み）。ここでは RegisterUsageStatsRoutesDeps と同じ。
function mount(deps: Parameters<typeof registerUsageStatsRoutes>[1]) {
  const app = express();
  app.use(express.json());
  registerUsageStatsRoutes(app, deps);
  return app;
}

// 【補足】ローダーを関数注入（loadSources）で差し替え、ルート側のロジック
// （ソースキャッシュ・range の解釈・heatmapDays の範囲制限）だけを検証するグループ。
describe('usage-stats route (cache + range + clamping)', () => {
  // 【補足】基本動作: 読み込んだ履歴からダッシュボードを組み立てて 200 で返し、range 未指定は today、
  // heatmapDays 未指定は既定の 183 日になること。
  it('builds and serves the dashboard from loaded history', async () => {
    const now = Date.now();
    const app = mount({
      loadSources: async () =>
        sources([
          rec({
            sessionId: 'a',
            timestamp: now,
            totalTokens: 42,
            inputTokens: 42,
          }),
        ]),
    });
    const res = await request(app).get('/usage/dashboard');
    expect(res.status).toBe(200);
    expect(res.body.range).toBe('today');
    expect(res.body.summary.totalTokens).toBe(42);
    expect(res.body.heatmapDays).toBe(183);
  });

  // 【補足】キャッシュは range に依存しないため、Today/7D/30D を切り替えても履歴の読み込みは 1 回で済むことを検証。
  // UI のタブ切り替えのたびにディスクを読み直さないための設計。
  it('loads the history once across Today/7D/30D toggles', async () => {
    let loads = 0;
    const now = Date.now();
    const app = mount({
      cacheTtlMs: 60_000,
      loadSources: async () => {
        loads++;
        return sources([
          rec({ sessionId: 'a', timestamp: now, totalTokens: 10 }),
        ]);
      },
    });
    await request(app).get('/usage/dashboard?range=today');
    await request(app).get('/usage/dashboard?range=week');
    await request(app).get('/usage/dashboard?range=month');
    expect(loads).toBe(1); // range-independent cache （キャッシュは range に依存しない）
  });

  // 【補足】読み込みが TTL より長くかかっても、実行中（pending）の読み込み Promise は再利用されることを検証。
  // gate は外から resolveLoad() を呼ぶまで解決しない Promise で、「遅い読み込み」を人工的に作る。
  // TTL=0 なので、もし経過時間だけで判断する実装なら 2 件目のリクエストで再読み込みしてしまう。
  it('reuses a pending load for later requests even after the TTL elapses', async () => {
    let loads = 0;
    let resolveLoad: (r: UsageDashboardSources) => void = () => {};
    const gate = new Promise<UsageDashboardSources>((r) => {
      resolveLoad = r;
    });
    const now = Date.now();
    const app = mount({
      cacheTtlMs: 0, // TTL always elapsed — the old cache would reload each request （TTL は常に経過扱い。旧キャッシュ実装ならリクエストごとに再読み込みしていた）
      loadSources: () => {
        loads++;
        return gate;
      },
    });
    // `.then` forces supertest to send now (it is otherwise lazy), so both
    // handlers reach getSources while the single load is still pending.
    // `.then` を付けることで supertest に今すぐ送信させる（付けないと送信は遅延される）。
    // これにより、ただ 1 回の読み込みが pending のうちに両方のハンドラーが getSources に到達する。
    const p1 = request(app)
      .get('/usage/dashboard')
      .then((r) => r);
    const p2 = request(app)
      .get('/usage/dashboard')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 200));
    resolveLoad(
      sources([rec({ sessionId: 'a', timestamp: now, totalTokens: 5 })]),
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(loads).toBe(1); // pending load shared, not restarted past the TTL （pending の読み込みが共有され、TTL 経過後も再開始されない）
  });

  // 【補足】range ごとに集計範囲が変わること（today=当日のみ、week=過去 7 日）と、
  // 未知の range 値は today にフォールバックすることを検証。
  it('scopes totals by range; invalid range falls back to today', async () => {
    const now = Date.now();
    const records = [
      rec({ sessionId: 'today', timestamp: now, totalTokens: 100 }),
      rec({ sessionId: 'd5', timestamp: now - 5 * DAY, totalTokens: 200 }),
    ];
    const app = mount({
      cacheTtlMs: 0,
      loadSources: async () => sources(records),
    });

    const today = await request(app).get('/usage/dashboard?range=today');
    expect(today.body.range).toBe('today');
    expect(today.body.summary.totalTokens).toBe(100);

    const week = await request(app).get('/usage/dashboard?range=week');
    expect(week.body.range).toBe('week');
    expect(week.body.summary.totalTokens).toBe(300); // today + 5d ago （当日分 + 5 日前の分）

    const bogus = await request(app).get('/usage/dashboard?range=bogus');
    expect(bogus.body.range).toBe('today');
    expect(bogus.body.summary.totalTokens).toBe(100);
  });

  // 【補足】読み込みが失敗した場合は 500 + code 'usage_dashboard_failed' を返し、失敗結果をキャッシュしないので
  // 次のリクエストで再試行（loads=2）されることを検証。失敗をキャッシュすると TTL の間ずっとエラーになってしまう。
  it('does not cache a failed load (next request retries)', async () => {
    let loads = 0;
    const now = Date.now();
    const app = mount({
      cacheTtlMs: 60_000,
      loadSources: async () => {
        loads++;
        if (loads === 1) throw new Error('boom');
        return sources([
          rec({ sessionId: 'a', timestamp: now, totalTokens: 7 }),
        ]);
      },
    });
    const first = await request(app).get('/usage/dashboard');
    expect(first.status).toBe(500);
    expect(first.body.code).toBe('usage_dashboard_failed');

    const second = await request(app).get('/usage/dashboard');
    expect(second.status).toBe(200);
    expect(second.body.summary.totalTokens).toBe(7);
    expect(loads).toBe(2);
  });

  // 【補足】?heatmapDays= の解釈: 範囲外は 1〜366 に丸め、数字以外・負数・小数・末尾に文字・指数表記など
  // 「^\d+$ に一致しない値」はすべて既定の 183 にフォールバックすることを検証。
  it('clamps the heatmapDays query', async () => {
    const now = Date.now();
    const app = mount({
      cacheTtlMs: 60_000,
      loadSources: async () =>
        sources([rec({ sessionId: 'a', timestamp: now })]),
    });
    const max = await request(app).get('/usage/dashboard?heatmapDays=99999');
    expect(max.body.heatmapDays).toBe(366);
    const min = await request(app).get('/usage/dashboard?heatmapDays=0');
    expect(min.body.heatmapDays).toBe(1);
    const def = await request(app).get('/usage/dashboard?heatmapDays=abc');
    expect(def.body.heatmapDays).toBe(183);
    const negative = await request(app).get('/usage/dashboard?heatmapDays=-5');
    expect(negative.body.heatmapDays).toBe(183);
    const fractional = await request(app).get(
      '/usage/dashboard?heatmapDays=1.5',
    );
    expect(fractional.body.heatmapDays).toBe(183);
    const trailingText = await request(app).get(
      '/usage/dashboard?heatmapDays=7junk',
    );
    expect(trailingText.body.heatmapDays).toBe(183);
    const exponent = await request(app).get('/usage/dashboard?heatmapDays=1e2');
    expect(exponent.body.heatmapDays).toBe(183);
  });
});

// 【補足】注入ローダーを使わず、core の実ローダーで実ファイルを読むグループ。
// beforeEach で一時ディレクトリを作り環境変数 QWEN_HOME をそこへ向けることで、開発者の実際の ~/.qwen を汚さない。
// afterEach で元の値に戻し、一時ディレクトリを削除する。
describe('usage-stats route (real loader against seeded history)', () => {
  let tmpHome: string;
  let originalQwenHome: string | undefined;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-usage-route-'));
    originalQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = path.join(tmpHome, '.qwen');
    fs.mkdirSync(process.env['QWEN_HOME'], { recursive: true });
  });

  afterEach(() => {
    if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = originalQwenHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  // 【補足】「ランタイムごとの台帳（ledger）」のテスト群。トークン台帳（月別 token-usage-YYYY-MM.jsonl）は
  // ランタイムのベースディレクトリ（QWEN_RUNTIME_DIR 等）配下に書かれるため、デーモンは登録済みワークスペースの
  // ランタイムルート一覧（getLedgerRuntimeBaseDirs）を受け取って、それぞれの台帳を読む必要がある。
  // ここでは「どのルートを読むか・同じ物理ディレクトリを二重に数えないか・別ランタイムのデータを混同しないか」を検証する。
  describe('runtime-scoped ledgers', () => {
    let roots: string;
    let originalRuntimeDir: string | undefined;

    // 【補足】台帳 1 行分（TokenUsageRecord = API リクエスト 1 回分の使用量）を作るヘルパー。
    // 日時は下の beforeEach で固定する現在時刻（2026-05-25T10:00Z）と同じ日に合わせている。
    // デフォルト引数 `totalTokens = inputTokens + outputTokens` は前の引数を参照でき、呼び出しごとに評価される。
    const ledgerRow = (
      id: string,
      inputTokens: number,
      outputTokens: number,
      thoughtsTokens = 0,
      totalTokens = inputTokens + outputTokens,
    ): TokenUsageRecord => ({
      schemaVersion: 1,
      id,
      timestamp: '2026-05-25T10:00:00.000Z',
      localDate: '2026-05-25',
      localMonth: '2026-05',
      sessionId: id,
      model: 'qwen-max',
      authType: 'openai',
      source: 'main',
      inputTokens,
      outputTokens,
      cachedTokens: 0,
      thoughtsTokens,
      totalTokens,
      apiDurationMs: 50,
    });

    // 【補足】指定したランタイムルートの台帳ファイルに 1 行書き込む。
    // Storage.runWithResolvedRuntimeBaseDir() はコールバック実行中だけランタイムベースディレクトリを root に切り替えるので、
    // getTokenUsageFilePath() がそのルート配下の月別ファイルパスを返す。
    const seedLedger = (root: string, row: TokenUsageRecord): void => {
      Storage.runWithResolvedRuntimeBaseDir(root, () => {
        const file = getTokenUsageFilePath(row.localMonth);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(row) + '\n');
      });
    };

    // 【補足】Date だけを偽装（fake timers）して現在時刻を固定し、TZ も UTC に固定して
    // 「today」の範囲が環境に依存しないようにする。setTimeout 等は本物のままなので supertest は普通に動く。
    // Storage.setRuntimeBaseDir(null) でテスト間にランタイムディレクトリの設定が残らないようにする。
    beforeEach(() => {
      roots = fs.mkdtempSync(path.join(tmpHome, 'runtime-roots-'));
      originalRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
      Storage.setRuntimeBaseDir(null);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-05-25T10:00:00.000Z'));
      vi.stubEnv('TZ', 'UTC');
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      Storage.setRuntimeBaseDir(null);
      if (originalRuntimeDir === undefined)
        delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = originalRuntimeDir;
    });

    // 【補足】台帳は「その台帳を所有するランタイム（owner）」から読まれ、環境変数で指す ambient なルートからは
    // 読まれないことを検証。ambient 側には台帳が無いことを先に確認している。
    it('reads a ledger from its owning runtime instead of the ambient route root', async () => {
      const owner = path.join(roots, 'owner');
      const ambient = path.join(roots, 'ambient');
      process.env['QWEN_RUNTIME_DIR'] = ambient;
      seedLedger(owner, ledgerRow('owned-request', 500, 100));
      expect(fs.existsSync(getTokenUsageFilePath('2026-05'))).toBe(false);

      const app = mount({ getLedgerRuntimeBaseDirs: () => [owner] });
      const res = await request(app).get('/usage/dashboard?range=today');

      expect(res.status).toBe(200);
      expect(res.body.summary).toMatchObject({
        totalTokens: 600,
        outputTokens: 100,
        requests: 1,
      });
    });

    // 【補足】複数のランタイムルートを合算し、末尾スラッシュ付きなど表記違いの同一パスは 1 回だけ読むことを検証
    // （rootA が二重に数えられていれば合計は 1600 にならない）。
    it('merges known runtime roots once across equivalent spellings', async () => {
      const rootA = path.join(roots, 'a');
      const rootB = path.join(roots, 'b');
      process.env['QWEN_RUNTIME_DIR'] = path.join(roots, 'ambient');
      seedLedger(rootA, ledgerRow('request-a', 500, 100));
      seedLedger(rootB, ledgerRow('request-b', 800, 200));

      const app = mount({
        getLedgerRuntimeBaseDirs: () => [rootA, rootB, `${rootA}/`],
      });
      const res = await request(app).get('/usage/dashboard?range=today');

      expect(res.status).toBe(200);
      expect(res.body.summary).toMatchObject({
        totalTokens: 1600,
        outputTokens: 300,
        requests: 2,
      });
    });

    // 【補足】シンボリックリンク（別名）経由で同じ物理ディレクトリを指していても 1 回だけ読むことを検証。
    // 実装側は realpath 等で正規化してから重複排除していると考えられる【推測】。
    // 'junction' は Windows 用の種別指定で、POSIX では無視される。
    it('reads a physical runtime only once through a symbolic-link alias', async () => {
      const owner = path.join(roots, 'owner');
      const alias = path.join(roots, 'owner-alias');
      process.env['QWEN_RUNTIME_DIR'] = path.join(roots, 'ambient');
      seedLedger(owner, ledgerRow('owned-request', 500, 100));
      fs.symlinkSync(owner, alias, 'junction');

      const app = mount({
        getLedgerRuntimeBaseDirs: () => [alias, owner, `${alias}/`],
      });
      const res = await request(app).get('/usage/dashboard?range=today');

      expect(res.status).toBe(200);
      expect(res.body.summary).toMatchObject({
        totalTokens: 600,
        outputTokens: 100,
        requests: 1,
      });
    });

    // 【補足】大文字小文字だけが違う名前でも、物理的に別のディレクトリなら別ルートとして両方数えることを検証。
    // 大文字小文字を区別しないファイルシステム（macOS の既定など）では lower が upper と同一 inode になるため、
    // その場合は context.skip() でテストをスキップする。
    it('keeps physically independent roots with case-different names separate', async (context) => {
      const upper = path.join(roots, 'CaseIndependentRoot');
      const lower = path.join(roots, 'caseindependentroot');
      seedLedger(upper, ledgerRow('case-independent-u', 500, 100));
      try {
        if (fs.statSync(upper).ino === fs.statSync(lower).ino) {
          context.skip();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
      seedLedger(lower, ledgerRow('case-independent-l', 500, 100));
      expect({
        dev: fs.statSync(upper).dev,
        ino: fs.statSync(upper).ino,
      }).not.toEqual({
        dev: fs.statSync(lower).dev,
        ino: fs.statSync(lower).ino,
      });

      const app = mount({
        getLedgerRuntimeBaseDirs: () => [upper, lower],
      });
      const res = await request(app).get('/usage/dashboard?range=today');
      expect(res.body.summary).toMatchObject({
        totalTokens: 1200,
        outputTokens: 200,
        requests: 2,
      });
    });

    // 【補足】macOS 専用: 大文字小文字を区別しない FS 上で、綴りだけが違う別名は同一ルートとして重複排除することを検証。
    // macOS でも大文字小文字を区別するボリュームの場合（lower が存在せず ENOENT）は、別ディレクトリとして合算されることを確認して終了する。
    it.skipIf(process.platform !== 'darwin')(
      'deduplicates only case-spelling aliases of a physical root',
      async () => {
        const upper = path.join(roots, 'MixedCaseRoot');
        const lower = path.join(roots, 'mixedcaseroot');
        seedLedger(upper, ledgerRow('case-alias-request', 500, 100));
        try {
          expect(fs.statSync(lower).ino).toBe(fs.statSync(upper).ino);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            seedLedger(lower, ledgerRow('case-other-request', 500, 100));
            const app = mount({
              getLedgerRuntimeBaseDirs: () => [upper, lower],
            });
            const res = await request(app).get('/usage/dashboard?range=today');
            expect(res.body.summary).toMatchObject({
              totalTokens: 1200,
              outputTokens: 200,
              requests: 2,
            });
            return;
          }
          throw error;
        }

        const app = mount({
          getLedgerRuntimeBaseDirs: () => [upper, lower, `${upper}/`],
        });
        const res = await request(app).get('/usage/dashboard?range=today');

        expect(res.status).toBe(200);
        expect(res.body.summary).toMatchObject({
          totalTokens: 600,
          outputTokens: 100,
          requests: 1,
        });
      },
    );

    // 【補足】一部のルートの正規化（realpath）が失敗しても、健全なルートの台帳とグローバルな usage_record.jsonl の
    // 記録は失われないことを検証。loopRoot は自分自身を指すシンボリックリンクで、解決すると ELOOP エラーになる。
    // 期待値 1300 = 健全な台帳 400 + グローバル記録 900。
    it('keeps healthy roots and global records when canonicalization fails', async () => {
      const healthyRoot = path.join(roots, 'healthy-root');
      const loopRoot = path.join(roots, 'self-loop-root');
      seedLedger(healthyRoot, {
        ...ledgerRow('healthy-request', 300, 100),
        sessionId: 'healthy-session',
      });
      const record = rec({
        sessionId: 'global-only',
        timestamp: Date.parse('2026-05-25T09:00:00.000Z'),
        totalTokens: 900,
        inputTokens: 500,
      });
      fs.writeFileSync(
        path.join(process.env['QWEN_HOME']!, 'usage_record.jsonl'),
        JSON.stringify(record) + '\n',
      );
      fs.symlinkSync(loopRoot, loopRoot, 'junction');

      const app = mount({
        getLedgerRuntimeBaseDirs: () => [healthyRoot, loopRoot],
      });
      const res = await request(app).get('/usage/dashboard?range=today');

      expect(res.status).toBe(200);
      expect(res.body.summary).toMatchObject({
        totalTokens: 1300,
        requests: 2,
      });
    });

    // 【補足】usage_record.jsonl にも台帳にも無く、トランスクリプト（chats/*.jsonl）にしか残っていない使用量を、
    // そのトランスクリプトを所有するランタイムルートから再生（replay）して集計できることを検証。
    // ui_telemetry の api_response イベントがトークン数、tool_call イベントがツール呼び出し数と追加/削除行数の元になる。
    // トランスクリプトのパスは SessionService.getSessionTranscriptPath() で本番と同じ規則で求めている。
    it('replays transcript-only usage from its owning runtime root', async () => {
      const owner = path.join(roots, 'owner');
      const chats = path.dirname(
        new SessionService('/project/a', {
          runtimeBaseDir: owner,
        }).getSessionTranscriptPath('workspace-live'),
      );
      fs.mkdirSync(chats, { recursive: true });
      process.env['QWEN_RUNTIME_DIR'] = path.join(roots, 'ambient');
      const timestamp = '2026-05-25T09:59:00.000Z';
      const base = { sessionId: 'workspace-live', cwd: '/project/a' };
      const events = [
        {
          ...base,
          uuid: 'u1',
          timestamp,
          type: 'user',
          message: { role: 'user', content: 'hi' },
        },
        {
          ...base,
          uuid: 'u2',
          timestamp,
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': timestamp,
              response_id: 'workspace-response',
              model: 'qwen-max',
              duration_ms: 20,
              input_token_count: 200,
              output_token_count: 300,
              cached_content_token_count: 0,
              thoughts_token_count: 0,
              total_token_count: 500,
              prompt_id: 'workspace-prompt',
            },
          },
        },
        {
          ...base,
          uuid: 'u3',
          timestamp: '2026-05-25T09:59:30.000Z',
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.tool_call',
              'event.timestamp': '2026-05-25T09:59:30.000Z',
              call_id: 'workspace-edit',
              function_name: 'edit',
              duration_ms: 15,
              success: true,
              metadata: { model_added_lines: 2, model_removed_lines: 1 },
              prompt_id: 'workspace-prompt',
            },
          },
        },
      ];
      fs.writeFileSync(
        path.join(chats, 'workspace-live.jsonl'),
        events.map((event) => JSON.stringify(event)).join('\n') + '\n',
      );

      const app = mount({ getLedgerRuntimeBaseDirs: () => [owner] });
      const res = await request(app).get('/usage/dashboard?range=today');

      expect(res.status).toBe(200);
      expect(res.body.summary).toMatchObject({
        totalTokens: 500,
        requests: 1,
        sessions: 1,
        toolCalls: 1,
        linesAdded: 2,
        linesRemoved: 1,
      });
    });

    // 【補足】異なるランタイムルートの間で、たまたま同じ sessionId を持つ記録を同一セッションとして結合しないことを検証。
    // 結合されると台帳（100）がセッション記録（500）を置き換えてしまうが、正しくは両方が別物として合算されて 600 になる。
    it('does not join equal session ids across distinct runtime roots', async () => {
      const ownerA = path.join(roots, 'owner-a');
      process.env['QWEN_RUNTIME_DIR'] = path.join(roots, 'ambient');
      seedLedger(ownerA, {
        ...ledgerRow('runtime-a-request', 100, 0),
        sessionId: 'reused-id',
      });
      const timestamp = Date.parse('2026-05-25T09:00:00.000Z');
      const record = {
        ...rec({
          sessionId: 'reused-id',
          timestamp,
          inputTokens: 200,
          totalTokens: 500,
        }),
        project: '/project/b',
        runScoped: true as const,
        startTime: timestamp - 10 * 60_000,
      };
      fs.writeFileSync(
        path.join(process.env['QWEN_HOME']!, 'usage_record.jsonl'),
        JSON.stringify(record) + '\n',
      );

      const app = mount({ getLedgerRuntimeBaseDirs: () => [ownerA] });
      const res = await request(app).get('/usage/dashboard?range=today');

      expect(res.status).toBe(200);
      expect(res.body.summary).toMatchObject({
        totalTokens: 600,
        requests: 2,
        sessions: 1,
      });
    });

    // 【補足】同じ共有ルートにある台帳でも、トランスクリプトなどの裏付けが無ければ、別プロジェクト（/project/b）の
    // セッション記録とは sessionId が同じでも結合しないことを検証（合計 600 = 100 + 500）。
    it('does not join an unrelated project ledger without transcript evidence', async () => {
      const sharedRoot = process.env['QWEN_HOME']!;
      process.env['QWEN_RUNTIME_DIR'] = path.join(roots, 'ambient');
      seedLedger(sharedRoot, {
        ...ledgerRow('runtime-request', 100, 0),
        sessionId: 'reused-id',
        timestamp: '2026-05-25T08:00:00.000Z',
      });
      const timestamp = Date.parse('2026-05-25T10:00:00.000Z');
      const record = {
        ...rec({
          sessionId: 'reused-id',
          timestamp,
          inputTokens: 200,
          totalTokens: 500,
        }),
        project: '/project/b',
        runScoped: true as const,
        startTime: timestamp - 10 * 60_000,
        requestExecutionIds: ['independent-project-request'],
      };
      fs.writeFileSync(
        path.join(sharedRoot, 'usage_record.jsonl'),
        JSON.stringify(record) + '\n',
      );

      const app = mount({ getLedgerRuntimeBaseDirs: () => [sharedRoot] });
      const res = await request(app).get('/usage/dashboard?range=today');

      expect(res.status).toBe(200);
      expect(res.body.summary).toMatchObject({
        totalTokens: 600,
        requests: 2,
        sessions: 1,
      });
    });

    // 【補足】既知のランタイムルートが 1 つも無い（[]）場合は台帳を読まず、グローバルな usage_record.jsonl の記録だけで
    // 集計することを検証。ambient に置いた 9999 トークンの無関係な台帳が混入しないことも確認している。
    it('falls back to global records when no ledger runtime is known', async () => {
      const ambient = path.join(roots, 'ambient');
      process.env['QWEN_RUNTIME_DIR'] = ambient;
      seedLedger(ambient, ledgerRow('unrelated-request', 9999, 0));
      const timestamp = Date.parse('2026-05-25T10:00:00.000Z');
      fs.writeFileSync(
        path.join(process.env['QWEN_HOME']!, 'usage_record.jsonl'),
        JSON.stringify(
          rec({
            sessionId: 'without-known-runtime',
            timestamp,
            totalTokens: 600,
            inputTokens: 500,
          }),
        ) + '\n',
      );

      const app = mount({ getLedgerRuntimeBaseDirs: () => [] });
      const res = await request(app).get('/usage/dashboard?range=today');

      expect(res.status).toBe(200);
      expect(res.body.summary.totalTokens).toBe(600);
      expect(res.body.summary.sessions).toBe(1);
    });

    // 【補足】所有ランタイム（ownedRoot）の台帳が置き換えてよいのは、その所有を裏付けるトランスクリプトがある
    // owned-session の記録だけで、所有ランタイム不明の別セッション（900）は置き換えずそのまま残すことを検証。
    // 期待値 1500 = owned-session 600（二重計上なし）+ 900。
    it('does not replace records with the ledger of a different runtime', async () => {
      const ownedRoot = path.join(roots, 'owned');
      process.env['QWEN_RUNTIME_DIR'] = path.join(roots, 'ambient');
      seedLedger(ownedRoot, ledgerRow('owned-session', 500, 100));
      const timestamp = Date.parse('2026-05-25T10:00:00.000Z');
      const records = [
        {
          ...rec({
            sessionId: 'owned-session',
            timestamp,
            totalTokens: 600,
            inputTokens: 500,
          }),
          project: '/owned/project',
        },
        rec({
          sessionId: 'session-without-known-runtime',
          timestamp: timestamp - 10_000,
          totalTokens: 900,
          inputTokens: 900,
        }),
      ];
      fs.writeFileSync(
        path.join(process.env['QWEN_HOME']!, 'usage_record.jsonl'),
        records.map((record) => JSON.stringify(record)).join('\n') + '\n',
      );

      const ownedTranscript = path.dirname(
        new SessionService('/owned/project', {
          runtimeBaseDir: ownedRoot,
        }).getSessionTranscriptPath('owned-session'),
      );
      fs.mkdirSync(ownedTranscript, { recursive: true });
      const uiEvent = {
        'event.name': 'qwen-code.api_response',
        'event.timestamp': new Date(timestamp).toISOString(),
        response_id: 'owned-response',
        model: 'qwen-max',
        duration_ms: 50,
        input_token_count: 500,
        output_token_count: 100,
        cached_content_token_count: 0,
        thoughts_token_count: 0,
        total_token_count: 600,
        prompt_id: 'owned-prompt',
      };
      fs.writeFileSync(
        path.join(ownedTranscript, 'owned-session.jsonl'),
        JSON.stringify({
          sessionId: 'owned-session',
          cwd: '/owned/project',
          uuid: 'owned-row',
          timestamp: new Date(timestamp).toISOString(),
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: { uiEvent },
        }) + '\n',
      );

      const app = mount({ getLedgerRuntimeBaseDirs: () => [ownedRoot] });
      const res = await request(app).get('/usage/dashboard?range=today');

      expect(res.status).toBe(200);
      expect(res.body.summary.totalTokens).toBe(1500);
      expect(res.body.summary.sessions).toBe(2);
    });
  });

  // 【補足】注入ローダーなし（実ローダー）で usage_record.jsonl の記録を集計し、合計トークン・セッション数・
  // キャッシュ読み取り率（cachedTokens / inputTokens = 900/1000 = 0.9）を返すことを検証。
  it('returns real aggregated totals from usage_record.jsonl', async () => {
    const now = Date.now();
    fs.writeFileSync(
      path.join(process.env['QWEN_HOME']!, 'usage_record.jsonl'),
      JSON.stringify(
        rec({
          sessionId: 's1',
          timestamp: now,
          totalTokens: 1200,
          inputTokens: 1000,
          cachedTokens: 900,
        }),
      ) + '\n',
      'utf8',
    );

    // No injected loader -> exercises the real core loadUsageHistory.
    // 注入ローダーなし -> core の実ローダー loadUsageHistory を通す。
    const app = mount({});
    const res = await request(app).get('/usage/dashboard');
    expect(res.status).toBe(200);
    expect(res.body.range).toBe('today');
    expect(res.body.summary.totalTokens).toBe(1200);
    expect(res.body.summary.sessions).toBe(1);
    expect(res.body.summary.cacheReadRate).toBeCloseTo(0.9, 6);
  });

  // 【補足】同じセッションについて、セッション記録（終了日に全量を計上）と台帳（リクエストが実際に発生した日に計上）の
  // 両方がある場合、日別の集計には台帳の値を優先することを検証。日をまたぐセッションのトークンを正しい日に振り分けるため。
  it('prefers ledger-day tokens over the session-record copy (real loader)', async () => {
    const now = Date.now();
    const key = (ms: number) => {
      const d = new Date(ms);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
        d.getDate(),
      ).padStart(2, '0')}`;
    };
    const today = key(now);
    const yesterday = key(now - DAY);

    // One run that ended today and carries its whole 900-token spend.
    // 今日終了し、900 トークンの消費全体を持つ 1 回の実行（セッション記録）。
    fs.writeFileSync(
      path.join(process.env['QWEN_HOME']!, 'usage_record.jsonl'),
      JSON.stringify(
        rec({
          sessionId: 's1',
          timestamp: now,
          totalTokens: 900,
          inputTokens: 800,
        }),
      ) + '\n',
      'utf8',
    );

    // The same run's requests as the ledger recorded them, on the days they
    // actually happened (possibly in two different month files).
    // 同じ実行のリクエストを台帳が記録したとおりに、実際に発生した日付へ書き込む
    // （月をまたぐ場合は 2 つの月別ファイルに分かれる可能性がある）。
    const ledger = [
      { day: yesterday, ms: now - DAY, requests: 4, input: 600, output: 0 },
      { day: today, ms: now, requests: 2, input: 200, output: 100 },
    ];
    const usageDir = path.join(process.env['QWEN_HOME']!, 'usage');
    fs.mkdirSync(usageDir, { recursive: true });
    const byMonth = new Map<string, string[]>();
    let n = 0;
    for (const entry of ledger) {
      const month = entry.day.slice(0, 7);
      const lines = byMonth.get(month) ?? [];
      for (let i = 0; i < entry.requests; i++) {
        lines.push(
          JSON.stringify({
            schemaVersion: 1,
            id: `r${n++}`,
            timestamp: new Date(entry.ms).toISOString(),
            localDate: entry.day,
            localMonth: month,
            sessionId: 's1',
            model: 'qwen-max',
            authType: 'openai',
            source: 'main',
            inputTokens: entry.input / entry.requests,
            outputTokens: entry.output / entry.requests,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: (entry.input + entry.output) / entry.requests,
            apiDurationMs: 1,
          }),
        );
      }
      byMonth.set(month, lines);
    }
    for (const [month, lines] of byMonth) {
      fs.writeFileSync(
        path.join(usageDir, `token-usage-${month}.jsonl`),
        lines.join('\n') + '\n',
        'utf8',
      );
    }

    const app = mount({});
    const day = await request(app).get('/usage/dashboard?range=today');
    expect(day.status).toBe(200);
    // 300, not 900 (session end attribution) and not 1200 (both sources summed). （セッション終了日への帰属なら 900、両ソースを合算すると 1200 になるが、正しくは 300）
    expect(day.body.summary.totalTokens).toBe(300);
    expect(day.body.summary.requests).toBe(2);
    expect(day.body.summary.sessions).toBe(1);

    const week = await request(app).get('/usage/dashboard?range=week');
    expect(week.body.summary.totalTokens).toBe(900);
    expect(week.body.heatmap[yesterday].tokens).toBe(600);
    expect(week.body.heatmap[today].tokens).toBe(300);
  });

  it('replays a never-persisted transcript through the real route, read-only', async () => {
    // A daemon / Web Shell session that only exists as a transcript (no
    // usage_record.jsonl entry). The real loader must replay it and the route
    // must serve its totals without writing anything back to ~/.qwen.
    // 日本語
    // トランスクリプトとしてのみ存在する（usage_record.jsonl に記録が無い）デーモン / Web Shell のセッション。
    // 実ローダーはそれを再生（replay）し、ルートはその合計を返さなければならない。しかも ~/.qwen には何も書き戻さないこと。
    const now = Date.now();
    const chats = path.join(
      process.env['QWEN_HOME']!,
      'projects',
      'replay-proj',
      'chats',
    );
    fs.mkdirSync(chats, { recursive: true });
    const sessionId = 'sess-replay';
    // Spread the stamps across the elapsed part of today, clamped to local
    // midnight, so they sit inside [local midnight, now] in every timezone and
    // even in the first seconds after local midnight (a fixed "now - 60s"
    // offset would fall before local midnight there). at(3) stays `now`.
    // タイムスタンプを今日の経過部分に分散させ、ローカル時刻の深夜 0 時で下限を切る。こうすると
    // どのタイムゾーンでも、またローカル深夜 0 時直後の数秒間でも [ローカル深夜 0 時, now] の範囲に収まる
    // （固定の「now - 60 秒」オフセットだと、その場合深夜 0 時より前になってしまう）。at(3) は `now` のままになる。
    const localMidnight = new Date(now).setHours(0, 0, 0, 0);
    const from = Math.max(localMidnight, now - 3 * 60_000);
    const at = (m: number) =>
      new Date(from + Math.floor(((now - from) * (m + 1)) / 4)).toISOString();
    const base = { sessionId, cwd: '/replay/proj' };
    const records = [
      {
        ...base,
        uuid: 'u1',
        parentUuid: null,
        timestamp: at(0),
        type: 'user',
        message: { role: 'user', content: 'hi' },
      },
      {
        ...base,
        uuid: 'u2',
        parentUuid: 'u1',
        timestamp: at(1),
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': at(1),
            response_id: 'r1',
            model: 'qwen-max',
            duration_ms: 1000,
            input_token_count: 600,
            output_token_count: 300,
            cached_content_token_count: 0,
            thoughts_token_count: 100,
            total_token_count: 1000,
            prompt_id: 'p1',
          },
        },
      },
      {
        ...base,
        uuid: 'u3',
        parentUuid: 'u2',
        timestamp: at(2),
        type: 'assistant',
        message: { role: 'assistant', content: 'ok' },
      },
    ];
    fs.writeFileSync(
      path.join(chats, `${sessionId}.jsonl`),
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );

    // cacheTtlMs: 0 forces the second GET to run the loader again; the default
    // 60s route cache would answer it from the first load's records and compare
    // a value with itself, never exercising the warm path.
    // cacheTtlMs: 0 にすると 2 回目の GET でもローダーが再実行される。既定の 60 秒キャッシュのままだと、
    // 1 回目の読み込み結果で応答して同じ値同士を比較することになり、ウォーム経路（再読み込み）を全く検証できない。
    const app = mount({ cacheTtlMs: 0 }); // real loadUsageHistoryWithLive （実ローダー loadUsageHistoryWithLive を使う）
    const cold = await request(app).get('/usage/dashboard?range=today');
    expect(cold.status).toBe(200);
    expect(cold.body.summary.totalTokens).toBe(1000);
    expect(cold.body.summary.sessions).toBe(1);

    // Grow the transcript, then reload: the warm path must rescan the changed
    // file and report the new total, not serve the stale first-load records.
    // トランスクリプトを追記してから再読み込みする: ウォーム経路では変更されたファイルを再スキャンし、
    // 1 回目の古い記録ではなく新しい合計を返さなければならない。
    fs.appendFileSync(
      path.join(chats, `${sessionId}.jsonl`),
      JSON.stringify({
        ...base,
        uuid: 'u4',
        parentUuid: 'u3',
        timestamp: at(3),
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': at(3),
            response_id: 'r2',
            model: 'qwen-max',
            duration_ms: 500,
            input_token_count: 300,
            output_token_count: 150,
            cached_content_token_count: 0,
            thoughts_token_count: 50,
            total_token_count: 500,
            prompt_id: 'p2',
          },
        },
      }) + '\n',
    );
    const warm = await request(app).get('/usage/dashboard?range=today');
    expect(warm.body.summary.totalTokens).toBe(1500);
    expect(warm.body.summary.sessions).toBe(1);

    expect(
      fs.existsSync(path.join(process.env['QWEN_HOME']!, 'usage_record.jsonl')),
    ).toBe(false);
  });

  it('replays a transcript in the first seconds after local midnight', async () => {
    // Pin the clock at local 00:00:30 so the `today` window is only 30s wide.
    // A fixed "now - 60s" fixture would fall before local midnight and be
    // filtered out; the elapsed-day span must keep the stamps inside the window.
    // Fake only Date so supertest's real timers keep working.
    // 日本語
    // 時計をローカル時刻 00:00:30 に固定し、`today` の範囲を 30 秒だけにする。
    // 固定の「now - 60 秒」のフィクスチャだとローカル深夜 0 時より前になって除外されてしまうが、
    // 経過時間に基づく分散ならタイムスタンプは範囲内に収まるはず。
    // Date だけを偽装するので、supertest が使う本物のタイマーは動き続ける。
    const localMidnight = new Date().setHours(0, 0, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(localMidnight + 30_000);
    try {
      const now = Date.now();
      const chats = path.join(
        process.env['QWEN_HOME']!,
        'projects',
        'midnight-proj',
        'chats',
      );
      fs.mkdirSync(chats, { recursive: true });
      const sessionId = 'sess-midnight';
      const from = Math.max(
        new Date(now).setHours(0, 0, 0, 0),
        now - 3 * 60_000,
      );
      const at = (m: number) =>
        new Date(from + Math.floor(((now - from) * (m + 1)) / 4)).toISOString();
      const base = { sessionId, cwd: '/midnight/proj' };
      const records = [
        {
          ...base,
          uuid: 'u1',
          parentUuid: null,
          timestamp: at(0),
          type: 'user',
          message: { role: 'user', content: 'hi' },
        },
        {
          ...base,
          uuid: 'u2',
          parentUuid: 'u1',
          timestamp: at(1),
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': at(1),
              response_id: 'r1',
              model: 'qwen-max',
              duration_ms: 1000,
              input_token_count: 600,
              output_token_count: 300,
              cached_content_token_count: 0,
              thoughts_token_count: 100,
              total_token_count: 1000,
              prompt_id: 'p1',
            },
          },
        },
        {
          ...base,
          uuid: 'u3',
          parentUuid: 'u2',
          timestamp: at(2),
          type: 'assistant',
          message: { role: 'assistant', content: 'ok' },
        },
      ];
      fs.writeFileSync(
        path.join(chats, `${sessionId}.jsonl`),
        records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      );
      const app = mount({ cacheTtlMs: 0 });
      const res = await request(app).get('/usage/dashboard?range=today');
      expect(res.status).toBe(200);
      expect(res.body.summary.totalTokens).toBe(1000);
      expect(res.body.summary.sessions).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
