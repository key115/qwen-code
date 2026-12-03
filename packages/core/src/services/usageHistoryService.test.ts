/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/core/src/services/usageHistoryService.ts（利用量履歴サービス）の単体テスト。
// 検証対象は大きく次のとおり:
//   1. metricsToUsageRecord: メモリ上の SessionMetrics → usage_record.jsonl に書く UsageSummaryRecord への変換
//   2. aggregateUsage: レコード群を期間（today/week/month/all）ごとに集計したレポート
//   3. loadUsageHistory + persistSessionUsage: 実ファイル（一時ディレクトリの ~/.qwen 相当）を使った
//      書き込み・読み込み・重複排除（issue #4994 の二重計上バグの回帰テストが中心）
//   4. loadUsageHistoryWithLive: デーモン / Web Shell の未永続化セッションをトランスクリプト（セッション JSONL）
//      から再生（replay）する処理と、そのキャッシュ・選択的スキャン
//   5. persistUsageBeforeTranscriptDeletion: セッション削除前に利用量を救済保存する処理（issue #7384）
//   6. skills 集計と getTimeRangeBounds（ローカル暦日の期間境界）
// テストは実際のファイルシステム（os.tmpdir() 配下）を使うものが多く、HOME 等を差し替えて
// 本物のユーザーデータを汚さないようにしている。
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み。
// vi.mock() はファイル先頭に巻き上げ（hoist）られるため、通常の const をファクトリ内で参照できない。
// debugMock は「デバッグログが出たか」をテストから検証するために共有している。
const { debugMock } = vi.hoisted(() => ({ debugMock: vi.fn() }));

// The factory intercepts every `createDebugLogger` caller in this module
// graph, not just usageHistoryService: jsonl-utils builds its own logger and
// calls warn/error on the tolerant-parse and read paths. A partial mock turns
// those into `TypeError: ... is not a function`, so the whole DebugLogger
// interface has to be here.
//
// 日本語
// このモックのファクトリは usageHistoryService だけでなく、このモジュールグラフ内で
// `createDebugLogger` を呼ぶすべての箇所に効く。jsonl-utils も独自のロガーを作り、
// 寛容パース（tolerant-parse）や読み込みの経路で warn/error を呼ぶ。部分的なモックにすると
// それらが `TypeError: ... is not a function` になるため、DebugLogger インターフェース全体をここに用意する必要がある。
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    isEnabled: () => false,
    debug: debugMock,
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import {
  metricsToUsageRecord as toRecord,
  aggregateUsage,
  dedupBySessionId,
  deduplicateIdentifiedRootHistory,
  getTimeRangeBounds,
  metricsToRunUsageRecord,
  getTranscriptScope,
  loadUsageHistory,
  loadUsageHistoryWithLive,
  persistSessionUsage,
  persistUsageBeforeTranscriptDeletion,
  prepareUsageBeforeTranscriptDeletion,
  commitUsageBeforeTranscriptDeletion,
  _resetReplayCacheForTest,
  identifiedConsumptionKey,
} from './usageHistoryService.js';
import { ToolCallDecision } from '../telemetry/tool-call-decision.js';
import { SessionService } from './sessionService.js';
import {
  buildUsageDashboard,
  loadUsageDashboardSources,
  localDateKey,
} from './usage-dashboard-service.js';
import { UiTelemetryService } from '../telemetry/uiTelemetry.js';
import type { SessionMetrics, UiEvent } from '../telemetry/uiTelemetry.js';
import type { UsageSummaryRecord } from './usageHistoryService.js';

/** ToolCallDecision counts: accept, reject, modify, auto-accept. （ToolCallDecision ごとの件数: accept（承認）、reject（拒否）、modify（修正）、auto-accept（自動承認）の順） */
const decisions = (
  accept: number,
  reject: number,
  modify: number,
  autoAccept: number,
) => ({
  [ToolCallDecision.ACCEPT]: accept,
  [ToolCallDecision.REJECT]: reject,
  [ToolCallDecision.MODIFY]: modify,
  [ToolCallDecision.AUTO_ACCEPT]: autoAccept,
});

// SessionMetrics model entry: api [requests, errors, latencyMs], tokens
// [prompt, candidates, total, cached, thoughts].
// SessionMetrics のモデル別エントリを作るヘルパー: api は [リクエスト数, エラー数, レイテンシ(ms)]、
// tokens は [プロンプト, 生成（candidates）, 合計, キャッシュ, 思考（thoughts）] の順で渡す。
// 【補足】引数の配列分割代入（[a, b] = 配列）で位置引数をまとめ、テストデータを短く書けるようにしている。
const modelMetrics = (
  [totalRequests, totalErrors, totalLatencyMs]: number[],
  [prompt, candidates, total, cached, thoughts]: number[],
) => ({
  api: { totalRequests, totalErrors, totalLatencyMs },
  tokens: { prompt, candidates, total, cached, thoughts },
  bySource: {},
});

// 【補足】テスト用の SessionMetrics（UiTelemetryService が持つセッション中の集計値）を作る。
// 既定値は qwen-max 1 モデル・edit/bash の 2 ツールで、overrides（Partial<SessionMetrics>＝全項目が任意の型）で
// 一部だけ差し替えられる。`...overrides` のスプレッド構文で後勝ち上書きになる。
function makeMetrics(overrides?: Partial<SessionMetrics>): SessionMetrics {
  return {
    models: {
      'qwen-max': modelMetrics([5, 0, 3200], [1000, 500, 1500, 200, 100]),
    },
    tools: {
      totalCalls: 10,
      totalSuccess: 8,
      totalFail: 2,
      totalDurationMs: 5000,
      totalDecisions: decisions(5, 1, 0, 4),
      byName: {
        edit: {
          count: 6,
          success: 5,
          fail: 1,
          durationMs: 3000,
          decisions: decisions(3, 1, 0, 2),
        },
        bash: {
          count: 4,
          success: 3,
          fail: 1,
          durationMs: 2000,
          decisions: decisions(2, 0, 0, 2),
        },
      },
    },
    files: {
      totalLinesAdded: 50,
      totalLinesRemoved: 10,
    },
    ...overrides,
  };
}

// 【補足】metricsToUsageRecord（ここでは toRecord という別名で import）が、メモリ上の SessionMetrics を
// 永続化用の UsageSummaryRecord に正しく写すかを検証する。ここで値が欠けると /stats やダッシュボードの数値がずれる。
describe('metricsToUsageRecord', () => {
  // 【補足】レコード全体のレイテンシ合計が、全モデルの api.totalLatencyMs の和になること。
  it('populates totalLatencyMs from sum of model api.totalLatencyMs', () => {
    const metrics = makeMetrics({
      models: {
        'qwen-max': modelMetrics([3, 0, 2000], [500, 200, 700, 0, 0]),
        'qwen-turbo': modelMetrics([2, 1, 1500], [300, 100, 400, 50, 0]),
      },
    });

    const record = toRecord('session-1', '/project', 1000, 5000, metrics);

    expect(record.totalLatencyMs).toBe(3500); // 2000 + 1500
  });

  // 【補足】ツール別（byName）の集計に実行時間合計 totalDurationMs が入ること。decisions は永続化しない点も toEqual で確認している。
  it('populates totalDurationMs for each tool in byName', () => {
    const metrics = makeMetrics();

    const record = toRecord('session-2', '/project', 1000, 6000, metrics);

    expect(record.tools.byName['edit']).toEqual({
      count: 6,
      success: 5,
      fail: 1,
      totalDurationMs: 3000,
    });
    expect(record.tools.byName['bash']).toEqual({
      count: 4,
      success: 3,
      fail: 1,
      totalDurationMs: 2000,
    });
  });

  // 【補足】モデルが 1 つもない場合でもレイテンシは undefined ではなく 0 になること。
  it('sets totalLatencyMs to 0 when no models present', () => {
    const metrics = makeMetrics({ models: {} });

    const record = toRecord('session-3', '/project', 0, 1000, metrics);

    expect(record.totalLatencyMs).toBe(0);
  });

  // 【補足】既存フィールド（version, sessionId, durationMs = endTime - startTime など）が新フィールド追加後も正しいこと。
  it('preserves existing fields correctly alongside new fields', () => {
    const metrics = makeMetrics();

    const record = toRecord('session-4', '/my/project', 1000, 4000, metrics);

    expect(record.version).toBe(1);
    expect(record.sessionId).toBe('session-4');
    expect(record.project).toBe('/my/project');
    expect(record.durationMs).toBe(3000);
    expect(record.totalLatencyMs).toBe(3200);
    expect(record.tools.totalCalls).toBe(10);
    expect(record.tools.totalSuccess).toBe(8);
    expect(record.tools.totalFail).toBe(2);
    expect(record.files.linesAdded).toBe(50);
    expect(record.files.linesRemoved).toBe(10);
  });

  // 【補足】スキル（skills）の利用統計がそのままレコードにコピーされること。
  it('copies SessionMetrics.skills into the persisted record', () => {
    const skills = {
      totalCalls: 3,
      totalSuccess: 3,
      totalFail: 0,
      byName: {
        qreview: { count: 2, success: 2, fail: 0 },
        simplify: { count: 1, success: 1, fail: 0 },
      },
    };
    // A clone, so the expectation cannot share a reference with the input.
    // 複製（clone）を渡すことで、期待値が入力と同じ参照を共有しないようにする。
    // 【補足】structuredClone は Node.js 組み込みのディープコピー。同一参照だと実装が入力をそのまま返しても toEqual が通ってしまうため。
    const metrics = makeMetrics({ skills: structuredClone(skills) });
    const record = toRecord('s', '/p', 0, 1000, metrics);
    expect(record.skills).toEqual(skills);
  });

  // 【補足】スキル情報がないメトリクスからは skills フィールド自体を作らないこと（古いレコードとの互換を保つ）。
  it('omits skills when SessionMetrics has none', () => {
    const record = toRecord('s', '/p', 0, 1000, makeMetrics());
    expect(record.skills).toBeUndefined();
  });

  // 【補足】成功したリクエストの実行 ID（execution_id）を、失敗分とは別の配列に保存すること。
  // 後段の重複排除で「同じ API 呼び出しを二重に数えない」ための識別子として使われる。
  // UiTelemetryService に api_response（成功）と api_error（失敗）のイベントを流し、
  // requestExecutionIds は両方、successfulRequestExecutionIds は成功分だけになることを確かめる。
  it('persists successful request identities separately from failures', () => {
    const telemetry = new UiTelemetryService();
    telemetry.addEvent({
      'event.name': 'qwen-code.api_response',
      execution_id: 'successful-call',
      model: 'qwen-max',
      duration_ms: 10,
      input_token_count: 100,
      output_token_count: 0,
      cached_content_token_count: 0,
      thoughts_token_count: 0,
      total_token_count: 100,
    } as UiEvent);
    telemetry.addEvent({
      'event.name': 'qwen-code.api_error',
      execution_id: 'failed-call',
      model: 'qwen-max',
      duration_ms: 20,
      error_message: 'failed',
    } as UiEvent);

    const record = toRecord('s', '/p', 0, 1000, telemetry.getLiveMetrics());

    expect(record.requestExecutionIds).toEqual([
      'failed-call',
      'successful-call',
    ]);
    expect(record.successfulRequestExecutionIds).toEqual(['successful-call']);
    expect(record.models['qwen-max']).toMatchObject({ requests: 2, errors: 1 });
  });
});

// 【補足】aggregateUsage テスト用の UsageSummaryRecord（永続化レコード）を作るヘルパー。overrides で一部を上書きできる。
function makeRecord(
  overrides?: Partial<UsageSummaryRecord>,
): UsageSummaryRecord {
  return {
    version: 1,
    sessionId: 'sess-1',
    timestamp: Date.now(),
    startTime: Date.now() - 60000,
    project: '/my/project',
    durationMs: 60000,
    totalLatencyMs: 2000,
    models: {
      'qwen-max': {
        requests: 3,
        inputTokens: 1000,
        outputTokens: 500,
        cachedTokens: 100,
        thoughtsTokens: 50,
        totalTokens: 1550,
      },
    },
    tools: {
      totalCalls: 5,
      totalSuccess: 4,
      totalFail: 1,
      byName: {
        edit: { count: 3, success: 2, fail: 1, totalDurationMs: 1500 },
        bash: { count: 2, success: 2, fail: 0, totalDurationMs: 800 },
      },
    },
    files: {
      linesAdded: 20,
      linesRemoved: 5,
    },
    ...overrides,
  };
}

/** A per-model usage entry with no cached tokens. （キャッシュトークンが 0 のモデル別利用量エントリを作るヘルパー） */
const modelUsage = (
  requests: number,
  inputTokens: number,
  outputTokens: number,
  totalTokens: number,
  thoughtsTokens = 0,
) => ({
  requests,
  inputTokens,
  outputTokens,
  cachedTokens: 0,
  thoughtsTokens,
  totalTokens,
});

// 【補足】集計レポートの全モデルの totalTokens 合計を返すヘルパー。
// `ReturnType<typeof aggregateUsage>` は「関数の戻り値の型」を取り出す TypeScript の型演算。
const totalTokensOf = (report: ReturnType<typeof aggregateUsage>) =>
  Object.values(report.models).reduce((sum, m) => sum + m.totalTokens, 0);

// 【補足】aggregateUsage: 永続化レコードの配列を、指定期間（ここでは 'all'）について 1 つのレポートに集計する関数。
// /stats 画面やダッシュボードに表示される合計値の正しさ、および古い形式のレコード（新フィールドなし）への後方互換を検証する。
describe('aggregateUsage', () => {
  it('accumulates totalLatencyMs from records', () => {
    const records = [
      makeRecord({ totalLatencyMs: 2000 }),
      makeRecord({ totalLatencyMs: 3000 }),
    ];

    const report = aggregateUsage(records, 'all');

    expect(report.totalLatencyMs).toBe(5000);
  });

  // 【補足】totalLatencyMs を持たない古いレコードは 0 として扱い、NaN にならないこと（後方互換）。
  it('handles records without totalLatencyMs (backward compat)', () => {
    const r1 = makeRecord({ totalLatencyMs: 1500 });
    const r2 = makeRecord({ totalLatencyMs: undefined });

    const report = aggregateUsage([r1, r2], 'all');

    expect(report.totalLatencyMs).toBe(1500);
  });

  // 【補足】総リクエスト数は全レコード・全モデルの requests の合計になること。
  it('accumulates totalRequests by summing model requests', () => {
    const records = [
      makeRecord({
        models: {
          'qwen-max': modelUsage(3, 100, 50, 150),
          'qwen-turbo': modelUsage(2, 80, 40, 120),
        },
      }),
      makeRecord({ models: { 'qwen-max': modelUsage(4, 200, 100, 300) } }),
    ];

    const report = aggregateUsage(records, 'all');

    // 【補足】3 + 2 + 4 = 9 の計算。
    // 3 + 2 + 4 = 9
    expect(report.totalRequests).toBe(9);
  });

  // 【補足】ツール別ランキング（topTools）に、同名ツールの実行時間を合算した totalDurationMs が入ること。
  it('includes totalDurationMs in topTools', () => {
    const records = [
      makeRecord(), // default tools: edit 1500 ms, bash 800 ms （既定のツール: edit 1500 ms、bash 800 ms）
      makeRecord({
        tools: {
          totalCalls: 3,
          totalSuccess: 3,
          totalFail: 0,
          byName: {
            edit: { count: 2, success: 2, fail: 0, totalDurationMs: 1000 },
            grep: { count: 1, success: 1, fail: 0, totalDurationMs: 200 },
          },
        },
      }),
    ];

    const report = aggregateUsage(records, 'all');

    // edit: 1500 + 1000
    // edit: 1500 + 1000（2 レコード分の合算）
    for (const [name, ms] of [
      ['edit', 2500],
      ['bash', 800],
      ['grep', 200],
    ] as const) {
      const tool = report.tools.topTools.find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect(tool!.totalDurationMs).toBe(ms);
    }
  });

  // 【補足】totalDurationMs のない古いツール集計は 0 として扱うこと（後方互換）。
  it('handles tools without totalDurationMs (backward compat)', () => {
    const records = [
      makeRecord({
        tools: {
          totalCalls: 2,
          totalSuccess: 2,
          totalFail: 0,
          byName: {
            edit: { count: 2, success: 2, fail: 0 },
          },
        },
      }),
    ];

    const report = aggregateUsage(records, 'all');

    const editTool = report.tools.topTools.find((t) => t.name === 'edit');
    expect(editTool).toBeDefined();
    expect(editTool!.totalDurationMs).toBe(0);
  });

  // 【補足】レコードが 0 件でも新しいフィールドが undefined ではなく 0 / 空配列になること。
  it('returns zero for all new fields when no records match', () => {
    const report = aggregateUsage([], 'all');

    expect(report.totalLatencyMs).toBe(0);
    expect(report.totalRequests).toBe(0);
    expect(report.tools.topTools).toEqual([]);
  });
});

/** Points QWEN_HOME at a fresh temp dir for each case; returns its getter. （各テストケースごとに QWEN_HOME を新しい一時ディレクトリへ向け、そのパスを返すゲッターを返す） */
// 【補足】QWEN_HOME は Storage（packages/core/src/config/storage.ts）が ~/.qwen の代わりに参照する環境変数。
// describe ブロック内で呼ぶと beforeEach/afterEach が登録され、テストごとに独立した ~/.qwen 相当を用意・削除する。
// これにより本物の ~/.qwen/usage_record.jsonl を汚さず、テスト間の状態の持ち越しも防ぐ。
// 戻り値を関数（ゲッター）にしているのは、tmpHome が beforeEach の実行時に初めて決まるため。
function useTempQwenHome(prefix: string) {
  let tmpHome: string;
  let originalQwenHome: string | undefined;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    originalQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = path.join(tmpHome, '.qwen');
    fs.mkdirSync(process.env['QWEN_HOME'], { recursive: true });
  });

  afterEach(() => {
    if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = originalQwenHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  return () => tmpHome;
}

// 【補足】usagePath: テスト中の usage_record.jsonl のパス。usageLines: その中身を 1 行 = 1 レコードの配列で返す。
const usagePath = () =>
  path.join(process.env['QWEN_HOME']!, 'usage_record.jsonl');
const usageLines = () =>
  fs.readFileSync(usagePath(), 'utf8').trim().split('\n');

// Writes $QWEN_HOME/projects/<project>/chats/<sessionId>.jsonl: a user turn
// at 00:00 of `day`, an api_response telemetry event worth `tokens` at 00:01
// (when given), and an assistant turn at 00:02 (when `assistant`).
//
// 日本語
// $QWEN_HOME/projects/<project>/chats/<sessionId>.jsonl（セッションのトランスクリプト）を書き出す:
// `day` の 00:00 にユーザー発話、（tokens 指定時）00:01 に `tokens` 分の api_response テレメトリイベント、
// （assistant 指定時）00:02 にアシスタント応答を置く。
// 【補足】ui_telemetry サブタイプの system レコードは、デーモン / Web Shell セッションの利用量を
// 後から再構築（rebuild / replay）するための元データ。トークンは入力 60%・出力 30%・思考 10% に配分する。
function writeTranscript(
  project: string,
  sessionId: string,
  opts: {
    cwd: string;
    day: string;
    durationMs: number;
    tokens?: number;
    assistant?: boolean;
    executionId?: string;
  },
): string {
  const dir = path.join(
    process.env['QWEN_HOME']!,
    'projects',
    project,
    'chats',
  );
  fs.mkdirSync(dir, { recursive: true });
  const at = (minute: number) => `${opts.day}T00:0${minute}:00.000Z`;
  const base = { sessionId, cwd: opts.cwd };
  const { tokens } = opts;
  const records: unknown[] = [
    {
      ...base,
      uuid: 'u1',
      parentUuid: null,
      timestamp: at(0),
      type: 'user',
      message: { role: 'user', content: 'hi' },
    },
  ];
  if (tokens !== undefined) {
    records.push({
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
          ...(opts.executionId ? { execution_id: opts.executionId } : {}),
          duration_ms: opts.durationMs,
          input_token_count: tokens * 0.6,
          output_token_count: tokens * 0.3,
          cached_content_token_count: 0,
          thoughts_token_count: tokens * 0.1,
          total_token_count: tokens,
          prompt_id: 'p1',
        },
      },
    });
  }
  if (opts.assistant) {
    records.push({
      ...base,
      uuid: 'u3',
      parentUuid: 'u2',
      timestamp: at(2),
      type: 'assistant',
      message: { role: 'assistant', content: 'ok' },
    });
  }
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(
    filePath,
    records.map((r) => JSON.stringify(r)).join('\n') + '\n',
  );
  return filePath;
}

// 【補足】SessionService が実際に使うトランスクリプトのパス（cwd から算出されるプロジェクトディレクトリ名）に
// 合わせて writeTranscript を呼ぶラッパー。本番と同じパス規則でファイルを置くために使う。
// `Omit<型, 'cwd'>` は指定キーを除いた型を作る TypeScript のユーティリティ型。
function writeSessionTranscript(
  cwd: string,
  sessionId: string,
  opts: Omit<Parameters<typeof writeTranscript>[2], 'cwd'>,
): string {
  const filePath = new SessionService(cwd, {
    runtimeBaseDir: process.env['QWEN_HOME']!,
  }).getSessionTranscriptPath(sessionId);
  return writeTranscript(
    path.basename(path.dirname(path.dirname(filePath))),
    sessionId,
    { ...opts, cwd },
  );
}

// 【補足】既存のトランスクリプトに api_response（成功した API 応答）のテレメトリ行を 1 行追記するヘルパー。
// executionId はリクエスト単位の識別子で、重複排除のキーとして使われる。戻り値は追記したイベント
// （UiTelemetryService に同じイベントを流して「ライブ側」の数値と比較するためなどに使う）。
function appendNativeResponse(
  filePath: string,
  sessionId: string,
  timestamp: string,
  executionId: string | undefined,
  tokens = 500,
): UiEvent {
  const event = {
    'event.name': 'qwen-code.api_response',
    'event.timestamp': timestamp,
    response_id: executionId,
    execution_id: executionId,
    model: 'qwen-max',
    duration_ms: 700,
    input_token_count: tokens * 0.6,
    output_token_count: tokens * 0.3,
    cached_content_token_count: 0,
    thoughts_token_count: tokens * 0.1,
    total_token_count: tokens,
    prompt_id: executionId,
  } as UiEvent;
  fs.appendFileSync(
    filePath,
    JSON.stringify({
      sessionId,
      cwd: '/repro/project',
      uuid: executionId,
      parentUuid: 'u3',
      timestamp,
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: { uiEvent: event },
    }) + '\n',
  );
  return event;
}

// 【補足】既存のトランスクリプトに tool_call（edit ツール呼び出し）のテレメトリ行を追記するヘルパー。
// metadata の model_added_lines / model_removed_lines が「変更行数」の集計元になる。
// outerTimestamp でレコード外側の timestamp とイベント内の event.timestamp をずらせるのは、
// どちらの時刻で期間判定するかを検証するため。
function appendNativeToolCall(
  filePath: string,
  sessionId: string,
  timestamp: string,
  linesAdded: number,
  linesRemoved: number,
  outerTimestamp = timestamp,
): void {
  fs.appendFileSync(
    filePath,
    `${JSON.stringify({
      sessionId,
      cwd: '/repro/project',
      timestamp: outerTimestamp,
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.tool_call',
          'event.timestamp': timestamp,
          call_id: `tool-${timestamp}`,
          function_name: 'edit',
          function_args: { file_path: '/repro/project/demo.ts' },
          duration_ms: 20,
          success: true,
          metadata: {
            model_added_lines: linesAdded,
            model_removed_lines: linesRemoved,
          },
        },
      },
    })}\n`,
  );
}

// Regression coverage for issue #4994: opening /stats during the first-ever
// turn followed by /clear or process exit used to write the same sessionId
// twice into usage_record.jsonl, permanently inflating every aggregate 2x.
//
// 日本語
// issue #4994 の回帰テスト: 初めてのターン中に /stats を開き、その後 /clear またはプロセス終了をすると、
// 同じ sessionId が usage_record.jsonl に 2 回書かれ、すべての集計値が恒久的に 2 倍になっていた。
// 【補足】原因は「/stats を開いたときのトランスクリプトからの再構築結果の書き込み」と
// 「セッション終了時の persistSessionUsage による書き込み」の両方が同じセッションを記録したこと。
// この describe はそれ以降に追加された多数の重複排除ルール（実行 ID・出自（provenance）・時間窓など）の
// テストもまとめて含む、このファイルで最大のブロック。
describe('loadUsageHistory + persistSessionUsage (issue #4994 regression)', () => {
  // 【補足】useTempQwenHome により、各 it ごとに空の一時 ~/.qwen が用意される。
  // debugMock はテストごとにリセットし、特定のデバッグログが出たかを個別に検証できるようにする。
  useTempQwenHome('qwen-usage-history-');
  beforeEach(() => {
    debugMock.mockClear();
  });

  // 【補足】repro-project 用のトランスクリプト（2026-06-11 の 1 ターン + 指定トークンの API 応答）を置くヘルパー。
  // 「/stats を開いたときにトランスクリプトから再構築される」セッションを模擬する。
  const plantChatJsonl = (sessionId: string, tokens: number) =>
    writeTranscript('repro-project', sessionId, {
      cwd: '/repro/project',
      day: '2026-06-11',
      durationMs: 1200,
      tokens,
      assistant: true,
    });

  // What /clear or process exit writes for the planted 1600-token session.
  // /clear またはプロセス終了時に、上で仕込んだ 1600 トークンのセッションについて書き込まれる内容。
  // 【補足】本番では packages/cli/src/utils/usage-persistence.ts がセッション終了時に persistSessionUsage を呼ぶ。
  const persistLive = (sessionId: string, tokens = 1600) =>
    persistSessionUsage({
      sessionId,
      startTime: new Date('2026-06-11T00:00:00Z'),
      endTime: new Date('2026-06-11T00:02:00Z'),
      project: '/repro/project',
      metrics: {
        models: {
          'qwen-max': modelMetrics(
            [1, 0, 1200],
            [tokens * 0.6, tokens * 0.3, tokens, 0, tokens * 0.1],
          ),
        },
        tools: {
          totalCalls: 0,
          totalSuccess: 0,
          totalFail: 0,
          totalDurationMs: 0,
          totalDecisions: decisions(0, 0, 0, 0),
          byName: {},
        },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
      },
    });

  // 【補足】読み込み側の防御: 修正前のバグで既に重複行が入ったファイルでも、同じ sessionId は 1 件にまとめる（後勝ち）。
  it('read-side: dedups duplicate sessionId records already on disk (last-wins)', async () => {
    // A usage_record.jsonl already corrupted by the pre-fix bug.
    // 修正前のバグで既に壊れてしまった usage_record.jsonl を再現する。
    seedPersisted([
      persistedRec('sess-dup-1', 1000, true),
      persistedRec('sess-dup-1', 1600, true),
    ]);

    const records = await loadUsageHistory();

    expect(records).toHaveLength(1);
    // Last-wins: the second record (1600 tokens) survives.
    // 後勝ち（last-wins）: 2 番目のレコード（1600 トークン）が残る。
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(1600);

    const report = aggregateUsage(records, 'all');
    expect(report.sessionCount).toBe(1);
  });

  // 【補足】書き込み側の修正: /stats を開いたとき、実行中セッション（skipSessionInRebuild として sessionId を渡す）は
  // 再構築結果を表示には使っても usage_record.jsonl には書かないこと。書くと終了時の書き込みと二重になる。
  it('write-side: rebuildFromSessionJsonl skips the in-progress session when skipSessionInRebuild is passed', async () => {
    const sessionId = 'sess-in-progress';
    plantChatJsonl(sessionId, 1600);

    // First /stats open during the live session.
    // ライブセッション中に初めて /stats を開く。
    const first = await loadUsageHistory(sessionId);
    expect(first).toHaveLength(1);
    // Critically: the file must NOT contain the in-progress session.
    // 重要: ファイルには実行中のセッションが含まれていてはならない。
    expect(fs.existsSync(usagePath())).toBe(false);

    // /clear or process exit writes the authoritative record exactly once.
    // /clear またはプロセス終了で、正式な（authoritative）レコードがちょうど 1 回書かれる。
    persistLive(sessionId);
    expect(usageLines()).toHaveLength(1);

    // Subsequent /stats open after session end aggregates exactly one record.
    // セッション終了後に再度 /stats を開くと、ちょうど 1 レコードとして集計される。
    const second = await loadUsageHistory();
    expect(second).toHaveLength(1);
    const report = aggregateUsage(second, 'all');
    expect(report.sessionCount).toBe(1);
    expect(totalTokensOf(report)).toBe(1600);
  });

  // 【補足】persistRebuild: false（読み取り専用モード）では再構築しても usage_record.jsonl を書かないこと。
  it('read-only: persistRebuild:false rebuilds without writing usage_record.jsonl', async () => {
    const sessionId = 'sess-readonly';
    plantChatJsonl(sessionId, 1600);

    // The daemon dashboard loads read-only: it rebuilds + returns data but must
    // not write to ~/.qwen on a GET.
    // デーモンのダッシュボードは読み取り専用で読み込む: 再構築してデータは返すが、
    // GET リクエストで ~/.qwen に書き込んではならない。
    const records = await loadUsageHistory(undefined, {
      persistRebuild: false,
    });
    expect(records).toHaveLength(1);
    expect(records[0]!.sessionId).toBe(sessionId);
    expect(fs.existsSync(usagePath())).toBe(false);

    // The default (persisting) load still migrates the rebuilt records to disk.
    // 既定（永続化あり）の読み込みでは、再構築したレコードを従来どおりディスクへ移行（書き込み）する。
    await loadUsageHistory();
    expect(fs.existsSync(usagePath())).toBe(true);
  });

  // 【補足】chats ディレクトリにある `<id>.ledger.jsonl`（プロンプト台帳のサイドカーファイル）を
  // トランスクリプトとして数えないこと。数えると存在しないセッションが 1 件増えてしまう。
  it('rebuild excludes the prompt ledger sidecar from transcript enumeration', async () => {
    plantChatJsonl('sess-real', 1600);
    // The ledger sidecar shares the chats dir and ends in `.jsonl`; a
    // summarizable transcript renamed to the sidecar name would surface as a
    // second session if it were ingested.
    // 台帳のサイドカーは chats ディレクトリを共有し、拡張子も `.jsonl` で終わる。要約可能なトランスクリプトを
    // サイドカー名にリネームしたものが取り込まれると、2 つ目のセッションとして現れてしまう。
    fs.renameSync(
      plantChatJsonl('sess-ghost', 800),
      planted('sess-real.ledger'),
    );

    const records = await loadUsageHistory(undefined, {
      persistRebuild: false,
    });
    expect(records).toHaveLength(1);
    expect(records[0]!.sessionId).toBe('sess-real');
  });

  // 【補足】issue #4994 の再現手順そのもの（/stats → /clear → /stats）を通しで実行し、セッション数 1・トークン 1600 を確認する E2E 的テスト。
  it('end-to-end: /stats during first turn + /clear must not 2x the session', async () => {
    const sessionId = 'sess-e2e';
    plantChatJsonl(sessionId, 1600);

    // Step 1: open /stats (first time) during the live session.
    // 手順 1: ライブセッション中に（初めて）/stats を開く。
    await loadUsageHistory(sessionId);

    // Step 2: /clear or exit.
    // 手順 2: /clear または終了。
    persistLive(sessionId);

    // Step 3: re-open /stats.
    // 手順 3: /stats を再度開く。
    const records = await loadUsageHistory();
    const report = aggregateUsage(records, 'all');

    expect(report.sessionCount).toBe(1);
    expect(totalTokensOf(report)).toBe(1600);
  });

  // loadUsageHistoryWithLive: the daemon usage-dashboard loader. Unlike
  // loadUsageHistory (persisted file verbatim when non-empty), it unions the
  // persisted history with a replay of recent transcripts so daemon / Web Shell
  // and in-progress sessions — which only the TUI /clear path ever persists —
  // are counted. See issue: Web Shell "today" undercounted ~20x.
  //
  // 日本語
  // loadUsageHistoryWithLive: デーモンの利用量ダッシュボード用ローダー。loadUsageHistory
  // （永続化ファイルが空でなければその内容をそのまま使う）と違い、永続化済みの履歴と直近のトランスクリプトの
  // 再生結果を結合（union）する。これにより、TUI の /clear 経路でしか永続化されないデーモン / Web Shell の
  // セッションや実行中のセッションも数えられる。関連 issue: Web Shell の「today」が約 20 分の 1 に過少計上されていた。
  // 【補足】以下は、この describe 内で共有するヘルパー関数群:
  //   planted: repro-project のトランスクリプトのパス / seedPersisted: usage_record.jsonl を指定レコードで初期化
  //   persistedRec: 永続化済みレコードを作る / ageTranscript: トランスクリプトの mtime を 100 日前にする
  function planted(sessionId: string): string {
    return path.join(
      process.env['QWEN_HOME']!,
      'projects',
      'repro-project',
      'chats',
      `${sessionId}.jsonl`,
    );
  }
  function seedPersisted(records: UsageSummaryRecord[]) {
    fs.writeFileSync(
      usagePath(),
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
  }
  // `split` spreads the tokens 60/30/10 over input/output/thoughts instead of
  // all to input.
  // `split` を指定すると、トークンをすべて入力に入れる代わりに入力/出力/思考へ 60/30/10 で配分する。
  function persistedRec(sessionId: string, totalTokens: number, split = false) {
    const [input, output, thoughts] = split
      ? [totalTokens * 0.6, totalTokens * 0.3, totalTokens * 0.1]
      : [totalTokens, 0, 0];
    return {
      version: 1 as const,
      sessionId,
      timestamp: Date.now(),
      startTime: Date.now() - 60000,
      project: '/p',
      durationMs: 60000,
      totalLatencyMs: 1200,
      models: {
        'qwen-max': modelUsage(1, input, output, totalTokens, thoughts),
      },
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      files: { linesAdded: 0, linesRemoved: 0 },
    };
  }
  /** Ages a planted transcript well past the default trailing window. （仕込んだトランスクリプトの更新時刻を、既定の直近窓（trailing window）よりずっと古くする） */
  // 【補足】fs.utimesSync で mtime（更新時刻、秒単位）を書き換える。再生対象はファイルの mtime で絞り込まれるため、
  // 「窓の外の古いトランスクリプト」を作るのに使う。
  function ageTranscript(sessionId: string) {
    const stale = Date.now() - 100 * 24 * 60 * 60 * 1000;
    fs.utimesSync(planted(sessionId), stale / 1000, stale / 1000);
  }

  // 【補足】ダッシュボード用ローダーが、永続化済みレコードと「一度も永続化されていない」デーモンセッションの両方を返すこと。
  // また読み取り専用なので usage_record.jsonl は変わらないこと。
  it('withLive: unions a never-persisted (daemon) session with the persisted history', async () => {
    // Persisted: a finalized TUI session. Transcript-only: a daemon / Web Shell
    // session that /clear never wrote to usage_record.jsonl.
    // 永続化済み: 終了済みの TUI セッション。トランスクリプトのみ: /clear が一度も usage_record.jsonl に
    // 書かなかったデーモン / Web Shell のセッション。
    seedPersisted([persistedRec('sess-persisted', 1000)]);
    plantChatJsonl('sess-daemon', 1600);

    const merged = await loadUsageHistoryWithLive();
    const ids = merged.map((r) => r.sessionId).sort();
    expect(ids).toEqual(['sess-daemon', 'sess-persisted']);

    // 1000 persisted + 1600 replayed from the daemon transcript.
    // 永続化分 1000 + デーモンのトランスクリプトから再生した 1600。
    expect(totalTokensOf(aggregateUsage(merged, 'all'))).toBe(2600);

    // Read-only: the persisted file must still hold only the original record.
    // 読み取り専用: 永続化ファイルは元のレコードだけを保持していなければならない。
    expect(usageLines()).toHaveLength(1);
  });

  // 【補足】同じセッションが永続化レコードとトランスクリプトの両方にある場合、二重計上せず永続化側（1000）を採用すること。
  it('withLive: a persisted session with a live transcript is not double-counted (persisted wins)', async () => {
    // Same project and sessionId in both sources must keep the persisted value.
    // 同じプロジェクト・同じ sessionId が両方のソースにあるなら、永続化された値を残さなければならない。
    seedPersisted([
      { ...persistedRec('sess-both', 1000), project: '/repro/project' },
    ]);
    plantChatJsonl('sess-both', 1600);

    const merged = await loadUsageHistoryWithLive();
    expect(merged).toHaveLength(1);
    expect(merged[0]!.sessionId).toBe('sess-both');
    expect(merged[0]!.models['qwen-max']!.totalTokens).toBe(1000);
  });

  // 【補足】実行単位（runScoped）レコードが、トランスクリプトの期間と重ならない後の実行だけを表す場合、
  // それ以前のトランスクリプト分（再構築レコード）も捨てずに両方数えること（1000 + 200）。
  it('withLive: preserves a prior transcript beside a disjoint run-scoped record', async () => {
    const sessionId = 'sess-transcript-and-later-run';
    plantChatJsonl(sessionId, 1000);
    const runStart = Date.parse('2026-06-11T01:00:00Z');
    seedPersisted([runRec(sessionId, 200, runStart, runStart + 60_000)]);

    const merged = await loadUsageHistoryWithLive({ sinceMs: 0 });

    expect(merged.some((r) => r.transcriptRebuild === true)).toBe(true);
    expect(merged).toHaveLength(2);
    expect(totalTokensOf(aggregateUsage(merged, 'all'))).toBe(1200);
  });

  // 【補足】既知プロジェクトの runScoped レコードがあっても、別プロジェクトにある未永続化のデーモンセッションを
  // 見落とさずに探索（discover）すること。結果は 3 レコード・合計 1700 トークン。
  it('discovers never-persisted daemon usage beyond a known run project', async () => {
    const knownSession = 'known-project-session';
    const daemonSession = 'other-project-daemon';
    const knownProject = '/a/project';
    const service = new SessionService(knownProject, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    });
    const knownTranscript = service.getSessionTranscriptPath(knownSession);
    writeTranscript(
      path.basename(path.dirname(path.dirname(knownTranscript))),
      knownSession,
      {
        cwd: knownProject,
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 1000,
        assistant: true,
      },
    );
    writeTranscript('other-daemon-project', daemonSession, {
      cwd: '/other/project',
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 500,
      assistant: true,
    });
    const runStart = Date.parse('2026-06-12T00:00:00Z');
    seedPersisted([
      {
        ...runRec(knownSession, 200, runStart, runStart + 60_000),
        project: knownProject,
      },
    ]);

    const records = await loadUsageHistoryWithLive({ sinceMs: 0 });
    const report = aggregateUsage(records, 'all');

    expect(report.sessionCount).toBe(3);
    expect(totalTokensOf(report)).toBe(1700);
    expect(
      records.some(
        (record) =>
          record.sessionId === daemonSession && record.transcriptRebuild,
      ),
    ).toBe(true);
    expect(usageLines()).toHaveLength(1);
  });

  // 【補足】loadUsageHistory（/stats 用）は、runScoped レコードを持つ既知セッションのトランスクリプトだけを
  // 再構築し、他の未永続化セッション（ここでは 777 トークン分）を勝手に探索しないこと。
  it('loadUsageHistory: rebuilds only known run-scoped transcripts without discovering other sessions', async () => {
    const sessionId = 'sess-known-run-history';
    plantChatJsonl(sessionId, 1000);
    plantChatJsonl('sess-never-persisted', 777);
    const runStart = Date.parse('2026-06-11T01:00:00Z');
    seedPersisted([runRec(sessionId, 200, runStart, runStart + 60_000)]);

    const records = await loadUsageHistory();

    expect(records).toHaveLength(2);
    expect(records.every((r) => r.sessionId === sessionId)).toBe(true);
    expect(records.some((r) => r.transcriptRebuild === true)).toBe(true);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(1200);
    // A boundary-limited supplement is in-memory, not another authoritative
    // full-session snapshot to append on disk.
    // 境界で制限された補完分（supplement）はメモリ上のものであり、ディスクに追記すべき
    // もう 1 つの正式な「セッション全体のスナップショット」ではない。
    expect(usageLines()).toHaveLength(1);
  });

  // 【補足】レコードの project パスから SessionService で算出した「検証済みのトランスクリプトパス」を直接開き、
  // projects ディレクトリ全体の列挙（readdirSync）をしないこと。2 回読んでもファイルを開くのは 1 回（キャッシュが効く）であることも確認する。
  // 【補足】vi.spyOn は本物の関数を呼びつつ呼び出しを記録するスパイ。finally で mockRestore して他テストへ影響させない。
  it('uses verified project paths for scoped reads without discovering other sessions', async () => {
    const sessionId = 'known-project-run';
    const project = process.cwd();
    const service = new SessionService(project, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    });
    const filePath = service.getSessionTranscriptPath(sessionId);
    writeTranscript(
      path.basename(path.dirname(path.dirname(filePath))),
      sessionId,
      {
        cwd: project,
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 1000,
        assistant: true,
      },
    );
    expect(fs.existsSync(filePath)).toBe(true);
    const start = Date.parse('2026-06-12T00:00:00Z');
    seedPersisted([
      { ...runRec(sessionId, 200, start, start + 60_000), project },
    ]);
    const projectsDir = path.join(process.env['QWEN_HOME']!, 'projects');
    const directorySpy = vi.spyOn(fs, 'readdirSync');
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      for (let i = 0; i < 2; i++) {
        const records = await loadUsageHistory();
        expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(1200);
      }
      expect(
        openSpy.mock.calls.filter(([openedPath]) => openedPath === filePath),
      ).toHaveLength(1);
      expect(directorySpy).not.toHaveBeenCalledWith(projectsDir);
      // A different caller root does not disqualify durable metadata paths.
      // 呼び出し側のルート（projectRoot）が違っても、永続化されたメタデータ由来のパスは無効にならない。
      const mismatch = await loadUsageHistory(undefined, {
        projectRoot: path.join(project, 'another-workspace'),
      });
      expect(totalTokensOf(aggregateUsage(mismatch, 'all'))).toBe(1200);
      expect(
        openSpy.mock.calls.filter(([openedPath]) => openedPath === filePath),
      ).toHaveLength(1);
      expect(directorySpy).not.toHaveBeenCalledWith(projectsDir);
    } finally {
      directorySpy.mockRestore();
      openSpy.mockRestore();
    }
    expect(usageLines()).toHaveLength(1);
  });

  // 【補足】複数プロジェクトの runScoped レコードがある場合も、各プロジェクトの検証済みパスをすべて使い、
  // 一覧にないプロジェクト（unlisted）のトランスクリプトは読まないこと。
  it('uses every verified project path for multi-project scoped reads', async () => {
    const start = Date.parse('2026-06-12T00:00:00Z');
    const fixtures = [
      { sessionId: 'scope-alpha', project: '/alpha/project', tokens: 600 },
      { sessionId: 'scope-beta', project: '/beta/project', tokens: 900 },
    ].map(({ sessionId, project, tokens }) => {
      const filePath = new SessionService(project, {
        runtimeBaseDir: process.env['QWEN_HOME']!,
      }).getSessionTranscriptPath(sessionId);
      writeTranscript(
        path.basename(path.dirname(path.dirname(filePath))),
        sessionId,
        {
          cwd: project,
          day: '2026-06-11',
          durationMs: 1200,
          tokens,
          assistant: true,
        },
      );
      return {
        filePath,
        record: {
          ...runRec(sessionId, tokens, start, start + 60_000),
          project,
        },
      };
    });
    writeTranscript('unlisted-project', 'unlisted-session', {
      cwd: '/unlisted/project',
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 700,
    });
    seedPersisted(fixtures.map(({ record }) => record));
    const projectsDir = path.join(process.env['QWEN_HOME']!, 'projects');
    const directorySpy = vi.spyOn(fs, 'readdirSync');
    const openSpy = vi.spyOn(fs.promises, 'open');
    const selectedPaths = new Set(fixtures.map(({ filePath }) => filePath));
    try {
      for (let i = 0; i < 2; i++) {
        const records = await loadUsageHistory();
        expect(records.map(({ sessionId }) => sessionId).sort()).toEqual([
          'scope-alpha',
          'scope-alpha',
          'scope-beta',
          'scope-beta',
        ]);
        expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(3000);
      }
      expect(
        openSpy.mock.calls.filter(([openedPath]) =>
          selectedPaths.has(String(openedPath)),
        ),
      ).toHaveLength(2);
      expect(directorySpy).not.toHaveBeenCalledWith(projectsDir);
    } finally {
      directorySpy.mockRestore();
      openSpy.mockRestore();
    }
    expect(usageLines()).toHaveLength(2);
  });

  // 【補足】loadUsageHistory に実行中 sessionId を渡した場合、検証済みパスにないその「未マップの」セッションも
  // 探索で見つけて含めること（この場合は projects ディレクトリの列挙が必要になる）。一覧にない別セッションは含めない。
  it('discovers an unmapped session beside a verified project path', async () => {
    const start = Date.parse('2026-06-12T00:00:00Z');
    const resolvedProject = '/resolved/project';
    const unmappedProject = '/unmapped/project';
    const resolvedId = 'resolved-session';
    const unmappedId = 'unmapped-session';
    const resolvedFile = new SessionService(resolvedProject, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(resolvedId);
    const unmappedFile = new SessionService(unmappedProject, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(unmappedId);
    writeTranscript(
      path.basename(path.dirname(path.dirname(resolvedFile))),
      resolvedId,
      {
        cwd: resolvedProject,
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 600,
        assistant: true,
      },
    );
    writeTranscript(
      path.basename(path.dirname(path.dirname(unmappedFile))),
      unmappedId,
      {
        cwd: unmappedProject,
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 900,
        assistant: true,
      },
    );
    writeTranscript('unlisted-project', 'unlisted-session', {
      cwd: '/unlisted/project',
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 700,
    });
    seedPersisted([
      {
        ...runRec(resolvedId, 600, start, start + 60_000),
        project: resolvedProject,
      },
    ]);
    const projectsDir = path.join(process.env['QWEN_HOME']!, 'projects');
    const directorySpy = vi.spyOn(fs, 'readdirSync');
    const openSpy = vi.spyOn(fs.promises, 'open');
    const selectedPaths = new Set([resolvedFile, unmappedFile]);
    try {
      for (let i = 0; i < 2; i++) {
        const records = await loadUsageHistory(unmappedId);
        expect(records.map(({ sessionId }) => sessionId).sort()).toEqual([
          'resolved-session',
          'resolved-session',
          'unmapped-session',
        ]);
        expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(2100);
      }
      expect(openSpy).toHaveBeenCalledWith(resolvedFile, expect.anything());
      expect(openSpy).toHaveBeenCalledWith(unmappedFile, expect.anything());
      expect(
        openSpy.mock.calls.filter(([openedPath]) =>
          selectedPaths.has(String(openedPath)),
        ),
      ).toHaveLength(2);
      expect(directorySpy).toHaveBeenCalledWith(projectsDir);
    } finally {
      directorySpy.mockRestore();
      openSpy.mockRestore();
    }
    expect(usageLines()).toHaveLength(1);
  });

  // 【補足】同じ sessionId が複数プロジェクトに存在する（曖昧な）場合、パスを 1 つに決められないので探索に戻り、
  // プロジェクトごとに別レコードとして数えること（1000 + 2000 + 200×2 = 3400）。
  it('retains discovery and distinct project records for ambiguous ids', async () => {
    const sessionId = 'ambiguous-scoped-session';
    const start = Date.parse('2026-06-12T00:00:00Z');
    const records = ['/a/project', '/z/project'].map((project) => {
      const filePath = new SessionService(project, {
        runtimeBaseDir: process.env['QWEN_HOME']!,
      }).getSessionTranscriptPath(sessionId);
      writeTranscript(
        path.basename(path.dirname(path.dirname(filePath))),
        sessionId,
        {
          cwd: project,
          day: '2026-06-11',
          durationMs: 1200,
          tokens: project === '/a/project' ? 1000 : 2000,
          assistant: true,
        },
      );
      return {
        filePath,
        record: { ...runRec(sessionId, 200, start, start + 60_000), project },
      };
    });
    seedPersisted(records.map(({ record }) => record));
    const projectsDir = path.join(process.env['QWEN_HOME']!, 'projects');
    const directorySpy = vi.spyOn(fs, 'readdirSync');
    try {
      const result = await loadUsageHistory();
      expect(totalTokensOf(aggregateUsage(result, 'all'))).toBe(3400);
      expect(result.find((record) => record.transcriptRebuild)?.project).toBe(
        '/a/project',
      );
      expect(directorySpy).toHaveBeenCalledWith(projectsDir);
    } finally {
      directorySpy.mockRestore();
    }
  });

  // 【補足】同じ sessionId でもプロジェクトが異なれば別セッションとして両方残すこと（project + sessionId がキー）。
  // 【補足】`as const` で配列をタプル（各要素の型が固定された読み取り専用配列）として扱い、分割代入の型を保つ。
  it('withLive preserves equal session ids belonging to distinct projects', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    for (const [project, tokens, executionId] of [
      ['/project/a', 100, 'request-a'],
      ['/project/b', 200, 'request-b'],
    ] as const) {
      const transcript = new SessionService(project, {
        runtimeBaseDir: process.env['QWEN_HOME']!,
      }).getSessionTranscriptPath(sessionId);
      writeTranscript(
        path.basename(path.dirname(path.dirname(transcript))),
        sessionId,
        {
          cwd: project,
          day: '2026-06-11',
          durationMs: 1200,
          tokens,
          executionId,
          assistant: true,
        },
      );
    }

    const records = await loadUsageHistoryWithLive({
      qwenHomeDir: process.env['QWEN_HOME']!,
      persistedRecords: [],
    });

    expect(records.map((record) => record.project).sort()).toEqual([
      '/project/a',
      '/project/b',
    ]);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(300);
  });

  // 【補足】再利用された sessionId で、runScoped レコードが覆う時間窓はプロジェクトごとに判定すること。
  // プロジェクト a の実行窓（00:10〜00:20）の外にある 00:30 の応答は「補完分（transcriptSupplement）」として a に計上される。
  it('withLive scopes replay windows by project for a reused session id', async () => {
    const sessionId = '11111111-1111-4111-8111-111111111111';
    const at = (time: string) => Date.parse(`2026-06-11T${time}:00.000Z`);
    let aTranscript = '';
    for (const project of ['/project/a', '/project/b']) {
      const transcript = new SessionService(project, {
        runtimeBaseDir: process.env['QWEN_HOME']!,
      }).getSessionTranscriptPath(sessionId);
      if (project === '/project/a') aTranscript = transcript;
      writeTranscript(
        path.basename(path.dirname(path.dirname(transcript))),
        sessionId,
        { cwd: project, day: '2026-06-11', durationMs: 1200, assistant: true },
      );
    }
    appendNativeResponse(
      aTranscript,
      sessionId,
      '2026-06-11T00:30:00.000Z',
      'request-a-late',
    );
    seedPersisted([
      {
        ...runRec(sessionId, 100, at('00:10'), at('00:20')),
        project: '/project/a',
      },
      {
        ...runRec(sessionId, 200, at('01:00'), at('02:00')),
        project: '/project/b',
      },
    ]);

    const records = await loadUsageHistoryWithLive({ sinceMs: 0 });

    const supplement = records.find(
      (record) => record.transcriptSupplement === true,
    );
    expect(supplement?.project).toBe('/project/a');
    expect(supplement?.requestExecutionIds).toEqual(['request-a-late']);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(800);
  });

  // 【補足】永続化レコードで既にカバー済みのトランスクリプトは、初回に 1 度だけ開いて検証し、以後は stat（サイズ・更新時刻）
  // だけでキャッシュを再利用すること。追記されたら再度開いて差分を反映する（open 回数 1 → 2）。
  // getTranscriptScope は読み込み結果に付随する「どのトランスクリプトパスを参照したか」のメタデータを返す。
  it('withLive validates covered transcripts once before reusing metadata', async () => {
    const sessionId = 'covered-transcript';
    const project = '/repro/project';
    const filePath = new SessionService(project, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(sessionId);
    writeTranscript(
      path.basename(path.dirname(path.dirname(filePath))),
      sessionId,
      {
        cwd: project,
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 1000,
        assistant: true,
      },
    );
    seedPersisted([
      {
        ...persistedRec(sessionId, 1000),
        project,
        startTime: Date.parse('2026-06-11T00:00:00.000Z'),
        timestamp: Date.parse('2026-06-11T00:02:00.000Z'),
      },
    ]);
    const statSpy = vi.spyOn(fs, 'statSync');
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      const first = await loadUsageHistoryWithLive({ sinceMs: 0 });
      expect(first.map((record) => record.project)).toEqual([project]);
      expect(getTranscriptScope(first)?.root).toBe(process.env['QWEN_HOME']);
      expect(
        getTranscriptScope(first)
          ?.pathsBySessionId.get(sessionId)
          ?.has(filePath),
      ).toBe(true);
      const second = await loadUsageHistoryWithLive({ sinceMs: 0 });
      expect(second).toEqual(first);
      expect(
        getTranscriptScope(second)
          ?.pathsBySessionId.get(sessionId)
          ?.has(filePath),
      ).toBe(true);
      expect(
        statSpy.mock.calls.filter(([path]) => path === filePath),
      ).toHaveLength(2);
      expect(
        openSpy.mock.calls.filter(([path]) => path === filePath),
      ).toHaveLength(1);
      appendNativeResponse(
        filePath,
        sessionId,
        '2026-06-11T00:03:00.000Z',
        'covered-transcript-appended',
        500,
      );
      const third = await loadUsageHistoryWithLive({ sinceMs: 0 });
      expect(totalTokensOf(aggregateUsage(third, 'all'))).toBe(1500);
      expect(
        statSpy.mock.calls.filter(([path]) => path === filePath),
      ).toHaveLength(3);
      expect(
        openSpy.mock.calls.filter(([path]) => path === filePath),
      ).toHaveLength(2);
    } finally {
      statSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  // 【補足】カバー済みトランスクリプトのキャッシュが、繰り返し読み込みで「有効→無効→有効…」と振動せず温まったままであること（open は 1 回）。
  it('keeps covered transcript cache warm across repeated loads without oscillating', async () => {
    const sessionId = 'covered-no-oscillation';
    const project = '/repro/oscillation';
    const filePath = new SessionService(project, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(sessionId);
    writeTranscript(
      path.basename(path.dirname(path.dirname(filePath))),
      sessionId,
      {
        cwd: project,
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 110,
        assistant: true,
      },
    );
    appendNativeResponse(
      filePath,
      sessionId,
      '2026-06-11T00:05:00.000Z',
      'later-appended-call',
      500,
    );
    seedPersisted([
      {
        ...persistedRec(sessionId, 110),
        project,
        startTime: Date.parse('2026-06-11T00:00:00.000Z'),
        timestamp: Date.parse('2026-06-11T00:02:00.000Z'),
      },
    ]);
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      for (let i = 0; i < 4; i++) {
        const loaded = await loadUsageHistoryWithLive({ sinceMs: 0 });
        expect(totalTokensOf(aggregateUsage(loaded, 'all'))).toBe(610);
      }
      expect(
        openSpy.mock.calls.filter(([target]) => target === filePath),
      ).toHaveLength(1);
    } finally {
      openSpy.mockRestore();
    }
  });

  // 【補足】プロジェクトパスをディレクトリ名に変換（サニタイズ）すると '/work/a_b' と '/work/a-b' が衝突しうる。
  // その場合でも窓内の別プロジェクトのトランスクリプトを捨てず、またキャッシュを汚染しないこと。
  it('does not discard an in-window sibling project or poison cache on sanitized dir collisions', async () => {
    const sessionId = 'sanitized-collision';
    const persistedProject = '/work/a_b';
    const liveProject = '/work/a-b';
    const filePath = new SessionService(liveProject, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(sessionId);
    writeTranscript(
      path.basename(path.dirname(path.dirname(filePath))),
      sessionId,
      {
        cwd: liveProject,
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 500,
        assistant: true,
      },
    );
    seedPersisted([
      {
        ...persistedRec(sessionId, 100),
        project: persistedProject,
        runScoped: true,
        requestExecutionIds: ['persisted-run'],
        successfulRequestExecutionIds: ['persisted-run'],
      },
    ]);

    // In-window active transcript belongs to /work/a-b and must not be dropped.
    // 窓内のアクティブなトランスクリプトは /work/a-b に属し、捨ててはならない。
    const inWindow = await loadUsageHistoryWithLive();
    expect(
      inWindow.find((record) => record.project === liveProject),
    ).toBeDefined();
    expect(totalTokensOf(aggregateUsage(inWindow, 'all'))).toBe(600);

    // When aged outside the trailing window, a rejected supplemental exemption
    // must not poison a subsequent unbounded (sinceMs: 0) read.
    // 直近窓の外まで古くなったとき、補完としての例外扱いが却下されたことが、続く無制限（sinceMs: 0）の
    // 読み込みを汚染（キャッシュに誤った結果を残す）してはならない。
    _resetReplayCacheForTest();
    const oldTime = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    fs.utimesSync(filePath, oldTime, oldTime);
    const windowed = await loadUsageHistoryWithLive();
    expect(
      windowed.find((record) => record.project === liveProject),
    ).toBeUndefined();
    const unbounded = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(
      unbounded.find((record) => record.project === liveProject),
    ).toBeDefined();
    expect(totalTokensOf(aggregateUsage(unbounded, 'all'))).toBe(600);
  });

  // 【補足】tools / files / skills.byName が欠けた壊れた重複レコードでも、重複排除が例外を投げず、空の値で補完すること。
  // 【補足】`as unknown as 型` は型チェックを強制的に通す二段キャスト（Java の無検査キャストに近い）。壊れたデータの再現に使う。
  it('handles duplicate identified records missing tools, files, or skills.byName without throwing', () => {
    const corrupt = {
      ...persistedRec('corrupt-dup', 100),
      runScoped: true,
      requestExecutionIds: ['corrupt-req'],
      successfulRequestExecutionIds: ['corrupt-req'],
      tools: undefined,
      files: undefined,
      skills: { totalCalls: 1, totalSuccess: 1, totalFail: 0 },
    } as unknown as UsageSummaryRecord;
    const corruptToolsNoByName = {
      ...corrupt,
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0 },
    } as unknown as UsageSummaryRecord;
    const history = [corrupt, corruptToolsNoByName];
    expect(() => deduplicateIdentifiedRootHistory([history])).not.toThrow();
    expect(history).toHaveLength(1);
    expect(history[0]?.tools).toEqual({
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      byName: {},
    });
    expect(history[0]?.files).toEqual({ linesAdded: 0, linesRemoved: 0 });
  });

  // 【補足】内部関数 rebuildCoversRun（再構築が実行レコードを包含するかの判定）で、どちらかに models がなくても例外を投げないこと。
  it('does not throw in rebuildCoversRun when either a run or rebuild omits models', () => {
    const base = persistedRec('missing-models-cover', 100);
    const runWithoutModels = {
      ...base,
      runScoped: true,
      requestExecutionIds: ['req-1'],
      models: undefined,
    } as unknown as UsageSummaryRecord;
    const validRebuild: UsageSummaryRecord = {
      ...base,
      transcriptRebuild: true,
      requestExecutionIds: ['req-1'],
    };
    const validRun: UsageSummaryRecord = {
      ...base,
      runScoped: true,
      requestExecutionIds: ['req-1'],
    };
    const rebuildWithoutModels = {
      ...base,
      transcriptRebuild: true,
      requestExecutionIds: ['req-1'],
      models: undefined,
    } as unknown as UsageSummaryRecord;

    expect(() =>
      dedupBySessionId([runWithoutModels, validRebuild]),
    ).not.toThrow();
    expect(() =>
      dedupBySessionId([validRun, rebuildWithoutModels]),
    ).not.toThrow();
    expect(dedupBySessionId([validRun, rebuildWithoutModels])).toContainEqual(
      validRun,
    );
  });

  // 【補足】beforeMs（この時刻より前だけを数える打ち切り）で作られた「途中までの」キャッシュを、後の無制限の読み込みが
  // 「ファイル全体をカバー済み」と誤解して新しい活動（00:05 の 500 トークン）を読み飛ばさないこと。
  // Phase 1.5 は rebuildFromSessionJsonl 内の、永続化済みレコードでカバー済みのファイルを省く段階。
  it('does not let a beforeMs-truncated cache entry cause Phase 1.5 to skip newer transcript activity', async () => {
    const sessionId = 'truncated-cache-no-skip';
    const project = '/repro/truncated-cache';
    const filePath = new SessionService(project, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(sessionId);
    writeTranscript(
      path.basename(path.dirname(path.dirname(filePath))),
      sessionId,
      {
        cwd: project,
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 100,
        assistant: true,
      },
    );
    appendNativeResponse(
      filePath,
      sessionId,
      '2026-06-11T00:05:00.000Z',
      'later-after-before-ms',
      500,
    );
    seedPersisted([
      {
        ...persistedRec(sessionId, 100),
        project,
        startTime: Date.parse('2026-06-11T00:00:00.000Z'),
        timestamp: Date.parse('2026-06-11T00:02:00.000Z'),
      },
    ]);

    // Step 1: bounded load populates the shared cache with a beforeMs-truncated summary.
    // 手順 1: 範囲を限定した読み込みが、beforeMs で打ち切った要約を共有キャッシュに入れる。
    await loadUsageHistory(sessionId, {
      projectRoot: project,
      beforeMsBySession: new Map([
        [sessionId, Date.parse('2026-06-11T00:01:30.000Z')],
      ]),
    });

    // Step 2: unbounded live load must not treat the truncated cache as covering the file.
    // 手順 2: 無制限のライブ読み込みは、打ち切られたキャッシュをファイル全体をカバーするものとして扱ってはならない。
    const live = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(live, 'all'))).toBe(600);
  });

  // 【補足】行の並び順と時刻が逆転している（末尾行 00:02 より前の行に 00:05 のイベントがある）トランスクリプトでは、
  // 末尾行の時刻だけを見て「無制限キャッシュを beforeMs 用に流用できる」と判断せず、ファイルを読み直して正しく 0 にすること。
  it('does not reuse an unbounded cache for beforeMs when an inner event is later than the tail row', async () => {
    const sessionId = 'out-of-order-before-ms';
    const project = '/repro/out-of-order';
    const filePath = new SessionService(project, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(sessionId);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      [
        JSON.stringify({
          uuid: 'h1',
          parentUuid: null,
          sessionId,
          cwd: project,
          timestamp: '2026-06-11T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hi' }] },
        }),
        JSON.stringify({
          uuid: 'e1',
          parentUuid: 'h1',
          sessionId,
          cwd: project,
          timestamp: '2026-06-11T00:05:00.000Z',
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': '2026-06-11T00:05:00.000Z',
              execution_id: 'late-inner-call',
              model: 'qwen-max',
              duration_ms: 100,
              input_token_count: 400,
              output_token_count: 100,
              cached_content_token_count: 0,
              thoughts_token_count: 0,
              total_token_count: 500,
            },
          },
        }),
        JSON.stringify({
          uuid: 'tail',
          parentUuid: 'e1',
          sessionId,
          cwd: project,
          timestamp: '2026-06-11T00:02:00.000Z',
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'done' }] },
        }),
      ].join('\n') + '\n',
    );
    const full = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(full, 'all'))).toBe(500);

    // Seed an unrelated persisted record so loadUsageHistory runs in scoped
    // (useCache = true) mode and actually exercises the replay cache guard.
    // 無関係な永続化レコードを置いて、loadUsageHistory をスコープ限定（useCache = true）モードで動かし、
    // 再生キャッシュのガード処理を実際に通るようにする。
    seedPersisted([persistedRec('unrelated-cache-base', 10)]);
    const openSpy = vi.spyOn(fs.promises, 'open');
    try {
      const cut = await loadUsageHistory(sessionId, {
        projectRoot: project,
        beforeMsBySession: new Map([
          [sessionId, Date.parse('2026-06-11T00:03:00.000Z')],
        ]),
      });
      const cutForSession = cut.filter((r) => r.sessionId === sessionId);
      expect(totalTokensOf(aggregateUsage(cutForSession, 'all'))).toBe(0);
      expect(
        openSpy.mock.calls.filter(([target]) => target === filePath),
      ).toHaveLength(1);
    } finally {
      openSpy.mockRestore();
    }
  });

  // 【補足】永続化済みのベースがある場合は直近窓（35 日）が有効になり、古い未永続化トランスクリプトは再生しない。
  // sinceMs: 0（無制限）を指定すれば含まれる。
  it('withLive: with a persisted base, the trailing window excludes stale transcripts (sinceMs:0 includes them)', async () => {
    // A persisted base means the window engages (old days come from the file).
    // 永続化済みのベースがあるということは窓が有効になる（古い日付の分はファイルから得られる）ということ。
    seedPersisted([persistedRec('sess-persisted', 500)]);
    plantChatJsonl('sess-old', 1600);
    ageTranscript('sess-old');

    // Default window: the stale, never-persisted transcript is not replayed.
    // 既定の窓: 古くて一度も永続化されていないトランスクリプトは再生されない。
    const windowed = await loadUsageHistoryWithLive();
    expect(windowed.map((r) => r.sessionId)).toEqual(['sess-persisted']);
    // An unbounded window picks it back up alongside the persisted record.
    // 無制限の窓なら、永続化レコードと並んで再び拾われる。
    const all = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(all.map((r) => r.sessionId).sort()).toEqual([
      'sess-old',
      'sess-persisted',
    ]);
  });

  // 【補足】永続化ファイルがない場合は窓で切り捨てると古い履歴が丸ごと消えるため、全履歴を再生すること。
  it('withLive: with no persisted base, replays full history (no silent trailing-window truncation)', async () => {
    // No usage_record.jsonl: nothing else covers old history, so an old
    // transcript must still be replayed rather than truncated by the window.
    // usage_record.jsonl がない: 古い履歴を補うものが他にないので、古いトランスクリプトも窓で切り捨てず再生しなければならない。
    plantChatJsonl('sess-old', 1600);
    ageTranscript('sess-old');

    const merged = await loadUsageHistoryWithLive();
    expect(merged.map((r) => r.sessionId)).toEqual(['sess-old']);
  });

  // 【補足】ダッシュボード用ローダーはどんな場合も usage_record.jsonl を作成・書き込みしないこと。
  it('withLive: read-only rebuild — never writes usage_record.jsonl', async () => {
    plantChatJsonl('sess-daemon-only', 1600);

    const merged = await loadUsageHistoryWithLive();
    expect(merged.map((r) => r.sessionId)).toEqual(['sess-daemon-only']);
    expect(fs.existsSync(usagePath())).toBe(false);
  });

  // 【補足】トランスクリプトが何もないときは永続化レコードをそのまま返すこと。
  it('withLive: all sessions persisted (empty rebuild) returns the persisted records as-is', async () => {
    // Common case: no live transcripts at all, only the persisted file.
    // よくあるケース: ライブのトランスクリプトはなく、永続化ファイルだけがある。
    seedPersisted([persistedRec('sess-only', 500)]);

    const merged = await loadUsageHistoryWithLive();
    expect(merged).toHaveLength(1);
    expect(merged[0]!.sessionId).toBe('sess-only');
    expect(merged[0]!.models['qwen-max']!.totalTokens).toBe(500);
  });

  // 【補足】usage_record.jsonl が壊れていても、トランスクリプトの全再生にフォールバックしてデーモンのセッションを返すこと。
  it('withLive: a corrupt usage_record.jsonl falls back to a full transcript replay', async () => {
    // No usable persisted base (garbage file) — the loader must still surface
    // the daemon transcript rather than returning nothing.
    // 使える永続化ベースがない（中身がゴミのファイル）場合でも、ローダーは何も返さないのではなく
    // デーモンのトランスクリプトを表に出さなければならない。
    fs.writeFileSync(usagePath(), '{ this is not valid json\nalso broken}\n');
    plantChatJsonl('sess-daemon', 1600);

    const merged = await loadUsageHistoryWithLive();
    expect(merged.map((r) => r.sessionId)).toEqual(['sess-daemon']);
    // The garbage lines must be recovered by the tolerant JSONL parse, not by
    // loadUsageHistoryWithLive's catch-all: a throwing `jsonl.read` would reach
    // that catch and log here, hiding the regression behind a green test.
    // ゴミ行は loadUsageHistoryWithLive の包括的 catch ではなく、寛容な JSONL パースで回復されなければならない:
    // `jsonl.read` が例外を投げるとその catch に到達してここでログを出すので、テストが緑のまま回帰を隠してしまう。
    expect(debugMock).not.toHaveBeenCalledWith(
      expect.stringContaining('failed to read usage file'),
    );
  });

  // 【補足】FIFO（名前付きパイプ）や壊れたシンボリックリンクのような通常ファイル以外のエントリは、読まずにスキップしてログを出すこと。
  // FIFO を open すると書き手が現れるまでブロックしてしまうため、事前の stat で弾く必要がある。
  // it.skipIf(条件) は条件が真のとき（ここでは Windows）テストをスキップする vitest の機能。
  it.skipIf(process.platform === 'win32')(
    'withLive: skips and logs non-regular transcript entries',
    async () => {
      // Phase 1's statSync refuses this FIFO before any read — the log asserted
      // below pins that skip. statSync is not mocked here, so the open is never
      // reached. The fd-level isFile() recheck covers a file swapped in AFTER
      // Phase 1 — see 'settles and skips a FIFO swapped in after the Phase-1
      // stat'. Observed in the wild from a test-suite leftover. The mkfifo call
      // is skipped on Windows, matching storage.test.ts.
      //
      // 日本語
      // Phase 1 の statSync が、読み込み前にこの FIFO を拒否する。下で検証するログがそのスキップを固定する。
      // ここでは statSync をモックしていないので、open には到達しない。fd（ファイルディスクリプタ）レベルの isFile() 再確認は、
      // Phase 1 の「後で」すり替えられたファイルを扱う — 'settles and skips a FIFO swapped in after the Phase-1 stat' を参照。
      // 実際にテストスイートの残骸として観測されたケース。mkfifo の呼び出しは storage.test.ts と同様に Windows ではスキップする。
      plantChatJsonl('sess-real', 1600);
      const fifoPath = planted('sess-fifo');
      const mkfifo = spawnSync('mkfifo', [fifoPath], { stdio: 'inherit' });
      expect(mkfifo.status).toBe(0);
      const danglingPath = planted('dangling');
      fs.symlinkSync(
        path.join(path.dirname(danglingPath), 'missing'),
        danglingPath,
      );

      const merged = await loadUsageHistoryWithLive();
      expect(merged.map((r) => r.sessionId)).toEqual(['sess-real']);
      expect(debugMock).toHaveBeenCalledWith(
        `rebuildFromSessionJsonl: skipping non-regular entry ${fifoPath}`,
      );
      expect(debugMock).toHaveBeenCalledWith(
        expect.stringContaining(
          `rebuildFromSessionJsonl: cannot stat ${danglingPath}`,
        ),
      );
    },
  );

  /** A run-scoped record covering [startMs, endMs]. （[startMs, endMs] の期間をカバーする実行単位（run-scoped）のレコード） */
  // 【補足】runScoped: true のレコードは「セッション全体の累積」ではなく「1 回の実行（プロセス起動〜終了）分」の利用量を表す。
  // 同じセッションの複数実行分は合算され、トランスクリプト再構築分とは時間窓で重複を判定する。
  // 【補足】const の関数だが、前の it から参照しても問題ない（it のコールバックは describe 本体の評価後に実行されるため）。
  const runRec = (
    sessionId: string,
    totalTokens: number,
    startMs: number,
    endMs: number,
  ) => ({
    ...persistedRec(sessionId, totalTokens),
    startTime: startMs,
    timestamp: endMs,
    durationMs: endMs - startMs,
    runScoped: true,
  });

  // 【補足】以下のテストで使う時刻定数: DAY は 1 日のミリ秒、t0 は基準日時（2026-06-01 UTC）。
  const DAY = 24 * 60 * 60 * 1000;
  const t0 = Date.parse('2026-06-01T00:00:00Z');

  // 【補足】loadUsageHistory に現在の sessionId を渡すと、それ以外の古いセッションは再構築して永続化（移行）し、
  // 現在のセッションだけは永続化対象から外すこと。
  it('migrates older sessions before excluding the current session from durable writes', async () => {
    plantChatJsonl('older-session', 1000);

    const records = await loadUsageHistory('current-session');

    expect(records).toHaveLength(1);
    expect(records[0]!.sessionId).toBe('older-session');
    expect(records[0]!.transcriptRebuild).toBe(true);
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(1000);
    expect(usageLines()).toHaveLength(1);
  });

  // 【補足】同じ sessionId の runScoped レコードがプロジェクト A にしかなくても、トランスクリプトのヘッダーに書かれた実際の
  // プロジェクト（B）で判定し、A の実行窓で B のトランスクリプトを除外しないこと（200 + 300 = 500）。
  it('uses actual header projects before applying cold candidate windows', async () => {
    const sessionId = 'cold-candidate-two-projects';
    const projectA = '/cold-candidate/project-a';
    const projectB = '/cold-candidate/project-b';
    seedPersisted([
      {
        ...runRec(
          sessionId,
          200,
          Date.parse('2026-07-01T00:00:30.000Z'),
          Date.parse('2026-07-01T02:00:00.000Z'),
        ),
        project: projectA,
      },
    ]);
    writeTranscript('cold-candidate-b', sessionId, {
      cwd: projectB,
      day: '2026-07-01',
      durationMs: 1000,
      tokens: 300,
    });

    const records = await loadUsageHistoryWithLive({ sinceMs: 0 });

    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(500);
    expect(
      records.find((record) => record.project === projectB)?.models['qwen-max']
        ?.totalTokens,
    ).toBe(300);
  });

  // 【補足】qwenHomeDir で明示的に指定したランタイムルートの usage_record.jsonl だけを読み、環境変数 QWEN_HOME 側は読まないこと。
  // デーモンが複数ランタイムを扱うとき、選択中のランタイムのデータだけを返すために必要。
  it('loads persisted usage from the explicitly selected runtime root', async () => {
    seedPersisted([persistedRec('ambient-only', 100)]);
    const explicitRoot = path.join(
      process.env['QWEN_HOME']!,
      'explicit-runtime',
    );
    fs.mkdirSync(explicitRoot, { recursive: true });
    fs.writeFileSync(
      path.join(explicitRoot, 'usage_record.jsonl'),
      `${JSON.stringify(persistedRec('selected-root-only', 200))}\n`,
    );
    const records = await loadUsageHistoryWithLive({
      qwenHomeDir: explicitRoot,
      sinceMs: 0,
    });
    expect(records.map((record) => record.sessionId)).toEqual([
      'selected-root-only',
    ]);
  });

  // 【補足】永続化レコードの時刻が非有限値（NaN など）の場合、そのレコードを「未来の実行が所有する」とみなして
  // トランスクリプト側の利用量を除外してはならないこと。readAt は「読み取り時刻（現在時刻の代わり）」を固定するオプション。
  it('does not assign future ownership to a non-finite persisted clock', async () => {
    const sessionId = 'malformed-future-clock';
    const project = '/malformed/future-clock';
    const readAt = Date.parse('2026-07-02T00:02:20.000Z');
    seedPersisted([
      {
        ...persistedRec(sessionId, 100, true),
        project,
        startTime: readAt - 120_000,
        timestamp: 'not-a-date',
        runScoped: true,
        requestExecutionIds: ['owned-response'],
      } as unknown as UsageSummaryRecord,
    ]);
    writeTranscript('malformed-future-clock', sessionId, {
      cwd: project,
      day: '2026-07-02',
      durationMs: 1_000,
      tokens: 100,
      executionId: 'owned-response',
    });
    const control = await loadUsageHistoryWithLive({
      qwenHomeDir: process.env['QWEN_HOME']!,
      persistedRecords: [],
      sinceMs: 0,
      readAt,
    });
    expect(control).toHaveLength(1);
    for (const [loader, records] of [
      [
        'ordinary',
        await loadUsageHistory(undefined, { persistRebuild: false, readAt }),
      ],
      ['live', await loadUsageHistoryWithLive({ sinceMs: 0, readAt })],
    ] as const) {
      expect({ loader, count: records.length }).toEqual({ loader, count: 1 });
      expect(records[0]).toMatchObject({
        transcriptRebuild: true,
        models: { 'qwen-max': { requests: 1, totalTokens: 100 } },
      });
    }
  });

  // 【補足】sessionId や project が文字列でない（toString/valueOf が null の悪意あるオブジェクト等）壊れたレコードがあっても、
  // 例外で全体が失敗せず、正常なレコードだけが履歴・ダッシュボードに出ること（usage-dashboard-service.ts の経路も含む）。
  it('isolates malformed persisted owner identities from valid history', async () => {
    const valid = { ...persistedRec('valid-owner', 100), project: '/valid' };
    const malformedOwner = { toString: null, valueOf: null };
    fs.writeFileSync(
      usagePath(),
      [
        JSON.stringify(valid),
        JSON.stringify({ ...valid, sessionId: malformedOwner }),
        JSON.stringify({ ...valid, project: malformedOwner }),
      ].join('\n') + '\n',
    );

    const history = await loadUsageHistory();
    const live = await loadUsageHistoryWithLive({ sinceMs: 0 });
    const sources = await loadUsageDashboardSources([]);
    expect(history).toMatchObject([{ sessionId: 'valid-owner' }]);
    expect(live).toMatchObject([{ sessionId: 'valid-owner' }]);
    expect(sources.records).toMatchObject([{ sessionId: 'valid-owner' }]);
    expect(
      buildUsageDashboard(
        sources.records,
        { range: 'all' },
        sources.ledgerDaily,
        sources.runtimeScopes,
      ).summary,
    ).toMatchObject({ totalTokens: 100, requests: 1 });
  });

  // 【補足】timestamp が読み取り時刻より未来の累積スナップショット（ended/future の境界をまたぐ）でも、最新のもの（1600）を 1 件だけ残すこと。
  // vi.useFakeTimers({ toFake: ['Date'] }) で Date だけを偽の時刻にし、集計時の「現在」を制御している。
  it('keeps the latest cumulative snapshot across the ended/future partition', async () => {
    const now = Date.now();
    seedPersisted([
      {
        ...persistedRec('legacy-future-snapshot', 1000),
        timestamp: now - 1_000,
      },
      {
        ...persistedRec('legacy-future-snapshot', 1600),
        startTime: now,
        timestamp: now + 60_000,
      },
    ]);
    for (const records of [
      await loadUsageHistory(undefined, {
        persistRebuild: false,
        readAt: now,
      }),
      await loadUsageHistoryWithLive({ sinceMs: 0, readAt: now }),
    ]) {
      expect(records).toHaveLength(1);
      expect(records[0]?.timestamp).toBe(now + 60_000);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now + 60_000);
      try {
        expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(1600);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  // 【補足】モデル別メトリクスが null のレコードは同一性の証拠として不完全なので、identifiedConsumptionKey が undefined を返すこと。
  it('treats null model metrics as incomplete identity evidence', () => {
    const malformed = {
      ...persistedRec('null-model-metrics', 100),
      requestExecutionIds: ['known-id'],
      models: { 'qwen-max': null },
    } as unknown as UsageSummaryRecord;
    expect(identifiedConsumptionKey(malformed)).toBeUndefined();
  });

  // 【補足】project を持たない古いレコードがあっても、トランスクリプトの索引付けをスキップするだけで、他の正常なレコードは読めること。
  it('skips transcript indexing when a legacy record has no project', async () => {
    seedPersisted([
      {
        ...persistedRec('missing-project', 100),
        transcriptRebuild: true,
        project: undefined,
      } as unknown as UsageSummaryRecord,
      {
        ...persistedRec('healthy-legacy', 200),
        transcriptRebuild: true,
      },
    ]);
    const records = await loadUsageHistory(undefined, {
      persistRebuild: false,
    });
    expect(records).toHaveLength(2);
    expect(
      records.find((record) => record.sessionId === 'healthy-legacy'),
    ).toMatchObject({ models: { 'qwen-max': { totalTokens: 200 } } });
  });

  // 【補足】読み込み処理の途中で現在時刻（Date.now）がレコードの timestamp をまたいでも、「終了済み / 未来」の分類が
  // 途中で変わらず 1 回の判定で一貫すること（Date.now をスパイして呼び出しごとに戻り値を変えている）。
  it('keeps a single ended/future partition when the clock crosses the record', async () => {
    const timestamp = Date.now() + 120_000;
    const record = {
      ...persistedRec('clock-partition', 100),
      startTime: timestamp - 1_000,
      timestamp,
      runScoped: true,
      requestExecutionIds: ['clock-partition-response'],
    };
    seedPersisted([record]);
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(timestamp - 1)
      .mockReturnValueOnce(timestamp - 1)
      .mockReturnValueOnce(timestamp - 1)
      .mockReturnValue(timestamp);
    try {
      const records = await loadUsageHistory(undefined, {
        persistRebuild: false,
      });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        sessionId: 'clock-partition',
        timestamp,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['not-an-array', { 0: 'owned', length: 1 }])(
    'retains future records with malformed requestExecutionIds: %j',
    async (malformedIds) => {
      const record = {
        ...persistedRec('malformed-future', 100),
        timestamp: Date.now() + 60_000,
        runScoped: true,
        requestExecutionIds: malformedIds as unknown as string[],
      };
      seedPersisted([record]);
      await expect(loadUsageHistory()).resolves.toHaveLength(1);
      await expect(loadUsageHistoryWithLive()).resolves.toHaveLength(1);
    },
  );

  // 【補足】同じ消費（同じリクエスト ID）のコピーが複数のルート（履歴配列）にある場合、どちらの順で渡しても
  // より情報量の多いファイル変更行数（追加 5 + 削除 20 の方）を残して 1 件に統合すること。
  it('retains the richer complete file payload in either root order', () => {
    const makeRecord = (files: { linesAdded: number; linesRemoved: number }) =>
      ({
        ...persistedRec('shared-file-observation', 100),
        project: '/shared/file-observation',
        startTime: 1000,
        timestamp: 1100,
        durationMs: 100,
        runScoped: true,
        requestExecutionIds: ['shared-file-response'],
        successfulRequestExecutionIds: ['shared-file-response'],
        files,
      }) as UsageSummaryRecord;
    for (const variants of [
      [
        [10, 0],
        [5, 20],
      ],
      [
        [5, 20],
        [10, 0],
      ],
    ] as const) {
      const histories = variants.map(([added, removed]) => [
        makeRecord({ linesAdded: added, linesRemoved: removed }),
      ]);
      deduplicateIdentifiedRootHistory(histories);
      const merged = histories.flat();
      expect(merged).toHaveLength(1);
      expect(merged[0]!.files).toEqual({
        linesAdded: 5,
        linesRemoved: 20,
      });
      expect(merged[0]!.models['qwen-max']!.totalTokens).toBe(100);
    }
  });

  // 【補足】敵対的ケース: 純粋な永続化コピー同士では、渡す順序に関係なく後の時刻（late）の時刻情報を採用すること。
  // structuredClone で毎回複製し、前のループでの破壊的変更（splice）の影響を受けないようにしている。
  it('adversarial: pure durable copies retain the selected later clock in either root order', () => {
    const sessionId = 'durable-copy-clock';
    const project = '/durable/copy-clock';
    const copy = (
      startTime: number,
      timestamp: number,
    ): UsageSummaryRecord => ({
      ...persistedRec(sessionId, 100, true),
      project,
      startTime,
      timestamp,
      durationMs: timestamp - startTime,
      runScoped: true,
      requestExecutionIds: ['same-durable-response'],
      successfulRequestExecutionIds: ['same-durable-response'],
    });
    const early = copy(
      Date.parse('2026-06-11T00:00:00.000Z'),
      Date.parse('2026-06-11T00:01:00.000Z'),
    );
    const late = copy(
      Date.parse('2026-06-12T00:02:00.000Z'),
      Date.parse('2026-06-12T00:04:00.000Z'),
    );

    for (const ordered of [
      [early, late],
      [late, early],
    ]) {
      const histories = [ordered.map((record) => structuredClone(record))];
      deduplicateIdentifiedRootHistory(histories);
      expect(histories.flat()).toHaveLength(1);
      expect(histories[0]![0]).toMatchObject({
        timestamp: late.timestamp,
        startTime: late.startTime,
        durationMs: late.durationMs,
        models: { 'qwen-max': { requests: 1, totalTokens: 100 } },
      });
      expect(new Date(histories[0]![0]!.timestamp).toISOString()).toBe(
        '2026-06-12T00:04:00.000Z',
      );
    }
  });

  // 【補足】トランスクリプト由来（native）のコピー同士では、渡す順序に関係なく「すべての時刻値が有効な」中で最新の時刻を採用すること。
  it('adversarial: native copies use the newest fully valid clock in either root order', () => {
    const sessionId = 'native-copy-clock';
    const project = '/native/copy-clock';
    const copy = (
      timestamp: number,
      startTime = timestamp - 60_000,
    ): UsageSummaryRecord => ({
      ...persistedRec(sessionId, 100, true),
      project,
      startTime,
      timestamp,
      durationMs: timestamp - startTime,
      transcriptRebuild: true,
      requestExecutionIds: ['same-native-response'],
      successfulRequestExecutionIds: ['same-native-response'],
    });
    const early = copy(Date.parse('2026-06-11T00:01:00.000Z'));
    const late = copy(Date.parse('2026-06-12T00:02:00.000Z'));
    const invalid = copy(3000, NaN);

    for (const ordered of [
      [invalid, early, late],
      [late, invalid, early],
    ]) {
      const histories = [ordered.map((record) => structuredClone(record))];
      deduplicateIdentifiedRootHistory(histories);
      expect(histories.flat()).toHaveLength(1);
      expect(histories[0]![0]).toMatchObject({
        timestamp: late.timestamp,
        startTime: late.startTime,
        durationMs: late.durationMs,
        transcriptRebuild: true,
        models: { 'qwen-max': { requests: 1, totalTokens: 100 } },
      });
      expect(new Date(histories[0]![0]!.timestamp).toISOString()).toBe(
        '2026-06-12T00:02:00.000Z',
      );
    }
  });

  // 【補足】時刻が同じ（tie）コピー同士では、ツール・スキルの詳細をより多く記録している方を順序に関係なく残すこと。
  it('adversarial: tied copies retain the richer tool and skill details in either root order', () => {
    const sessionId = 'identified-rich-details';
    const project = '/identified/rich-details';
    const richTools: UsageSummaryRecord['tools'] = {
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: {
        edit: { count: 1, success: 1, fail: 0, totalDurationMs: 25 },
      },
    };
    const richSkills: NonNullable<UsageSummaryRecord['skills']> = {
      totalCalls: 1,
      totalSuccess: 1,
      totalFail: 0,
      byName: { qreview: { count: 1, success: 1, fail: 0 } },
    };
    const copy = (
      rich: boolean,
      emptySkills: UsageSummaryRecord['skills'] | undefined,
    ): UsageSummaryRecord => ({
      ...persistedRec(sessionId, 100, true),
      project,
      startTime: 1000,
      timestamp: 1100,
      durationMs: 100,
      runScoped: true,
      requestExecutionIds: ['same-detail-response'],
      successfulRequestExecutionIds: ['same-detail-response'],
      tools: rich
        ? structuredClone(richTools)
        : { totalCalls: 1, totalSuccess: 1, totalFail: 0, byName: {} },
      ...(rich
        ? { skills: structuredClone(richSkills) }
        : emptySkills
          ? { skills: structuredClone(emptySkills) }
          : {}),
    });

    for (const emptySkills of [
      { totalCalls: 1, totalSuccess: 1, totalFail: 0, byName: {} },
      undefined,
    ] as const) {
      for (const ordered of [
        [copy(false, emptySkills), copy(true, emptySkills)],
        [copy(true, emptySkills), copy(false, emptySkills)],
      ]) {
        const histories = [ordered];
        deduplicateIdentifiedRootHistory(histories);
        const merged = histories.flat();
        expect(merged).toHaveLength(1);
        expect(merged[0]!.tools).toEqual(richTools);
        expect(merged[0]!.skills).toEqual(richSkills);
        const report = aggregateUsage(merged, 'all');
        expect(report.totalRequests).toBe(1);
        expect(totalTokensOf(report)).toBe(100);
        expect(report.tools.topTools).toEqual([
          {
            name: 'edit',
            count: 1,
            success: 1,
            fail: 0,
            totalDurationMs: 25,
          },
        ]);
        expect(report.skills.topSkills).toEqual([
          { name: 'qreview', count: 1, success: 1, fail: 0 },
        ]);
      }
    }
  });

  // 【補足】成功リクエスト ID の集合が食い違うコピー（['a','b'] と ['b','c']）を統合するとき、どちらか一方の
  // 成功情報を勝手に引き継がず、successfulRequestExecutionIds をプロパティごと持たないこと（誤った成功判定を防ぐ）。
  it('does not inherit success evidence from conflicting copies', () => {
    const makeRecord = (
      sessionId: string,
      successfulRequestExecutionIds?: string[],
    ): UsageSummaryRecord => {
      const base = persistedRec(sessionId, 100);
      return {
        ...base,
        project: '/shared/success-evidence',
        startTime: 1000,
        timestamp: 1100,
        durationMs: 100,
        runScoped: true,
        requestExecutionIds: ['a', 'b', 'c'],
        ...(successfulRequestExecutionIds
          ? { successfulRequestExecutionIds }
          : {}),
        models: {
          'qwen-max': {
            ...base.models['qwen-max']!,
            requests: 3,
            errors: 1,
          },
        },
      };
    };
    for (const records of [
      [
        makeRecord('sync-set-one', ['a', 'b']),
        makeRecord('sync-set-one', ['b', 'c']),
        makeRecord('sync-set-one'),
      ],
      [
        makeRecord('sync-set-two', ['b', 'c']),
        makeRecord('sync-set-two', ['a', 'b']),
        makeRecord('sync-set-two'),
      ],
    ]) {
      const histories = records.map((record) => [record]);
      deduplicateIdentifiedRootHistory(histories);
      const merged = histories.flat();
      expect(merged).toHaveLength(1);
      expect(merged[0]!.successfulRequestExecutionIds).toBeUndefined();
      expect('successfulRequestExecutionIds' in merged[0]!).toBe(false);
    }
  });

  // 【補足】timestamp が現在より未来の runScoped レコード（実行中の実行）が重複して保存されていても 1 件にまとめ、
  // それより前に終わった別セッションのレコードは残すこと。/stats 用・ダッシュボード用の両ローダーで確認する。
  // 【補足】ここでいう「future（未来）」は、読み取り時刻より後に終わる＝まだ実行中とみなされる実行を指す。
  it('deduplicates future persisted runs while preserving an earlier run', async () => {
    const now = Date.now();
    const future = {
      ...persistedRec('future-duplicate', 100),
      startTime: now,
      timestamp: now + 60_000,
      runScoped: true,
      requestExecutionIds: ['future-duplicate-response'],
    };
    seedPersisted([
      {
        ...persistedRec('previous-ended', 100),
        timestamp: now - 1_000,
        runScoped: true,
        requestExecutionIds: ['previous-ended-response'],
      },
      future,
      { ...future, models: structuredClone(future.models) },
    ]);
    for (const records of [
      await loadUsageHistory(),
      await loadUsageHistoryWithLive(),
    ]) {
      expect(records).toHaveLength(2);
      expect(
        records.filter((record) => record.sessionId === 'future-duplicate'),
      ).toHaveLength(1);
    }
  });

  // 【補足】実行中（未来所有）の run がツール呼び出し分も記録済みの場合、その run が終わった後のトランスクリプト再生で
  // 同じツール呼び出しだけのレコードを重ねて数えないこと（変更行数 7/3 が二重にならない）。
  it('suppresses a future-owned tool-only replay after the run ends', async () => {
    const now = Date.parse('2026-07-02T00:02:20.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const sessionId = 'future-tool-only';
    const project = '/future/tool-only';
    const executionId = 'future-tool-response';
    seedPersisted([
      {
        ...persistedRec(sessionId, 100),
        project,
        startTime: now,
        timestamp: now + 60_000,
        runScoped: true,
        requestExecutionIds: [executionId],
        successfulRequestExecutionIds: [executionId],
        tools: {
          totalCalls: 1,
          totalSuccess: 1,
          totalFail: 0,
          byName: {
            edit: { count: 1, success: 1, fail: 0, totalDurationMs: 20 },
          },
        },
        files: { linesAdded: 7, linesRemoved: 3 },
      },
    ]);
    const file = writeTranscript('future-tool-only', sessionId, {
      cwd: project,
      day: '2026-07-02',
      durationMs: 1_000,
    });
    appendNativeResponse(
      file,
      sessionId,
      new Date(now + 1_000).toISOString(),
      executionId,
      100,
    );
    fs.appendFileSync(
      file,
      `${JSON.stringify({
        sessionId,
        cwd: project,
        timestamp: new Date(now + 2_000).toISOString(),
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.tool_call',
            'event.timestamp': new Date(now + 2_000).toISOString(),
            call_id: 'future-tool-call',
            function_name: 'edit',
            function_args: { file_path: `${project}/edit.ts` },
            duration_ms: 20,
            success: true,
            metadata: { model_added_lines: 7, model_removed_lines: 3 },
          },
        },
      })}\n`,
    );
    try {
      const cached = await loadUsageDashboardSources();
      vi.setSystemTime(now + 60_000);
      const after = buildUsageDashboard(
        cached.records,
        { range: 'all' },
        cached.ledgerDaily,
      ).summary;
      expect(after).toMatchObject({
        sessions: 1,
        requests: 1,
        totalTokens: 100,
        toolCalls: 1,
        linesAdded: 7,
        linesRemoved: 3,
      });
      const fresh = await loadUsageHistoryWithLive({ sinceMs: 0 });
      expect(fresh).toHaveLength(1);
      expect(fresh[0]).toMatchObject({
        sessionId,
        tools: { totalCalls: 1 },
        files: { linesAdded: 7, linesRemoved: 3 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】未来所有の run と並んで、その run に属さない独立した過去の応答だけはトランスクリプトから残すこと。
  it('retains only the independent past response beside a future-owned run', async () => {
    const sessionId = 'future-mixed-history';
    const project = '/future/mixed-history';
    const ownedId = 'owned-past-response';
    const independentId = 'independent-past-response';
    const now = Date.parse('2026-07-02T00:02:20.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    seedPersisted([
      {
        ...persistedRec(sessionId, 100),
        project,
        timestamp: now + 60_000,
        startTime: now,
        runScoped: true,
        requestExecutionIds: [ownedId, ''],
        successfulRequestExecutionIds: [ownedId],
      },
    ]);
    const file = writeTranscript('future-mixed-history', sessionId, {
      cwd: project,
      day: '2026-07-02',
      durationMs: 100,
      tokens: 100,
      executionId: ownedId,
    });
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:01:30.000Z',
      independentId,
      100,
    );
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:01:40.000Z',
      undefined,
      100,
    );
    try {
      const records = await loadUsageHistoryWithLive({ sinceMs: 0 });
      expect(records).toHaveLength(2);
      expect(
        records.filter((record) =>
          record.requestExecutionIds?.includes(ownedId),
        ),
      ).toHaveLength(1);
      expect(
        records.find((record) =>
          record.requestExecutionIds?.includes(independentId),
        ),
      ).toMatchObject({
        requestExecutionIds: [independentId],
        models: { 'qwen-max': { totalTokens: 200, requests: 2 } },
      });
      vi.setSystemTime(now + 60_000);
      expect(aggregateUsage(records, 'all')).toMatchObject({
        totalRequests: 3,
        models: { 'qwen-max': { totalTokens: 300, requests: 3 } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】it.each で 3 パターン（リクエスト ID あり / 成功 ID あり / 再構築の出自あり）を同じ検証にかける。
  // 未来側のスナップショットがこれらを持っていても、累積レコードとして後勝ち（2000 トークンの方）で扱うこと。
  // `satisfies` は「この型に適合するか」だけを検査し、推論された具体的な型はそのまま保つ TypeScript の演算子。
  it.each([
    ['request identity', { requestExecutionIds: ['future-response'] }],
    [
      'success identity',
      { successfulRequestExecutionIds: ['future-response'] },
    ],
    ['rebuild provenance', { transcriptRebuild: true }],
  ] satisfies Array<[string, Partial<UsageSummaryRecord>]>)(
    'uses cumulative last-wins for a future snapshot with %s',
    async (_label, fields) => {
      const future = {
        ...persistedRec('cumulative-future', 2000, true),
        project: '/future/cumulative',
        startTime: 1100,
        timestamp: 2000,
        ...fields,
      };
      seedPersisted([
        {
          ...persistedRec('cumulative-future', 1000, true),
          project: '/future/cumulative',
          startTime: 900,
          timestamp: 1000,
        },
        future,
      ]);
      for (const records of [
        await loadUsageHistory(undefined, {
          persistRebuild: false,
          readAt: 1500,
        }),
        await loadUsageHistoryWithLive({ sinceMs: 0, readAt: 1500 }),
      ]) {
        expect(records).toHaveLength(1);
        expect(records).toMatchObject([
          {
            timestamp: 2000,
            models: { 'qwen-max': { totalTokens: 2000 } },
          },
        ]);
      }
    },
  );

  // 【補足】高速経路（fast path）でも、未来のレコードが「終了済みの run の分類」処理を素通りしないこと。
  // readAt=1500 の時点で 3 レコード（合計 6 トークン）がすべて正しく残る。
  it('does not let a future record bypass ended-run partitioning in the fast path', async () => {
    seedPersisted([
      {
        ...persistedRec('fast-future-owner', 1),
        project: '/fast/future-owner',
        startTime: 0,
        timestamp: 900,
        transcriptRebuild: true,
      },
      {
        ...persistedRec('fast-future-owner', 2),
        project: '/fast/future-owner',
        startTime: 1000,
        timestamp: 1200,
        runScoped: true,
      },
      {
        ...persistedRec('fast-future-owner', 3),
        project: '/fast/future-owner',
        startTime: 1100,
        timestamp: 2000,
        runScoped: true,
      },
    ]);
    const records = await loadUsageHistory(undefined, {
      persistRebuild: false,
      readAt: 1500,
    });
    expect(records).toHaveLength(3);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(6);
    expect(records.find((record) => record.timestamp === 1200)).toBeDefined();
  });

  // 【補足】includePersistedRecords: false（トランスクリプト再生分だけ欲しい読み込み）では、永続化済みの未来スナップショットを混ぜないこと。
  it('keeps replay-only reads free of durable future snapshots', async () => {
    seedPersisted([
      {
        ...persistedRec('future-replay-only', 100),
        timestamp: 2000,
      },
    ]);
    await expect(
      loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt: 1500,
        includePersistedRecords: false,
      }),
    ).resolves.toEqual([]);
    await expect(
      loadUsageHistoryWithLive({ sinceMs: 0, readAt: 1500 }),
    ).resolves.toHaveLength(1);
  });

  // 【補足】敵対的ケース: リクエスト ID 付きの未来の累積スナップショット（a, b）が、より古い run の差分（a）を包含しているなら、差分を二重に数えないこと。
  it('adversarial: an identified future cumulative snapshot covers its older run delta', async () => {
    const sessionId = 'identified-future-cumulative';
    const project = '/future/identified-cumulative';
    const delta = {
      ...persistedRec(sessionId, 100, true),
      project,
      startTime: 2000,
      timestamp: 2100,
      durationMs: 100,
      runScoped: true,
      requestExecutionIds: ['a'],
      successfulRequestExecutionIds: ['a'],
    };
    const cumulative = {
      ...persistedRec(sessionId, 250, true),
      project,
      startTime: 1900,
      timestamp: 2200,
      durationMs: 300,
      requestExecutionIds: ['a', 'b'],
      successfulRequestExecutionIds: ['a', 'b'],
      models: { 'qwen-max': modelUsage(2, 150, 75, 250, 25) },
    };
    seedPersisted([delta, cumulative]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1500);
    let dashboardRecords: UsageSummaryRecord[];
    try {
      dashboardRecords = (await loadUsageDashboardSources()).records;
    } finally {
      vi.useRealTimers();
    }

    for (const [loader, records] of [
      [
        'ordinary',
        await loadUsageHistory(undefined, {
          persistRebuild: false,
          readAt: 1500,
        }),
      ],
      ['live', await loadUsageHistoryWithLive({ sinceMs: 0, readAt: 1500 })],
      ['dashboard', dashboardRecords],
    ] as const) {
      expect({ loader, count: records.length }).toEqual({ loader, count: 1 });
      expect({ loader, record: records[0] }).toMatchObject({
        loader,
        record: {
          project,
          timestamp: 2200,
          requestExecutionIds: ['a', 'b'],
          models: { 'qwen-max': { requests: 2, totalTokens: 250 } },
        },
      });
      expect(records[0]!.runScoped).toBeUndefined();
      expect(aggregateUsage(records, 'all')).toMatchObject({
        totalRequests: 2,
        models: { 'qwen-max': { requests: 2, totalTokens: 250 } },
      });
    }

    seedPersisted([
      delta,
      {
        ...cumulative,
        requestExecutionIds: ['b', 'c'],
        successfulRequestExecutionIds: ['b', 'c'],
      },
    ]);
    const distinct = await loadUsageHistoryWithLive({
      sinceMs: 0,
      readAt: 1500,
    });
    expect(distinct).toHaveLength(2);
    expect(aggregateUsage(distinct, 'all')).toMatchObject({
      totalRequests: 3,
      models: { 'qwen-max': { requests: 3, totalTokens: 350 } },
    });
  });

  // 【補足】ID を持たない新しい未来の累積スナップショットがあれば、より古いトランスクリプト由来のスナップショットよりそちらを採用すること。
  it('uses a newer unidentified cumulative future over an older native snapshot', async () => {
    const sessionId = 'ended-native-then-future-snapshot';
    const project = '/future/ended-native-then-future-snapshot';
    seedPersisted([
      {
        ...persistedRec(sessionId, 100, true),
        project,
        startTime: 1000,
        timestamp: 1100,
        durationMs: 100,
        transcriptRebuild: true,
      },
      {
        ...persistedRec(sessionId, 200),
        project,
        startTime: 1900,
        timestamp: 2000,
        durationMs: 100,
      },
    ]);
    for (const records of [
      await loadUsageHistory(undefined, {
        persistRebuild: false,
        readAt: 1500,
      }),
      await loadUsageHistoryWithLive({ sinceMs: 0, readAt: 1500 }),
    ]) {
      expect(records).toMatchObject([
        {
          timestamp: 2000,
          models: { 'qwen-max': { totalTokens: 200 } },
        },
      ]);
      expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(200);
    }
  });

  // 【補足】未来のトランスクリプト由来スナップショットと、それに一致する run 差分は 1 回だけ数えるよう縮約すること。
  it('reduces future native snapshots with matching run deltas once', async () => {
    const project = '/future/native-and-delta';
    const base = {
      ...persistedRec('future-native-delta', 100, true),
      project,
      startTime: 2000,
      timestamp: 2100,
      durationMs: 100,
      requestExecutionIds: ['same-future-response'],
      successfulRequestExecutionIds: ['same-future-response'],
    };
    const native = {
      ...base,
      transcriptRebuild: true,
      tools: {
        totalCalls: 1,
        totalSuccess: 1,
        totalFail: 0,
        byName: {
          edit: { count: 1, success: 1, fail: 0, totalDurationMs: 20 },
        },
      },
      files: { linesAdded: 7, linesRemoved: 3 },
    };
    const delta = { ...base, runScoped: true };
    seedPersisted([native, delta]);
    for (const records of [
      await loadUsageHistory(undefined, {
        persistRebuild: false,
        readAt: 1500,
      }),
      await loadUsageHistoryWithLive({ sinceMs: 0, readAt: 1500 }),
    ]) {
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        transcriptRebuild: true,
        models: { 'qwen-max': { requests: 1, totalTokens: 100 } },
        tools: { totalCalls: 1 },
        files: { linesAdded: 7, linesRemoved: 3 },
      });
    }
    seedPersisted([
      native,
      {
        ...delta,
        requestExecutionIds: ['different-future-response'],
        successfulRequestExecutionIds: ['different-future-response'],
      },
    ]);
    const distinct = await loadUsageHistoryWithLive({
      sinceMs: 0,
      readAt: 1500,
    });
    expect(distinct).toHaveLength(2);
    expect(totalTokensOf(aggregateUsage(distinct, 'all'))).toBe(200);
  });

  // 【補足】未来の累積スナップショットがあっても run 差分を保持し、それ以前の古い run も失わないこと。
  it('retains a run delta over a future cumulative snapshot without losing older runs', async () => {
    const project = '/future/cumulative-with-delta';
    seedPersisted([
      {
        ...persistedRec('previous-independent-run', 500),
        project,
        startTime: 1000,
        timestamp: 1200,
        runScoped: true,
      },
      {
        ...persistedRec('future-cumulative-delta', 1000),
        project,
        startTime: 1000,
        timestamp: 2000,
      },
      {
        ...persistedRec('future-cumulative-delta', 2000),
        project,
        startTime: 1100,
        timestamp: 2100,
        runScoped: true,
      },
    ]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1500);
    let dashboardRecords: UsageSummaryRecord[];
    try {
      dashboardRecords = (
        await loadUsageDashboardSources([process.env['QWEN_HOME']!])
      ).records;
    } finally {
      vi.useRealTimers();
    }
    for (const [loader, records] of [
      [
        'ordinary',
        await loadUsageHistory(undefined, {
          persistRebuild: false,
          readAt: 1500,
        }),
      ],
      ['live', await loadUsageHistoryWithLive({ sinceMs: 0, readAt: 1500 })],
      ['dashboard', dashboardRecords],
    ] as const) {
      expect({ loader, count: records.length }).toEqual({
        loader,
        count: 2,
      });
      expect({
        loader,
        previousRuns: records.filter(
          (record) => record.sessionId === 'previous-independent-run',
        ).length,
      }).toEqual({ loader, previousRuns: 1 });
      expect({
        loader,
        futureTimes: records
          .filter((record) => record.sessionId === 'future-cumulative-delta')
          .map((record) => record.timestamp),
      }).toEqual({ loader, futureTimes: [2100] });
      expect({
        loader,
        totalTokens: totalTokensOf(aggregateUsage(records, 'all')),
      }).toEqual({ loader, totalTokens: 2500 });
    }
  });

  // 【補足】トランスクリプトのヘッダー行（先頭行）の時刻がイベントより後という順序の狂ったファイルでは、
  // 開始時刻を実際のイベント時刻に合わせ、継続時間を負にせず 0 に丸める（clamp）こと。
  it('clamps an out-of-order transcript header to a zero duration', async () => {
    const sessionId = 'out-of-order-native-header';
    const project = '/repro/project';
    const file = writeSessionTranscript(project, sessionId, {
      day: '2026-07-02',
      durationMs: 100,
      tokens: 100,
    });
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    const header = JSON.parse(lines[0]!) as { timestamp: string };
    header.timestamp = '2026-07-03T00:00:00.000Z';
    lines[0] = JSON.stringify(header);
    fs.writeFileSync(file, `${lines.join('\n')}\n`);

    const records = await loadUsageHistoryWithLive({
      sinceMs: 0,
      readAt: Date.parse('2026-07-04T00:00:00.000Z'),
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      project,
      transcriptRebuild: true,
      startTime: Date.parse('2026-07-02T00:01:00.000Z'),
      timestamp: Date.parse('2026-07-02T00:01:00.000Z'),
      durationMs: 0,
      models: { 'qwen-max': { requests: 1, totalTokens: 100 } },
    });
  });

  // 【補足】敵対的ケース: ヘッダーの時刻が不正でも、数えたトランスクリプト内イベントの時刻から開始・終了時刻を回復すること。
  it('adversarial: recovers an invalid header clock from counted native events', async () => {
    const sessionId = 'invalid-header-event-clock';
    const project = '/repro/project';
    const file = writeSessionTranscript(project, sessionId, {
      day: '2026-07-02',
      durationMs: 100,
      tokens: 100,
    });
    appendNativeToolCall(file, sessionId, '2026-07-02T00:03:00.000Z', 7, 3);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    const header = JSON.parse(lines[0]!) as { timestamp: string };
    header.timestamp = 'not-a-timestamp';
    lines[0] = JSON.stringify(header);
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const readAt = Date.parse('2026-07-04T00:00:00.000Z');

    for (const [loader, records] of [
      [
        'ordinary',
        await loadUsageHistory(undefined, {
          persistRebuild: false,
          readAt,
        }),
      ],
      ['live', await loadUsageHistoryWithLive({ sinceMs: 0, readAt })],
    ] as const) {
      expect({ loader, count: records.length }).toEqual({ loader, count: 1 });
      expect(records[0]).toMatchObject({
        project,
        transcriptRebuild: true,
        startTime: Date.parse('2026-07-02T00:01:00.000Z'),
        timestamp: Date.parse('2026-07-02T00:03:00.000Z'),
        durationMs: 120_000,
        models: { 'qwen-max': { requests: 1, totalTokens: 100 } },
        tools: {
          totalCalls: 1,
          byName: {
            edit: { count: 1, success: 1, fail: 0, totalDurationMs: 20 },
          },
        },
        files: { linesAdded: 7, linesRemoved: 3 },
      });
    }
  });

  // 【補足】末尾行の timestamp が不正でも、それ以前に記録されたツール呼び出しの観測結果を失わないこと。
  it('retains tool observations after an invalid trailing timestamp', async () => {
    const sessionId = 'invalid-tail-with-tools';
    const project = '/repro/project';
    const file = writeSessionTranscript(project, sessionId, {
      day: '2026-07-02',
      durationMs: 100,
    });
    appendNativeToolCall(file, sessionId, '2026-07-02T00:01:00.000Z', 7, 3);
    fs.appendFileSync(
      file,
      `${JSON.stringify({
        sessionId,
        cwd: project,
        timestamp: 'not-a-timestamp',
        type: 'user',
        message: { role: 'user', content: 'tail' },
      })}\n`,
    );

    const records = await loadUsageHistoryWithLive({
      sinceMs: 0,
      readAt: Date.parse('2026-07-04T00:00:00.000Z'),
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      project,
      transcriptRebuild: true,
      durationMs: 60_000,
      tools: { totalCalls: 1 },
      files: { linesAdded: 7, linesRemoved: 3 },
    });
  });

  // 【補足】永続化された run の終了時刻が壊れている場合でも、従来の補完分（supplement）を捨てずに残すこと。
  it('preserves a legacy supplement when the persisted run end is corrupt', async () => {
    const sessionId = 'legacy-corrupt-end-supplement';
    const project = '/legacy/corrupt-end-supplement';
    const startTime = Date.parse('2026-07-02T00:02:00.000Z');
    const readAt = Date.parse('2026-07-02T00:03:00.000Z');
    seedPersisted([
      {
        ...persistedRec(sessionId, 200),
        project,
        startTime,
        timestamp: 'not-a-date' as unknown as number,
        runScoped: true,
      },
    ]);
    const file = writeSessionTranscript(project, sessionId, {
      day: '2026-07-02',
      durationMs: 100,
      tokens: 100,
      executionId: 'prior-independent-response',
    });
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:02:30.000Z',
      'partially-visible-run-response',
      50,
    );
    for (const records of [
      await loadUsageHistory(undefined, {
        persistRebuild: false,
        readAt,
      }),
      await loadUsageHistoryWithLive({ sinceMs: 0, readAt }),
    ]) {
      expect(aggregateUsage(records, 'all')).toMatchObject({
        totalRequests: 2,
        models: { 'qwen-max': { totalTokens: 300 } },
      });
      expect(
        records.find((record) =>
          record.requestExecutionIds?.includes('prior-independent-response'),
        ),
      ).toBeDefined();
    }
    expect(usageLines()).toHaveLength(1);
  });

  // 【補足】JSON 内の timestamp が非有限値でも、それを理由に「未来の run が所有する」と判定して利用量を除外しないこと。
  it('does not assign future ownership to a non-finite JSON timestamp', async () => {
    const sessionId = 'non-finite-json-clock';
    const project = '/repro/project';
    const responseId = 'non-finite-json-response';
    const readAt = Date.parse('2026-07-02T00:02:20.000Z');
    seedPersisted([
      {
        ...persistedRec(sessionId, 100, true),
        project,
        startTime: readAt - 60_000,
        timestamp: 1,
        runScoped: true,
        requestExecutionIds: [responseId],
        successfulRequestExecutionIds: [responseId],
      },
    ]);
    const corrupted = fs
      .readFileSync(usagePath(), 'utf8')
      .replace('"timestamp":1', '"timestamp":1e400');
    expect(corrupted).toContain('1e400');
    fs.writeFileSync(usagePath(), corrupted);
    writeSessionTranscript(project, sessionId, {
      day: '2026-07-02',
      durationMs: 100,
      tokens: 100,
      executionId: responseId,
    });

    for (const records of [
      await loadUsageHistory(undefined, {
        persistRebuild: false,
        readAt,
      }),
      await loadUsageHistoryWithLive({ sinceMs: 0, readAt }),
    ]) {
      expect(records).toMatchObject([
        {
          project,
          transcriptRebuild: true,
          models: { 'qwen-max': { requests: 1, totalTokens: 100 } },
        },
      ]);
    }
    expect(fs.readFileSync(usagePath(), 'utf8')).toBe(corrupted);
  });

  // 【補足】トランスクリプトがなくても、timestamp が壊れた永続化レコードを捨てずに残すこと（データを失うよりは表示する方針）。
  it('retains corrupted persisted timestamps without a transcript', async () => {
    const sessionId = 'durable-corrupt-clock';
    const readAt = Date.parse('2026-07-02T00:02:20.000Z');
    seedPersisted([
      {
        ...persistedRec(sessionId, 100, true),
        project: '/repro/project',
        startTime: readAt - 60_000,
        timestamp: 'not-a-date' as unknown as number,
        runScoped: true,
        requestExecutionIds: ['corrupt-clock-response'],
      },
    ]);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(readAt);
    let dashboardRecords: UsageSummaryRecord[];
    try {
      dashboardRecords = (
        await loadUsageDashboardSources([process.env['QWEN_HOME']!])
      ).records;
    } finally {
      vi.useRealTimers();
    }
    for (const records of [
      await loadUsageHistory(undefined, { persistRebuild: false, readAt }),
      await loadUsageHistoryWithLive({ sinceMs: 0, readAt }),
      dashboardRecords,
    ]) {
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        sessionId,
        models: { 'qwen-max': { totalTokens: 100 } },
      });
    }
  });

  // 【補足】未来所有の、順序の狂った応答の横にある、より早い時刻のツール呼び出しは残すこと。
  it('keeps an earlier tool beside a future-owned out-of-order response', async () => {
    const sessionId = 'out-of-order-future-owned-tool';
    const startTime = Date.parse('2026-07-02T00:02:20.000Z');
    seedPersisted([
      {
        ...persistedRec(sessionId, 100, true),
        project: '/repro/project',
        startTime,
        timestamp: startTime + 60_000,
        runScoped: true,
        requestExecutionIds: ['owned-response'],
        successfulRequestExecutionIds: ['owned-response'],
      },
    ]);
    const file = writeTranscript('out-of-order-future-owned-tool', sessionId, {
      cwd: '/repro/project',
      day: '2026-07-02',
      durationMs: 100,
    });
    appendNativeToolCall(
      file,
      sessionId,
      new Date(startTime - 20_000).toISOString(),
      4,
      2,
    );
    appendNativeResponse(
      file,
      sessionId,
      new Date(startTime - 10_000).toISOString(),
      'owned-response',
      100,
    );
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(startTime);
    try {
      const records = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt: startTime,
      });
      expect(records).toHaveLength(2);
      vi.setSystemTime(startTime + 60_000);
      expect(aggregateUsage(records, 'all')).toMatchObject({
        tools: { totalCalls: 1 },
        files: { linesAdded: 4, linesRemoved: 2 },
        models: { 'qwen-max': { totalTokens: 100, requests: 1 } },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】「ツール呼び出しを記録済みの未来所有 run」と「それより古い履歴を含むトランスクリプト」の組み合わせを検証するグループ。
  // readAt（読み取り時刻）の 20 秒前に始まり 40 秒後に終わる run を futureWithOneTool で作る。
  describe('future-owned tools with older history', () => {
    const project = '/repro/project';
    const readAt = Date.parse('2026-07-02T00:02:20.000Z');
    const futureStart = readAt - 20_000;
    const futureEnd = readAt + 40_000;

    function futureWithOneTool(sessionId: string): UsageSummaryRecord {
      return {
        ...persistedRec(sessionId, 100, true),
        project,
        startTime: futureStart,
        timestamp: futureEnd,
        durationMs: futureEnd - futureStart,
        runScoped: true,
        requestExecutionIds: ['future-owned-response'],
        successfulRequestExecutionIds: ['future-owned-response'],
        tools: {
          totalCalls: 1,
          totalSuccess: 1,
          totalFail: 0,
          byName: {
            edit: { count: 1, success: 1, fail: 0, totalDurationMs: 20 },
          },
        },
        files: { linesAdded: 7, linesRemoved: 3 },
      };
    }

    // 【補足】イベント内の有効な時刻（event.timestamp）を使って、未来 run の窓に入る応答を除外すること。
    it('uses a valid inner timestamp to exclude a future response', async () => {
      const sessionId = 'future-inner-timestamp-boundary';
      const file = writeSessionTranscript(project, sessionId, {
        day: '2026-07-02',
        durationMs: 100,
        tokens: 100,
        executionId: 'old-response',
      });
      const futureTimestamp = '2026-07-02T00:03:00.000Z';
      appendNativeResponse(
        file,
        sessionId,
        futureTimestamp,
        'future-response',
        200,
      );
      const rows = fs
        .readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      for (const row of rows) {
        if (row['timestamp'] === futureTimestamp) {
          row['timestamp'] = 'not-a-timestamp';
        }
      }
      fs.writeFileSync(
        file,
        `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
      );

      const records = await loadUsageHistory(undefined, {
        persistRebuild: false,
        readAt,
        beforeMsBySession: new Map([
          [sessionId, Date.parse('2026-07-02T00:02:00.000Z')],
        ]),
      });
      expect(records).toMatchObject([
        {
          transcriptRebuild: true,
          requestExecutionIds: ['old-response'],
          models: { 'qwen-max': { requests: 1, totalTokens: 100 } },
        },
      ]);
    });

    // 【補足】未来所有の応答が読めない（壊れている）場合でも、それより前のツール呼び出しは残すこと。
    it('retains earlier tools beside an unreadable future-owned response', async () => {
      const sessionId = 'future-unreadable-owned-response';
      const responseId = 'unreadable-future-owned-response';
      seedPersisted([
        {
          ...persistedRec(sessionId, 100, true),
          project,
          startTime: futureStart,
          timestamp: futureEnd,
          runScoped: true,
          requestExecutionIds: [responseId],
          successfulRequestExecutionIds: [responseId],
        },
      ]);
      const file = writeSessionTranscript(project, sessionId, {
        day: '2026-07-02',
        durationMs: 100,
      });
      appendNativeToolCall(file, sessionId, '2026-07-02T00:01:00.000Z', 4, 2);
      appendNativeResponse(file, sessionId, 'not-a-timestamp', responseId, 100);

      const records = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt,
      });
      expect(records).toHaveLength(2);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(futureEnd);
      try {
        expect(aggregateUsage(records, 'all')).toMatchObject({
          totalRequests: 1,
          tools: { totalCalls: 1 },
          files: { linesAdded: 4, linesRemoved: 2 },
          models: { 'qwen-max': { requests: 1, totalTokens: 100 } },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】未来 run の開始時刻が負の値でも、それより古い独立した利用量を消さないこと（窓が過去全体に広がるのを防ぐ）。
    it('does not let a negative future start erase older independent usage', async () => {
      const sessionId = 'future-negative-start';
      seedPersisted([
        {
          ...futureWithOneTool(sessionId),
          startTime: -1,
          durationMs: NaN,
        },
      ]);
      const file = writeSessionTranscript(project, sessionId, {
        day: '2026-07-02',
        durationMs: 100,
        tokens: 100,
        executionId: 'independent-before-negative-start',
      });
      appendNativeToolCall(file, sessionId, '2026-07-02T00:01:00.000Z', 4, 2);
      const records = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt,
      });
      expect(records).toHaveLength(2);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(futureEnd);
      try {
        expect(aggregateUsage(records, 'all')).toMatchObject({
          totalRequests: 2,
          tools: { totalCalls: 2 },
          files: { linesAdded: 11, linesRemoved: 5 },
          models: { 'qwen-max': { requests: 2, totalTokens: 200 } },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】時刻を確定できない独立したツール呼び出しは、所有を推定せず残すこと（消すよりは数える保守的な方針）。
    it('keeps independent tools whose timestamps cannot be established', async () => {
      const sessionId = 'future-tool-unknown-timestamp';
      const readAt = Date.parse('2026-07-02T00:02:20.000Z');
      seedPersisted([
        {
          ...persistedRec(sessionId, 100, true),
          project: '/repro/project',
          startTime: NaN,
          timestamp: readAt + 60_000,
          runScoped: true,
          requestExecutionIds: ['unknown-clock-owned-response'],
          successfulRequestExecutionIds: ['unknown-clock-owned-response'],
        },
      ]);
      const file = writeTranscript('future-tool-unknown-timestamp', sessionId, {
        cwd: '/repro/project',
        day: '2026-07-02',
        durationMs: 100,
        tokens: 100,
        executionId: 'unknown-clock-owned-response',
      });
      appendNativeToolCall(file, sessionId, 'not-a-timestamp', 4, 2);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(readAt);
      try {
        const records = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
        expect(records).toHaveLength(2);
        vi.setSystemTime(readAt + 60_000);
        expect(aggregateUsage(records, 'all')).toMatchObject({
          tools: { totalCalls: 1 },
          files: { linesAdded: 4, linesRemoved: 2 },
          models: { 'qwen-max': { requests: 1, totalTokens: 100 } },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】古い API 応答は残し、未来 run が既に記録しているツール呼び出しは重複させないこと。
    it('keeps an older API response without duplicating future tools', async () => {
      const sessionId = 'future-mixed-owned-tools';
      seedPersisted([futureWithOneTool(sessionId)]);
      const file = writeTranscript('future-mixed-owned-tools', sessionId, {
        cwd: project,
        day: '2026-07-02',
        durationMs: 100,
        tokens: 100,
        executionId: 'older-independent-response',
      });
      appendNativeResponse(
        file,
        sessionId,
        new Date(readAt + 10_000).toISOString(),
        'future-owned-response',
        100,
      );
      appendNativeToolCall(
        file,
        sessionId,
        new Date(readAt + 20_000).toISOString(),
        7,
        3,
      );
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(readAt);
      try {
        const records = await loadUsageHistoryWithLive({
          sinceMs: 0,
          readAt,
        });
        expect(records).toHaveLength(2);
        vi.setSystemTime(futureEnd);
        expect(aggregateUsage(records, 'all')).toMatchObject({
          totalRequests: 2,
          tools: { totalCalls: 1 },
          files: { linesAdded: 7, linesRemoved: 3 },
          models: { 'qwen-max': { totalTokens: 200, requests: 2 } },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】古いツール呼び出しは残し、未来 run と重複するツール呼び出しだけを除外すること。
    it('retains older tools while excluding duplicate future tools', async () => {
      const sessionId = 'future-owned-tools-older-tools';
      seedPersisted([futureWithOneTool(sessionId)]);
      const file = writeTranscript(
        'future-owned-tools-older-tools',
        sessionId,
        {
          cwd: project,
          day: '2026-07-02',
          durationMs: 100,
        },
      );
      appendNativeToolCall(file, sessionId, '2026-07-02T00:01:00.000Z', 4, 2);
      appendNativeResponse(
        file,
        sessionId,
        new Date(readAt + 10_000).toISOString(),
        'future-owned-response',
        100,
      );
      appendNativeToolCall(
        file,
        sessionId,
        new Date(readAt + 20_000).toISOString(),
        7,
        3,
      );
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(readAt);
      try {
        const records = await loadUsageHistoryWithLive({
          sinceMs: 0,
          readAt,
        });
        expect(records).toHaveLength(2);
        vi.setSystemTime(futureEnd);
        expect(aggregateUsage(records, 'all')).toMatchObject({
          totalRequests: 1,
          tools: { totalCalls: 2 },
          files: { linesAdded: 11, linesRemoved: 5 },
          models: { 'qwen-max': { totalTokens: 100, requests: 1 } },
        });
      } finally {
        vi.useRealTimers();
      }
    });
    // 【補足】startTime が不正でも、有効な durationMs（終了時刻 − 継続時間）から未来 run の窓を求めてツールを区切ること。
    it('uses a valid duration to bound future tools when startTime is invalid', async () => {
      const sessionId = 'future-tool-derived-clock';
      seedPersisted([{ ...futureWithOneTool(sessionId), startTime: NaN }]);
      const file = writeSessionTranscript(project, sessionId, {
        day: '2026-07-02',
        durationMs: 100,
      });
      appendNativeToolCall(file, sessionId, '2026-07-02T00:01:00.000Z', 4, 2);
      appendNativeResponse(
        file,
        sessionId,
        new Date(readAt + 10_000).toISOString(),
        'future-owned-response',
        100,
      );
      appendNativeToolCall(
        file,
        sessionId,
        new Date(readAt + 20_000).toISOString(),
        7,
        3,
      );
      const records = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt,
      });
      expect(records).toHaveLength(2);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(futureEnd);
      try {
        expect(aggregateUsage(records, 'all')).toMatchObject({
          totalRequests: 1,
          tools: { totalCalls: 2 },
          files: { linesAdded: 11, linesRemoved: 5 },
          models: { 'qwen-max': { totalTokens: 100, requests: 1 } },
        });
      } finally {
        vi.useRealTimers();
      }
    });

    // 【補足】有効な時間窓がない未来 run については、ツール呼び出しの所有を推定しない（除外しない）こと。
    it('does not infer tool ownership without a valid future time window', async () => {
      const sessionId = 'future-tool-no-valid-clock';
      seedPersisted([
        {
          ...futureWithOneTool(sessionId),
          startTime: NaN,
          durationMs: NaN,
        },
      ]);
      const file = writeSessionTranscript(project, sessionId, {
        day: '2026-07-02',
        durationMs: 100,
      });
      appendNativeToolCall(
        file,
        sessionId,
        new Date(readAt + 20_000).toISOString(),
        7,
        3,
      );
      const records = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt,
      });
      expect(records).toHaveLength(2);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(futureEnd);
      try {
        expect(aggregateUsage(records, 'all')).toMatchObject({
          tools: { totalCalls: 2 },
          files: { linesAdded: 14, linesRemoved: 6 },
          models: { 'qwen-max': { totalTokens: 100, requests: 1 } },
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // 【補足】古い補完用の再生（supplemental replay）は、検証済みのプロジェクトパスにあるトランスクリプトだけに限定すること。
  // 同じ sessionId の別プロジェクトのトランスクリプトを補完分として取り込まない。
  it('restricts old supplemental replay to the verified project path', async () => {
    const sessionId = 'supplemental-same-session-other-project';
    const project = '/supplemental/session-a';
    const otherProject = '/supplemental/session-b';
    const readAt = Date.parse('2026-07-02T00:02:20.000Z');
    const responseId = 'supplemental-project-a-response';
    seedPersisted([
      {
        ...persistedRec(sessionId, 100, true),
        project,
        startTime: readAt - 60_000,
        timestamp: readAt + 60_000,
        runScoped: true,
        requestExecutionIds: [responseId],
        successfulRequestExecutionIds: [responseId],
      },
    ]);
    const otherFile = writeSessionTranscript(otherProject, sessionId, {
      day: '2026-06-11',
      durationMs: 100,
      tokens: 1000,
      executionId: 'other-project-response',
    });
    const oldTime = (readAt - 100 * DAY) / 1000;
    fs.utimesSync(otherFile, oldTime, oldTime);
    const open = vi.spyOn(fs.promises, 'open');
    try {
      const bounded = await loadUsageHistoryWithLive({ readAt });
      expect(bounded).toMatchObject([
        { project, models: { 'qwen-max': { totalTokens: 100 } } },
      ]);
      expect(
        open.mock.calls.filter(([file]) => file === otherFile),
      ).toHaveLength(0);

      const unbounded = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt,
      });
      expect(totalTokensOf(aggregateUsage(unbounded, 'all'))).toBe(1100);
      expect(
        unbounded.find((record) => record.project === otherProject),
      ).toMatchObject({ transcriptRebuild: true });
      expect(usageLines()).toHaveLength(1);
    } finally {
      open.mockRestore();
    }
  });

  // 【補足】補完対象のトランスクリプトでも、実際のヘッダーが別プロジェクトを示すなら拒否すること。
  it('rejects a supplemental transcript whose real header owns another project', async () => {
    const sessionId = 'supplemental-header-project-mismatch';
    const project = '/supplemental/header-a';
    const headerProject = '/supplemental/header-b';
    const file = new SessionService(project, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(sessionId);
    const readAt = Date.parse('2026-07-02T00:02:20.000Z');
    seedPersisted([
      {
        ...persistedRec(sessionId, 100, true),
        project,
        startTime: readAt - 60_000,
        timestamp: readAt + 60_000,
        runScoped: true,
        requestExecutionIds: ['header-owned-future-response'],
        successfulRequestExecutionIds: ['header-owned-future-response'],
      },
    ]);
    const actual = writeTranscript(
      path.basename(path.dirname(path.dirname(file))),
      sessionId,
      {
        cwd: headerProject,
        day: '2026-06-11',
        durationMs: 100,
        tokens: 1000,
        executionId: 'mismatched-project-response',
      },
    );
    const oldTime = (readAt - 100 * DAY) / 1000;
    fs.utimesSync(actual, oldTime, oldTime);
    const open = vi.spyOn(fs.promises, 'open');
    try {
      const records = await loadUsageHistoryWithLive({ readAt });
      expect(open.mock.calls.some(([path]) => path === file)).toBe(true);
      expect(records).toMatchObject([
        { project, models: { 'qwen-max': { totalTokens: 100 } } },
      ]);
      expect(usageLines()).toHaveLength(1);
    } finally {
      open.mockRestore();
    }
  });

  // 【補足】サニタイズ後のパスが共有される（衝突する）場合、どちらのプロジェクトかを推測で選ばないこと。
  it('does not select between projects on a shared sanitized supplemental path', async () => {
    const sessionId = 'supplemental-colliding-path';
    const projectA = '/supplemental/project!same';
    const projectB = '/supplemental/project@same';
    const file = new SessionService(projectA, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(sessionId);
    expect(
      new SessionService(projectB, {
        runtimeBaseDir: process.env['QWEN_HOME']!,
      }).getSessionTranscriptPath(sessionId),
    ).toBe(file);
    const readAt = Date.parse('2026-07-02T00:02:20.000Z');
    const records = [100, 200].map((totalTokens, index) => ({
      ...persistedRec(sessionId, totalTokens, true),
      project: index === 0 ? projectA : projectB,
      startTime: readAt - 60_000,
      timestamp: readAt + 60_000,
      runScoped: true as const,
      requestExecutionIds: [`colliding-future-response-${index}`],
      successfulRequestExecutionIds: [`colliding-future-response-${index}`],
    }));
    seedPersisted(records);
    writeTranscript(
      path.basename(path.dirname(path.dirname(file))),
      sessionId,
      {
        cwd: projectB,
        day: '2026-06-11',
        durationMs: 100,
        tokens: 1000,
        executionId: 'colliding-path-older-response',
      },
    );
    const oldTime = (readAt - 100 * DAY) / 1000;
    fs.utimesSync(file, oldTime, oldTime);
    const open = vi.spyOn(fs.promises, 'open');
    try {
      const bounded = await loadUsageHistoryWithLive({ readAt });
      expect(totalTokensOf(aggregateUsage(bounded, 'all'))).toBe(300);
      expect(open.mock.calls.some(([path]) => path === file)).toBe(false);

      const unbounded = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt,
      });
      expect(totalTokensOf(aggregateUsage(unbounded, 'all'))).toBe(1300);
      expect(usageLines()).toHaveLength(2);
    } finally {
      open.mockRestore();
    }
  });

  // 【補足】サニタイズ後のパスが衝突するとき、キャッシュにある未検証のプロジェクト情報を信用しないこと。
  it('does not trust an unverified cached project when sanitized paths collide', async () => {
    const sessionId = 'cold-cache-sanitized-project-collision';
    const projectA = '/supplemental/cold!project';
    const projectB = '/supplemental/cold@project';
    const readAt = Date.parse('2026-07-02T00:02:20.000Z');
    seedPersisted([
      {
        ...persistedRec(sessionId, 100),
        project: projectA,
        startTime: readAt - 70_000,
        timestamp: readAt - 60_000,
      },
    ]);
    const file = new SessionService(projectA, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    }).getSessionTranscriptPath(sessionId);
    expect(
      new SessionService(projectB, {
        runtimeBaseDir: process.env['QWEN_HOME']!,
      }).getSessionTranscriptPath(sessionId),
    ).toBe(file);
    writeTranscript(
      path.basename(path.dirname(path.dirname(file))),
      sessionId,
      {
        cwd: projectB,
        day: '2026-07-02',
        durationMs: 100,
        tokens: 300,
      },
    );
    const open = vi.spyOn(fs.promises, 'open');
    try {
      const first = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt,
      });
      const second = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt,
      });
      for (const records of [first, second]) {
        expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(400);
        expect(
          records.find((record) => record.project === projectB),
        ).toMatchObject({ transcriptRebuild: true });
      }
      expect(open.mock.calls.filter(([path]) => path === file)).toHaveLength(2);
    } finally {
      open.mockRestore();
    }
  });

  // 【補足】2 つの未来所有 run の間（どちらの窓にも入らない時間帯）にある独立した活動は残すこと。
  it('retains independent activity between two future-owned runs', async () => {
    const sessionId = 'future-owned-run-gaps';
    const project = '/future/owned-run-gaps';
    const at = (minute: number, second = 0) =>
      Date.parse(
        `2026-07-02T00:0${minute}:${String(second).padStart(2, '0')}.000Z`,
      );
    const readAt = at(1, 30);
    seedPersisted([
      {
        ...persistedRec(sessionId, 100, true),
        project,
        startTime: at(2),
        timestamp: at(3),
        runScoped: true,
        requestExecutionIds: ['future-gap-first'],
        successfulRequestExecutionIds: ['future-gap-first'],
      },
      {
        ...persistedRec(sessionId, 100, true),
        project,
        startTime: at(5),
        timestamp: at(6),
        runScoped: true,
        requestExecutionIds: ['future-gap-second'],
        successfulRequestExecutionIds: ['future-gap-second'],
      },
    ]);
    const file = writeTranscript('future-owned-run-gaps', sessionId, {
      cwd: project,
      day: '2026-07-02',
      durationMs: 100,
      tokens: 100,
      executionId: 'before-future-gaps',
      assistant: true,
    });
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:02:30.000Z',
      'future-gap-first',
      100,
    );
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:05:30.000Z',
      'future-gap-second',
      100,
    );
    const gapEvent = {
      sessionId,
      cwd: project,
      timestamp: '2026-07-02T00:04:00.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': '2026-07-02T00:04:00.000Z',
          response_id: 'between-future-gaps',
          execution_id: 'between-future-gaps',
          model: 'qwen-max',
          input_token_count: 125,
          output_token_count: 0,
          cached_content_token_count: 0,
          thoughts_token_count: 0,
          total_token_count: 125,
        },
      },
    };
    fs.appendFileSync(file, `${JSON.stringify(gapEvent)}\n`);
    appendNativeToolCall(
      file,
      sessionId,
      '2026-07-02T00:04:00.000Z',
      4,
      2,
      '2026-07-02T00:02:30.000Z',
    );
    const withinFuture = structuredClone(gapEvent);
    withinFuture.timestamp = '2026-07-02T00:02:40.000Z';
    const uiEvent = withinFuture.systemPayload.uiEvent;
    uiEvent['event.timestamp'] = withinFuture.timestamp;
    uiEvent.execution_id = 'independent-inside-future-window';
    uiEvent.response_id = uiEvent.execution_id;
    uiEvent.model = 'qwen-turbo';
    uiEvent.input_token_count = 200;
    uiEvent.total_token_count = 200;
    fs.appendFileSync(file, `${JSON.stringify(withinFuture)}\n`);

    const records = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at(7));
    try {
      expect(aggregateUsage(records, 'all')).toMatchObject({
        totalRequests: 5,
        tools: { totalCalls: 1 },
        models: { 'qwen-turbo': { totalTokens: 200 } },
        files: { linesAdded: 4, linesRemoved: 2 },
      });
      expect(
        buildUsageDashboard(records, { range: 'all' }, new Map()).summary,
      ).toMatchObject({
        totalTokens: 625,
        requests: 5,
        toolCalls: 1,
        linesAdded: 4,
        linesRemoved: 2,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】順序の狂った所有済み応答の横にある、窓の隙間（gap）の独立したツール呼び出しは残すこと。
  it('keeps an independent gap tool beside an out-of-order owned response', async () => {
    const sessionId = 'future-out-of-order-gap-tool';
    const project = '/future/out-of-order-gap-tool';
    const readAt = Date.parse('2026-07-02T00:01:40.000Z');
    const gapToolAt = Date.parse('2026-07-02T00:04:00.000Z');
    seedPersisted([
      {
        ...persistedRec(sessionId, 100, true),
        project,
        startTime: Date.parse('2026-07-02T00:02:00.000Z'),
        timestamp: Date.parse('2026-07-02T00:03:00.000Z'),
        runScoped: true,
        requestExecutionIds: ['out-of-order-owned-response'],
      },
      {
        ...persistedRec(sessionId, 100, true),
        project,
        startTime: Date.parse('2026-07-02T00:05:00.000Z'),
        timestamp: Date.parse('2026-07-02T00:06:00.000Z'),
        runScoped: true,
        requestExecutionIds: ['second-owned-response'],
      },
    ]);
    const file = writeTranscript(sessionId, sessionId, {
      cwd: project,
      day: '2026-07-02',
      durationMs: 100,
    });
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:01:30.000Z',
      'out-of-order-owned-response',
      100,
    );
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:05:30.000Z',
      'second-owned-response',
      100,
    );
    appendNativeToolCall(file, sessionId, '2026-07-02T00:04:00.000Z', 4, 2);

    const records = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(gapToolAt + 180_000);
    try {
      expect(aggregateUsage(records, 'all')).toMatchObject({
        totalRequests: 2,
        tools: { totalCalls: 1 },
        files: { linesAdded: 4, linesRemoved: 2 },
      });
      expect(
        buildUsageDashboard(records, { range: 'all' }, new Map()).summary,
      ).toMatchObject({ toolCalls: 1, linesAdded: 4, linesRemoved: 2 });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】入れ子になった未来 run の窓の中でも、どの run の ID にも属さない独立した応答は残すこと。
  it('keeps an independent response inside nested future windows', async () => {
    const sessionId = 'nested-future-owned-windows';
    const project = '/future/nested-windows';
    const readAt = Date.parse('2026-07-02T00:02:30.000Z');
    const futureRun = (id: string, startTime: string, endTime: string) => ({
      ...persistedRec(sessionId, 100, true),
      project,
      startTime: Date.parse(startTime),
      timestamp: Date.parse(endTime),
      runScoped: true,
      requestExecutionIds: [id],
      successfulRequestExecutionIds: [id],
    });
    seedPersisted([
      futureRun(
        'outer-future-window',
        '2026-07-02T00:02:00.000Z',
        '2026-07-02T00:10:00.000Z',
      ),
      futureRun(
        'inner-future-window',
        '2026-07-02T00:04:00.000Z',
        '2026-07-02T00:06:00.000Z',
      ),
    ]);
    const file = writeTranscript('nested-future-windows', sessionId, {
      cwd: project,
      day: '2026-07-02',
      durationMs: 100,
    });
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:02:30.000Z',
      'outer-future-window',
      100,
    );
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:04:30.000Z',
      'inner-future-window',
      100,
    );
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:08:00.000Z',
      'independent-nested-response',
      50,
    );

    const records = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
    expect(records).toHaveLength(3);
    expect(
      records.some((record) =>
        record.requestExecutionIds?.includes('independent-nested-response'),
      ),
    ).toBe(true);
    expect(aggregateUsage(records, 'all')).toMatchObject({
      totalRequests: 3,
      models: { 'qwen-max': { totalTokens: 250 } },
    });
  });

  // 【補足】終了時刻が無制限（unbounded）の未来 run より後にある独立した応答も残すこと。
  it('keeps an independent response past an unbounded future run', async () => {
    const sessionId = 'unbounded-future-window';
    const project = '/future/unbounded-window';
    const futureRun = (id: string, startTime: string, endTime: string) => ({
      ...persistedRec(sessionId, 100, true),
      project,
      startTime: Date.parse(startTime),
      timestamp: Date.parse(endTime),
      runScoped: true,
      requestExecutionIds: [id],
      successfulRequestExecutionIds: [id],
    });
    seedPersisted([
      futureRun(
        'bounded-future-run',
        '2026-07-02T00:02:00.000Z',
        '2026-07-02T00:06:00.000Z',
      ),
      {
        ...futureRun(
          'unbounded-future-run',
          '2026-07-02T00:04:00.000Z',
          '2026-07-02T00:10:00.000Z',
        ),
        startTime: Number.NaN,
        durationMs: Number.NaN,
      },
    ]);
    const file = writeTranscript('unbounded-future-window', sessionId, {
      cwd: project,
      day: '2026-07-02',
      durationMs: 100,
    });
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:02:30.000Z',
      'bounded-future-run',
      100,
    );
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:04:30.000Z',
      'unbounded-future-run',
      100,
    );
    appendNativeResponse(
      file,
      sessionId,
      '2026-07-02T00:08:00.000Z',
      'independent-unbounded-response',
      50,
    );

    const records = await loadUsageHistoryWithLive({
      sinceMs: 0,
      readAt: Date.parse('2026-07-02T00:02:30.000Z'),
    });
    expect(records).toHaveLength(3);
    expect(
      records.some(
        (record) =>
          record.transcriptSupplement === true &&
          record.requestExecutionIds?.includes(
            'independent-unbounded-response',
          ),
      ),
    ).toBe(true);
    expect(aggregateUsage(records, 'all')).toMatchObject({
      totalRequests: 3,
      models: { 'qwen-max': { totalTokens: 250 } },
    });
  });

  // 【補足】it.each でオブジェクト配列を渡し、タイトルの $includeIndependent / $reverse にその値が埋め込まれる。
  // 所有済みの応答は 1 回だけ数え、遅れて来た独立応答は（入力順を逆にしても）残すことを検証する。
  it.each([
    { includeIndependent: true, reverse: false },
    { includeIndependent: true, reverse: true },
    { includeIndependent: false, reverse: false },
  ])(
    'keeps owned responses singular and late independent responses (independent=$includeIndependent, reverse=$reverse)',
    async ({ includeIndependent, reverse }) => {
      const sessionId = 'unbounded-owned-supplement';
      const project = '/future/unbounded-owned-supplement';
      const futureRun = (id: string, startTime: string, endTime: string) => ({
        ...persistedRec(sessionId, 100, true),
        project,
        startTime: Date.parse(startTime),
        timestamp: Date.parse(endTime),
        runScoped: true,
        requestExecutionIds: [id],
        successfulRequestExecutionIds: [id],
      });
      seedPersisted([
        futureRun(
          'bounded-future-run',
          '2026-07-02T00:02:00.000Z',
          '2026-07-02T00:06:00.000Z',
        ),
        {
          ...futureRun(
            'unbounded-future-run',
            '2026-07-02T00:04:00.000Z',
            '2026-07-02T00:10:00.000Z',
          ),
          startTime: Number.NaN,
          durationMs: Number.NaN,
        },
      ]);
      const file = writeTranscript('unbounded-owned-supplement', sessionId, {
        cwd: project,
        day: '2026-07-02',
        durationMs: 100,
      });
      appendNativeResponse(
        file,
        sessionId,
        '2026-07-02T00:02:30.000Z',
        'bounded-future-run',
        100,
      );
      const events = [
        {
          id: 'unbounded-future-run',
          timestamp: '2026-07-02T00:07:00.000Z',
          tokens: 100,
        },
        ...(includeIndependent
          ? [
              {
                id: 'independent-unbounded-response',
                timestamp: '2026-07-02T00:08:00.000Z',
                tokens: 50,
              },
            ]
          : []),
      ];
      if (reverse) events.reverse();
      for (const event of events) {
        appendNativeResponse(
          file,
          sessionId,
          event.timestamp,
          event.id,
          event.tokens,
        );
      }

      const records = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt: Date.parse('2026-07-02T00:02:30.000Z'),
      });
      expect(records).toHaveLength(2 + Number(includeIndependent));
      expect(aggregateUsage(records, 'all')).toMatchObject({
        totalRequests: 2 + Number(includeIndependent),
        models: {
          'qwen-max': { totalTokens: 200 + (includeIndependent ? 50 : 0) },
        },
      });
      expect(
        records
          .filter((record) => record.transcriptSupplement === true)
          .flatMap((record) => record.requestExecutionIds ?? []),
      ).not.toContain('unbounded-future-run');

      const endedReplay = await loadUsageHistoryWithLive({
        includePersistedRecords: false,
        sinceMs: 0,
        readAt: Date.parse('2026-07-02T00:11:00.000Z'),
      });
      expect(endedReplay).toHaveLength(1);
      expect(endedReplay[0]?.transcriptRebuild).toBe(true);
      expect(endedReplay[0]?.transcriptSupplement).not.toBe(true);
      expect(endedReplay[0]?.requestExecutionIds).toEqual(
        expect.arrayContaining([
          'bounded-future-run',
          'unbounded-future-run',
          ...(includeIndependent ? ['independent-unbounded-response'] : []),
        ]),
      );
      expect(aggregateUsage(endedReplay, 'all')).toMatchObject({
        sessionCount: 1,
        totalRequests: 2 + Number(includeIndependent),
        models: {
          'qwen-max': { totalTokens: 200 + (includeIndependent ? 50 : 0) },
        },
      });
    },
  );

  // 【補足】トランスクリプト全体の再構築スナップショット（whole）が、別 ID を持つ独立した末尾の補完分（tail）を消さないこと。
  // dedupBySessionId は同一セッションの重複を除く関数で、ここでは結果が [independentTail] になることを固定している。
  it('does not let a whole replay snapshot erase an independent tail', () => {
    const whole = {
      ...persistedRec('whole-tail-coverage', 200),
      transcriptRebuild: true,
      requestExecutionIds: ['whole-response'],
    };
    const independentTail = {
      ...whole,
      transcriptSupplement: true,
      requestExecutionIds: ['independent-tail'],
    };
    expect(
      dedupBySessionId([
        { ...whole, models: structuredClone(whole.models) },
        { ...independentTail, models: structuredClone(whole.models) },
      ]),
    ).toEqual([independentTail]);
  });

  // 【補足】実行 ID が配列でない（文字列・配列風オブジェクト）・重複を含むなど不正な形でも、
  // 「同じ ID だから重複」と楽観的に判断せず保守的に扱うこと（結果は tail のみ）。
  it.each([
    ['string tail', 'whole-response', false],
    ['array-like tail', { 0: 'whole-response', length: 1 }, false],
    ['duplicate tail', ['whole-response', 'whole-response'], false],
    ['array-like whole', { 0: 'whole-response', length: 1 }, true],
  ] as const)(
    'keeps a %s execution identity conservative',
    (_kind, requestIds, malformedWhole) => {
      const whole = {
        ...persistedRec('whole-tail-coverage', 200),
        transcriptRebuild: true,
        requestExecutionIds: (malformedWhole
          ? requestIds
          : ['whole-response']) as unknown as string[],
      };
      const tail = {
        ...whole,
        transcriptSupplement: true,
        requestExecutionIds: (malformedWhole
          ? ['whole-response']
          : requestIds) as unknown as string[],
        models: structuredClone(whole.models),
      };
      expect(dedupBySessionId([whole, tail])).toEqual([tail]);
    },
  );

  // 【補足】応答を所有していた未来スナップショットが削除された後は、その応答をトランスクリプトから再生して数えること。
  it('replays a response after its future-owner snapshot is removed', async () => {
    const sessionId = 'future-owner-cache-removal';
    const project = '/future/owner-cache-removal';
    const readAt = Date.parse('2026-07-02T00:02:20.000Z');
    seedPersisted([
      {
        ...persistedRec(sessionId, 100),
        project,
        startTime: readAt,
        timestamp: readAt + 60_000,
        runScoped: true,
        requestExecutionIds: ['removed-future-response'],
        successfulRequestExecutionIds: ['removed-future-response'],
      },
    ]);
    writeTranscript('future-owner-cache-removal', sessionId, {
      cwd: project,
      day: '2026-07-02',
      durationMs: 100,
      tokens: 100,
      executionId: 'removed-future-response',
    });

    const cached = await loadUsageHistoryWithLive({ sinceMs: 0, readAt });
    expect(cached).toHaveLength(1);
    fs.rmSync(usagePath());
    const afterRemoval = await loadUsageHistoryWithLive({
      sinceMs: 0,
      readAt,
    });
    expect(afterRemoval).toHaveLength(1);
    expect(totalTokensOf(aggregateUsage(afterRemoval, 'all'))).toBe(100);
    expect(afterRemoval[0]?.requestExecutionIds).toEqual([
      'removed-future-response',
    ]);
  });

  // 【補足】未来に終わる run の再生所有関係（どの応答をどの run が持つか）を保持すること。
  it('preserves replay ownership for a future-ended run', async () => {
    const sessionId = 'future-ended-owned-session';
    const project = '/repro/project';
    const futureResponse = 'future-response';
    const now = Date.parse('2026-07-02T00:02:20.000Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    seedPersisted([
      {
        ...persistedRec(sessionId, 100),
        project,
        startTime: now,
        timestamp: now + 60_000,
        durationMs: 60_000,
        runScoped: true,
        requestExecutionIds: [futureResponse],
        successfulRequestExecutionIds: [futureResponse],
      },
    ]);
    writeTranscript('future-owned-session', sessionId, {
      cwd: project,
      day: '2026-07-02',
      durationMs: 1000,
      tokens: 100,
      executionId: futureResponse,
    });
    const oldSession = 'unrelated-old-session';
    const oldFile = writeTranscript('unrelated-old-session', oldSession, {
      cwd: '/unrelated/old-project',
      day: '2026-05-01',
      durationMs: 1000,
      tokens: 200,
      executionId: 'unrelated-old-response',
    });
    const oldTime = now - 60 * DAY;
    fs.utimesSync(oldFile, new Date(oldTime), new Date(oldTime));
    const open = vi.spyOn(fs.promises, 'open');
    try {
      expect(await loadUsageHistory()).toHaveLength(1);
      expect(await loadUsageHistoryWithLive()).toHaveLength(1);
      expect(
        open.mock.calls.filter(([file]) =>
          String(file).endsWith(`${oldSession}.jsonl`),
        ),
      ).toHaveLength(0);
      expect(usageLines()).toHaveLength(1);
      const sources = await loadUsageDashboardSources();
      expect(
        buildUsageDashboard(
          sources.records,
          { range: 'all' },
          sources.ledgerDaily,
          sources.runtimeScopes,
        ).summary,
      ).toMatchObject({
        totalTokens: 100,
        requests: 1,
        sessions: 0,
        toolCalls: 0,
      });
      // Explicit unbounded discovery still finds unrelated daemon history,
      // but does not resurrect the future-owned response.
      // 明示的な無制限の探索は、無関係なデーモンの履歴は引き続き見つけるが、
      // 未来所有の応答を復活（二重計上）させはしない。
      const unbounded = await loadUsageHistoryWithLive({ sinceMs: 0 });
      expect(unbounded).toHaveLength(2);
      expect(
        unbounded.find((record) => record.sessionId === oldSession),
      ).toMatchObject({ transcriptRebuild: true });
      const retainedFuture = unbounded.find(
        (record) => record.sessionId === sessionId,
      );
      expect(retainedFuture).toMatchObject({
        timestamp: now + 60_000,
        requestExecutionIds: [futureResponse],
      });
      expect(retainedFuture?.transcriptRebuild).not.toBe(true);
    } finally {
      open.mockRestore();
      vi.useRealTimers();
    }
  });

  // 【補足】未来所有の再生があっても、無関係なトランスクリプトのキャッシュは温かいまま（再読み込みされない）であること。
  it('keeps unrelated transcript caches warm beside a future-owned replay', async () => {
    const futureSession = 'cache-future-owner';
    const otherSession = 'cache-future-unrelated';
    const futureProject = '/cache/future-owner';
    const otherProject = '/cache/future-unrelated';
    const readAt = Date.parse('2026-07-02T00:02:20.000Z');
    const responseId = 'cache-future-owned-response';
    seedPersisted([
      {
        ...persistedRec(futureSession, 100, true),
        project: futureProject,
        startTime: readAt - 10_000,
        timestamp: readAt + 60_000,
        runScoped: true,
        requestExecutionIds: [responseId],
        successfulRequestExecutionIds: [responseId],
      },
    ]);
    writeSessionTranscript(futureProject, futureSession, {
      day: '2026-07-02',
      durationMs: 100,
      tokens: 100,
      executionId: responseId,
    });
    const otherFile = writeSessionTranscript(otherProject, otherSession, {
      day: '2026-07-02',
      durationMs: 100,
      tokens: 300,
      executionId: 'cache-unrelated-response',
    });
    const open = vi.spyOn(fs.promises, 'open');
    try {
      const first = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt,
      });
      const second = await loadUsageHistoryWithLive({
        sinceMs: 0,
        readAt,
      });
      expect(second).toEqual(first);
      expect(totalTokensOf(aggregateUsage(second, 'all'))).toBe(400);
      expect(
        open.mock.calls.filter(([file]) => file === otherFile),
      ).toHaveLength(1);
      expect(usageLines()).toHaveLength(1);
    } finally {
      open.mockRestore();
    }
  });

  // 【補足】永続化レコードのないプロジェクトのトランスクリプトも、ライブ読み込みをまたいでキャッシュが効き続けること。
  it('keeps an unrecorded project transcript warm across live reads', async () => {
    const sessionId = 'unrecorded-project-cache';
    const persisted = {
      ...runRec(
        sessionId,
        200,
        Date.parse('2026-07-01T01:00:00.000Z'),
        Date.parse('2026-07-01T02:00:00.000Z'),
      ),
      project: '/cache-known/project-a',
    };
    const transcript = writeTranscript('cache-unknown-b', sessionId, {
      cwd: '/cache-known/project-b',
      day: '2026-07-01',
      durationMs: 1000,
      executionId: 'unknown-project-response',
      tokens: 400,
    });
    const open = vi.spyOn(fs.promises, 'open');
    try {
      const first = await loadUsageHistoryWithLive({
        sinceMs: 0,
        persistedRecords: [persisted],
      });
      const opensBeforeSecondRead = open.mock.calls.filter(([file]) =>
        String(file).endsWith(`${sessionId}.jsonl`),
      ).length;
      expect(opensBeforeSecondRead).toBeGreaterThan(0);
      const second = await loadUsageHistoryWithLive({
        sinceMs: 0,
        persistedRecords: [persisted],
      });
      const opensAfterSecondRead = open.mock.calls.filter(([file]) =>
        String(file).endsWith(`${sessionId}.jsonl`),
      ).length;
      expect(opensAfterSecondRead).toBe(opensBeforeSecondRead);
      expect(second).toEqual(first);
      expect(fs.readFileSync(transcript, 'utf8')).toContain(
        'unknown-project-response',
      );
    } finally {
      open.mockRestore();
    }
  });

  // 【補足】以前の再構築の後に追加された、デーモンの実際の活動（新しい応答）も取りこぼさず数えること。
  it('keeps later real daemon activity after an earlier reconstruction', async () => {
    const sessionId = '77777777-7777-4777-8777-777777777777';
    const project = '/live/project';
    const service = new SessionService(project, {
      runtimeBaseDir: process.env['QWEN_HOME']!,
    });
    const filePath = service.getSessionTranscriptPath(sessionId);
    writeTranscript(
      path.basename(path.dirname(path.dirname(filePath))),
      sessionId,
      {
        cwd: project,
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 1000,
        assistant: true,
      },
    );
    expect(totalTokensOf(aggregateUsage(await loadUsageHistory(), 'all'))).toBe(
      1000,
    );
    const response = {
      sessionId,
      cwd: project,
      uuid: 'late-response-event',
      parentUuid: 'u2',
      timestamp: '2026-06-13T00:01:00.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': '2026-06-13T00:01:00.000Z',
          response_id: 'late-response',
          execution_id: 'late-execution',
          prompt_id: 'late-prompt',
          model: 'qwen-max',
          duration_ms: 1200,
          input_token_count: 300,
          output_token_count: 150,
          cached_content_token_count: 0,
          thoughts_token_count: 50,
          total_token_count: 500,
        },
      },
    };
    fs.appendFileSync(
      filePath,
      `${JSON.stringify(response)}\n${JSON.stringify({
        sessionId,
        cwd: project,
        uuid: 'late-assistant',
        parentUuid: 'late-response-event',
        timestamp: '2026-06-13T00:02:00.000Z',
        type: 'assistant',
        message: { role: 'assistant', content: 'Later' },
      })}\n`,
    );

    expect(fs.readFileSync(filePath, 'utf8')).toContain('late-response');
    const originalOpen = fs.promises.open;
    const opened: string[] = [];
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
      file: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      opened.push(String(file));
      return originalOpen(file, flags as number, mode);
    }) as typeof fs.promises.open);
    const preparedBeforeMerge =
      await prepareUsageBeforeTranscriptDeletion(filePath);
    const afterAppend = await loadUsageHistoryWithLive({ sinceMs: 0 });
    try {
      expect(preparedBeforeMerge).not.toBeNull();
      expect(preparedBeforeMerge?.record?.models['qwen-max']?.totalTokens).toBe(
        1500,
      );
      expect(opened).toContain(filePath);
      expect(afterAppend).toEqual([preparedBeforeMerge!.record]);
      expect(totalTokensOf(aggregateUsage(afterAppend, 'all'))).toBe(1500);
    } finally {
      spy.mockRestore();
    }

    const prepared = await prepareUsageBeforeTranscriptDeletion(filePath);
    expect(prepared?.record?.models['qwen-max']?.totalTokens).toBe(1500);
    expect(
      prepared ? commitUsageBeforeTranscriptDeletion(prepared) : false,
    ).toBe(true);
    fs.rmSync(filePath);
    expect(
      totalTokensOf(
        aggregateUsage(await loadUsageHistoryWithLive({ sinceMs: 0 }), 'all'),
      ),
    ).toBe(1500);
  });

  // 【補足】呼び出し側が beforeMs で途中までに切り詰めたトランスクリプトの再構築結果を、正式なレコードとして永続化しないこと。
  // 永続化すると切り捨てた後半（500 トークン）が以後永久に数えられなくなる。
  it('does not persist a caller-truncated transcript as authoritative', async () => {
    const sessionId = 'caller-cutoff-must-not-persist';
    const file = writeTranscript('caller-cutoff', sessionId, {
      cwd: '/repro/project',
      day: '2026-06-11',
      durationMs: 1000,
      tokens: 100,
    });
    appendNativeResponse(
      file,
      sessionId,
      '2026-06-11T00:02:00.000Z',
      'after-caller-cutoff',
    );

    const first = await loadUsageHistory(undefined, {
      beforeMsBySession: new Map([
        [sessionId, Date.parse('2026-06-11T00:01:30.000Z')],
      ]),
    });
    expect(totalTokensOf(aggregateUsage(first, 'all'))).toBe(100);
    expect(fs.existsSync(usagePath())).toBe(false);
    const second = await loadUsageHistory(undefined, { persistRebuild: false });
    expect(totalTokensOf(aggregateUsage(second, 'all'))).toBe(600);
  });

  // 【補足】未検証のプロジェクトでも、一意に特定できるトランスクリプトパスは読み飛ばさないこと。
  it('does not skip a unique transcript path for an unverified project', async () => {
    const sessionId = 'single-path-needs-project-proof';
    seedPersisted([
      {
        ...persistedRec(sessionId, 100),
        project: '/single-path/project-a',
      },
    ]);
    writeTranscript('single-path-b', sessionId, {
      cwd: '/single-path/project-b',
      day: '2026-06-11',
      durationMs: 1000,
      tokens: 300,
    });

    const records = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(400);
    expect(
      records.find((record) => record.project === '/single-path/project-b'),
    ).toBeDefined();
  });

  // 【補足】projectRoot を指定せずに繰り返し読み込んでも、実行中セッションの利用量が消えないこと。
  it('preserves the active session on repeat reads without a project root', async () => {
    const oldSession = 'prior-authoritative-session';
    const activeSession = 'active-session-without-project-root';
    writeTranscript('prior-authoritative', oldSession, {
      cwd: '/repro/project',
      day: '2026-06-11',
      durationMs: 1000,
      tokens: 100,
    });
    await loadUsageHistory(undefined);
    writeTranscript('later-active', activeSession, {
      cwd: '/repro/project',
      day: '2026-06-11',
      durationMs: 2000,
      tokens: 200,
    });

    for (let read = 0; read < 2; read++) {
      const records = await loadUsageHistory(activeSession);
      expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(300);
      expect(
        records.find((record) => record.sessionId === activeSession),
      ).toBeDefined();
    }
    expect(usageLines()).toHaveLength(1);
  });

  // 【補足】敵対的ケース: 未来 run を含むカバー済み履歴で、既定の（永続化ありの）読み込みを繰り返しても
  // usage_record.jsonl（台帳）の行が増え続けないこと。
  it('adversarial: covered history with a future run does not grow the ledger on repeat default loads', async () => {
    const sessionId = 'covered-history-future-repeat';
    const projectA = '/repeat/project-a';
    const projectB = '/repeat/project-b';
    writeTranscript('repeat-project-a', sessionId, {
      cwd: projectA,
      day: '1970-01-01',
      durationMs: 100,
      tokens: 100,
      assistant: true,
    });
    writeTranscript('repeat-project-b', sessionId, {
      cwd: projectB,
      day: '1970-01-01',
      durationMs: 100,
      tokens: 200,
      assistant: true,
    });
    const migrated = await loadUsageHistory();
    expect(totalTokensOf(aggregateUsage(migrated, 'all'))).toBe(300);
    expect(usageLines()).toHaveLength(2);
    const future = {
      ...runRec(sessionId, 50, 130_000, 200_000),
      project: projectA,
      requestExecutionIds: ['new-future-response'],
    };
    fs.appendFileSync(usagePath(), `${JSON.stringify(future)}\n`);
    const initialLines = usageLines();
    expect(initialLines).toHaveLength(3);

    for (let read = 0; read < 2; read++) {
      const records = await loadUsageHistory(undefined, { readAt: 150_000 });
      expect(aggregateUsage(records, 'all')).toMatchObject({
        totalRequests: 3,
        models: { 'qwen-max': { requests: 3, totalTokens: 350 } },
      });
      expect(records).toHaveLength(3);
      expect(
        records.find(
          (record) => record.project === projectA && record.runScoped === true,
        ),
      ).toMatchObject({
        timestamp: 200_000,
        requestExecutionIds: ['new-future-response'],
        models: { 'qwen-max': { requests: 1, totalTokens: 50 } },
      });
      expect(usageLines()).toEqual(initialLines);
    }

    const projectC = '/repeat/project-c';
    writeTranscript('repeat-project-c', sessionId, {
      cwd: projectC,
      day: '1970-01-01',
      durationMs: 100,
      tokens: 300,
      assistant: true,
    });
    const firstDiscovery = await loadUsageHistory(undefined, {
      readAt: 150_000,
    });
    expect(totalTokensOf(aggregateUsage(firstDiscovery, 'all'))).toBe(650);
    const afterFirstDiscovery = usageLines();
    expect(afterFirstDiscovery).toHaveLength(initialLines.length + 1);
    expect(JSON.parse(afterFirstDiscovery.at(-1)!)).toMatchObject({
      sessionId,
      project: projectC,
      transcriptRebuild: true,
      models: { 'qwen-max': { requests: 1, totalTokens: 300 } },
    });
    const secondDiscovery = await loadUsageHistory(undefined, {
      readAt: 150_000,
    });
    expect(totalTokensOf(aggregateUsage(secondDiscovery, 'all'))).toBe(650);
    expect(usageLines()).toEqual(afterFirstDiscovery);
  });

  // 【補足】遅れて記録されたトランスクリプト由来の活動は残しつつ、共有された呼び出しや内部呼び出しを二重に課金しないこと。
  it('retains late native activity without charging shared and internal calls again', async () => {
    const sessionId = 'sess-internal-and-late';
    const filePath = writeTranscript('repro-project', sessionId, {
      cwd: '/repro/project',
      day: '2026-06-11',
      durationMs: 100,
      tokens: 100,
      assistant: true,
      executionId: 'shared-call',
    });
    seedPersisted([
      {
        ...runRec(
          sessionId,
          200,
          Date.parse('2026-06-11T00:02:00.000Z'),
          Date.parse('2026-06-11T00:04:00.000Z'),
        ),
        project: '/repro/project',
        models: { 'qwen-max': modelUsage(2, 200, 0, 200) },
        requestExecutionIds: ['shared-call', 'internal-call'],
      },
    ]);
    appendNativeResponse(
      filePath,
      sessionId,
      '2026-06-11T00:05:00.000Z',
      'late-native-call',
    );

    const records = await loadUsageHistoryWithLive({ sinceMs: 0 });

    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(700);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(700);
    expect(aggregateUsage(records, 'all').totalRequests).toBe(3);
    const supplement = records.find((r) => r.transcriptSupplement === true);
    expect(supplement?.models['qwen-max']?.totalTokens).toBe(500);
  });

  // 【補足】ID を持たない古い形式の run の後にある、ID 付きの活動を残すこと。
  it('retains identified activity after a legacy run without identities', async () => {
    const sessionId = 'sess-legacy-and-late';
    const filePath = writeTranscript('repro-project', sessionId, {
      cwd: '/repro/project',
      day: '2026-06-11',
      durationMs: 100,
      tokens: 50,
      assistant: true,
    });
    seedPersisted([
      {
        ...runRec(
          sessionId,
          100,
          Date.parse('2026-06-11T00:02:00.000Z'),
          Date.parse('2026-06-11T00:04:00.000Z'),
        ),
        project: '/repro/project',
      },
    ]);
    appendNativeResponse(
      filePath,
      sessionId,
      '2026-06-11T00:05:00.000Z',
      'late-identified-call',
    );

    const records = await loadUsageHistoryWithLive({ sinceMs: 0 });

    expect(records).toHaveLength(3);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(650);
    const supplement = records.find((r) => r.transcriptSupplement === true);
    expect(supplement?.requestExecutionIds).toEqual(['late-identified-call']);
    expect(supplement?.models['qwen-max']?.totalTokens).toBe(500);
  });

  // 【補足】会話の時刻が解析できない場合でも、それ以前の利用量と ID 付きの補完分を残すこと。
  it('retains earlier usage and identified supplements when the conversation clock is unparseable', async () => {
    const sessionId = 'sess-corrupt-clock-and-late';
    const filePath = writeTranscript('repro-project', sessionId, {
      cwd: '/repro/project',
      day: '2026-06-11',
      durationMs: 100,
      tokens: 50,
      assistant: true,
      executionId: 'prior-response-before-corrupt-header',
    });
    const [header, ...remaining] = fs
      .readFileSync(filePath, 'utf8')
      .trimEnd()
      .split('\n');
    fs.writeFileSync(
      filePath,
      [
        JSON.stringify({ ...JSON.parse(header), timestamp: 'not-a-date' }),
        ...remaining,
      ].join('\n') + '\n',
    );
    seedPersisted([
      {
        ...runRec(
          sessionId,
          100,
          Date.parse('2026-06-11T00:02:00.000Z'),
          Date.parse('2026-06-11T00:04:00.000Z'),
        ),
        project: '/repro/project',
      },
    ]);
    appendNativeResponse(
      filePath,
      sessionId,
      '2026-06-11T00:05:00.000Z',
      'late-identified-call',
    );

    const records = await loadUsageHistoryWithLive({ sinceMs: 0 });

    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(650);
    expect(
      records.find((record) =>
        record.requestExecutionIds?.includes(
          'prior-response-before-corrupt-header',
        ),
      ),
    ).toMatchObject({
      transcriptRebuild: true,
      models: { 'qwen-max': { requests: 1, totalTokens: 50 } },
    });
    const supplement = records.find((r) => r.transcriptSupplement === true);
    expect(supplement?.requestExecutionIds).toEqual(['late-identified-call']);
    expect(supplement?.models['qwen-max']?.totalTokens).toBe(500);
  });

  // 【補足】ID 付き run の後に来たトランスクリプト内の呼び出しは、切り捨てたり古いスナップショットを選んだりせず並べて残すこと。
  it('keeps a later native call beside an identified run instead of truncating or choosing the old snapshot', async () => {
    const sessionId = 'sess-native-after-run';
    const filePath = writeTranscript('repro-project', sessionId, {
      cwd: '/repro/project',
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 1000,
      assistant: true,
      executionId: 'existing-run',
    });
    const [persisted] = await loadUsageHistory();
    expect(persisted?.requestExecutionIds).toEqual(['existing-run']);
    const timestamp = '2026-06-11T00:03:00.000Z';
    fs.appendFileSync(
      filePath,
      JSON.stringify({
        sessionId,
        cwd: '/repro/project',
        uuid: 'new-native-response',
        parentUuid: 'u3',
        timestamp,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': timestamp,
            response_id: 'new-native-response',
            execution_id: 'new-native-response',
            model: 'qwen-max',
            duration_ms: 700,
            input_token_count: 300,
            output_token_count: 150,
            cached_content_token_count: 0,
            thoughts_token_count: 50,
            total_token_count: 500,
            prompt_id: 'new-native-prompt',
          },
        },
      }) + '\n',
    );
    seedPersisted([
      persisted!,
      {
        ...runRec(
          sessionId,
          1000,
          Date.parse('2026-06-11T00:00:00.000Z'),
          Date.parse('2026-06-11T00:04:00.000Z'),
        ),
        project: '/repro/project',
        models: structuredClone(persisted!.models),
        requestExecutionIds: ['existing-run'],
      },
    ]);

    const records = await loadUsageHistoryWithLive({ sinceMs: 0 });

    expect(records).toHaveLength(1);
    expect(records[0]?.models['qwen-max']?.requests).toBe(2);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(1500);
  });

  // 【補足】別 ID の遅れたデーモン応答は現在のライブ利用量と並べて残しつつ、run の件数（リクエスト数）を水増ししないこと。
  it('keeps different late daemon ids beside current live usage without inflating run counts', async () => {
    const sessionId = 'sess-live-and-daemon-tails';
    const filePath = writeTranscript('repro-project', sessionId, {
      cwd: '/repro/project',
      day: '2026-06-11',
      durationMs: 100,
      tokens: 100,
      assistant: true,
      executionId: 'shared-call',
    });
    seedPersisted([
      {
        ...runRec(
          sessionId,
          200,
          Date.parse('2026-06-11T00:02:00.000Z'),
          Date.parse('2026-06-11T00:04:00.000Z'),
        ),
        project: '/repro/project',
        models: { 'qwen-max': modelUsage(2, 200, 0, 200) },
        requestExecutionIds: ['shared-call', 'internal-call'],
      },
    ]);
    const liveService = new UiTelemetryService();
    liveService.addEvent(
      appendNativeResponse(
        filePath,
        sessionId,
        '2026-06-11T00:05:00.000Z',
        'current-live-call',
        100,
      ),
    );
    appendNativeResponse(
      filePath,
      sessionId,
      '2026-06-11T00:06:00.000Z',
      'other-daemon-call',
      200,
    );
    const current = metricsToRunUsageRecord(
      sessionId,
      '/repro/project',
      Date.parse('2026-06-11T00:04:30.000Z'),
      Date.parse('2026-06-11T00:05:30.000Z'),
      liveService.getLiveMetrics(),
    );
    const history = await loadUsageHistoryWithLive({ sinceMs: 0 });

    const records = dedupBySessionId([...history, current]);
    const report = aggregateUsage(records, 'all');

    expect(records).toHaveLength(3);
    expect(totalTokensOf(report)).toBe(500);
    expect(report.totalRequests).toBe(4);
    expect(report.sessionCount).toBe(2);
    expect(report.totalDurationMs).toBe(180_000);
    expect(report.projects).toEqual([
      expect.objectContaining({
        path: '/repro/project',
        sessionCount: 2,
        totalDurationMs: 180_000,
        totalTokens: 500,
      }),
    ]);
    expect(
      records.find((r) => r.transcriptSupplement === true)?.requestExecutionIds,
    ).toEqual(['other-daemon-call']);
  });

  // 【補足】遅れて届いたツールのテレメトリが、既知の run のツール・ファイル変更の集計を上書きしないこと。
  it('does not let late tool telemetry overwrite the known run tools or files', async () => {
    const sessionId = 'sess-late-tool-boundary';
    const filePath = writeTranscript('repro-project', sessionId, {
      cwd: '/repro/project',
      day: '2026-06-11',
      durationMs: 111,
      tokens: 50,
      assistant: true,
      executionId: 'known-api',
    });
    seedPersisted([
      {
        ...runRec(
          sessionId,
          50,
          Date.parse('2026-06-11T00:00:00.000Z'),
          Date.parse('2026-06-11T00:04:00.000Z'),
        ),
        project: '/repro/project',
        requestExecutionIds: ['known-api'],
        tools: {
          totalCalls: 1,
          totalSuccess: 1,
          totalFail: 0,
          byName: {
            edit: { count: 1, success: 1, fail: 0, totalDurationMs: 111 },
          },
        },
        files: { linesAdded: 7, linesRemoved: 3 },
      },
    ]);
    appendNativeResponse(
      filePath,
      sessionId,
      '2026-06-11T00:05:00.000Z',
      'late-api',
    );
    const toolTime = '2026-06-11T00:06:00.000Z';
    fs.appendFileSync(
      filePath,
      JSON.stringify({
        sessionId,
        cwd: '/repro/project',
        uuid: 'late-edit',
        parentUuid: 'late-api',
        timestamp: toolTime,
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.tool_call',
            'event.timestamp': toolTime,
            call_id: 'late-edit',
            function_name: 'edit',
            function_args: { path: '/repro/project/temporary.ts' },
            duration_ms: 222,
            success: true,
            metadata: { model_added_lines: 9, model_removed_lines: 4 },
            prompt_id: 'late-api',
          },
        },
      }) + '\n',
    );

    const report = aggregateUsage(
      await loadUsageHistoryWithLive({ sinceMs: 0 }),
      'all',
    );

    expect(report.models['qwen-max']?.totalTokens).toBe(550);
    expect(report.totalRequests).toBe(2);
    expect(report.tools.totalCalls).toBe(1);
    expect(report.tools.topTools[0]?.totalDurationMs).toBe(111);
    expect(report.files).toEqual({ linesAdded: 7, linesRemoved: 3 });
    expect(report.totalDurationMs).toBe(240_000);
  });

  // 【補足】正式なレコードを持つ兄弟プロジェクトがあっても、それを理由に run-scoped のトランスクリプトの読み込みを省略しないこと。
  it('does not let an authoritative sibling project skip a run-scoped transcript', async () => {
    const sessionId = 'same-session-two-project-early-return';
    const projectA = path.resolve('/early-return/project-a');
    const projectB = path.resolve('/early-return/project-b');
    writeTranscript('early-return-a', sessionId, {
      cwd: projectA,
      day: '2026-06-11',
      durationMs: 9_000,
      tokens: 100,
    });
    writeTranscript('early-return-b', sessionId, {
      cwd: projectB,
      day: '2026-06-11',
      durationMs: 9_000,
      tokens: 300,
    });
    const runStart = Date.parse('2026-06-11T00:02:00.000Z');
    seedPersisted([
      {
        ...runRec(sessionId, 100, t0, t0 + 9_000),
        project: projectA,
        runScoped: false,
        transcriptRebuild: true,
      },
      {
        ...runRec(sessionId, 200, runStart, runStart + 1_000),
        project: projectB,
      },
    ]);

    const records = await loadUsageHistory(undefined, {
      persistRebuild: false,
    });

    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(600);
    expect(
      records.find(
        (record) =>
          record.project === projectB && record.transcriptRebuild === true,
      )?.models['qwen-max']?.totalTokens,
    ).toBe(300);
  });

  // 【補足】以前の再構築結果は 1 度だけ再検証し、その後の run 更新ではキャッシュから返すこと（ファイル再読み込みを避ける）。
  it('revalidates a prior rebuild once and serves its later run refreshes from cache', async () => {
    const authoritativePath = plantChatJsonl('authoritative-session', 1000);
    await loadUsageHistory();
    const start = Date.parse('2026-06-12T00:00:00Z');
    fs.appendFileSync(
      usagePath(),
      `${JSON.stringify({
        ...runRec('authoritative-session', 100, start, start + 60_000),
        project: '/repro/project',
      })}\n`,
    );
    const originalOpen = fs.promises.open;
    const opened: string[] = [];
    const directory = path.join(process.env['QWEN_HOME']!, 'projects');
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      opened.push(String(p));
      return originalOpen(p, flags as number, mode);
    }) as typeof fs.promises.open);
    const directorySpy = vi.spyOn(fs, 'readdirSync');
    try {
      await loadUsageHistory();
      expect(
        opened.filter((entry) => entry === authoritativePath),
      ).toHaveLength(0);
      const calls = directorySpy.mock.calls.map(([entry]) => String(entry));
      expect(calls).not.toContain(directory);
      const records = await loadUsageHistoryWithLive({ sinceMs: 0 });
      const reads = opened.filter((entry) => entry === authoritativePath);
      expect(reads).toHaveLength(1);
      expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(1100);
      await loadUsageHistoryWithLive({ sinceMs: 0 });
      expect(opened.filter((entry) => entry === authoritativePath)).toEqual(
        reads,
      );
    } finally {
      openSpy.mockRestore();
      directorySpy.mockRestore();
    }
  });

  // 【補足】時間窓のマップ（temporal maps）を持たない単一プロジェクトの実行中セッションも、キャッシュが温かいままであること。
  it('keeps an active single-project session warm without temporal maps', async () => {
    const sessionId = 'active-session-without-temporal-maps';
    const project = '/warm/project';
    const filePath = writeTranscript('warm-project', sessionId, {
      cwd: project,
      day: '2026-06-11',
      durationMs: 1000,
      tokens: 100,
    });
    seedPersisted([{ ...persistedRec(sessionId, 0), project }]);
    const originalOpen = fs.promises.open;
    const opened: string[] = [];
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      opened.push(String(p));
      return originalOpen(p, flags as number, mode);
    }) as typeof fs.promises.open);
    try {
      await loadUsageHistory(sessionId, {
        projectRoot: project,
        persistRebuild: false,
      });
      await loadUsageHistory(sessionId, {
        projectRoot: project,
        persistRebuild: false,
      });
      expect(opened.filter((entry) => entry === filePath)).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】既知の run を確認しながらでも、通常のトランスクリプトのキャッシュは温かいまま保つこと。
  it('keeps ordinary transcripts warm while checking its known runs', async () => {
    seedPersisted([
      runRec(
        'run-session',
        1000,
        Date.parse('2026-07-01T00:00:00Z'),
        Date.parse('2026-07-02T00:00:00Z'),
      ),
    ]);
    const stable = plantChatJsonl('stable-session', 250);
    const originalOpen = fs.promises.open;
    const opened: string[] = [];
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      opened.push(String(p));
      return originalOpen(p, flags as number, mode);
    }) as typeof fs.promises.open);
    try {
      await loadUsageHistoryWithLive({ sinceMs: 0 });
      const first = opened.filter((entry) => entry === stable).length;
      opened.length = 0;
      const second = await loadUsageHistoryWithLive({ sinceMs: 0 });
      const warm = opened.filter((entry) => entry === stable).length;
      expect(first).toBe(1);
      expect(warm).toBe(0);
      expect(totalTokensOf(aggregateUsage(second, 'all'))).toBe(1250);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】ディレクトリ列挙順で先に見つかった重複が、キャッシュをリセットしても同じプロジェクト内で安定して選ばれること。
  it('keeps directory-first duplicates stable within one project across cache resets', async () => {
    const sessionId = 'duplicate-session';
    const start = Date.parse('2026-06-12T00:00:00Z');
    const persisted = [
      {
        ...runRec(sessionId, 200, start, start + 60_000),
        project: '/a/project',
      },
    ];
    writeTranscript('a-project', sessionId, {
      cwd: '/a/project',
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 1000,
      assistant: true,
    });
    writeTranscript('z-project', sessionId, {
      cwd: '/a/project',
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 2000,
      assistant: true,
    });
    seedPersisted(persisted);

    const assertDirectoryFirst = (records: UsageSummaryRecord[]) => {
      expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(1200);
      expect(
        records.find(
          (record) =>
            record.sessionId === sessionId && record.transcriptRebuild,
        )?.project,
      ).toBe('/a/project');
    };
    assertDirectoryFirst(await loadUsageHistoryWithLive({ sinceMs: 0 }));
    assertDirectoryFirst(await loadUsageHistoryWithLive({ sinceMs: 0 }));
    _resetReplayCacheForTest();
    assertDirectoryFirst(await loadUsageHistoryWithLive({ sinceMs: 0 }));
  });

  // 【補足】変更されていないトランスクリプトについて、beforeMs の境界値ごとに別々にキャッシュすること（境界が違えば結果も違うため）。
  it('caches each exact beforeMs boundary of an unchanged transcript', async () => {
    const sessionId = 'boundary-session';
    const filePath = writeTranscript('repro-project', sessionId, {
      cwd: '/p',
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 100,
    });
    const later = {
      sessionId,
      timestamp: '2026-06-11T00:03:00.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': '2026-06-11T00:03:00.000Z',
          response_id: 'later-response',
          model: 'qwen-max',
          duration_ms: 1200,
          input_token_count: 120,
          output_token_count: 60,
          cached_content_token_count: 0,
          thoughts_token_count: 20,
          total_token_count: 200,
          prompt_id: 'later-prompt',
        },
      },
    };
    fs.appendFileSync(
      filePath,
      `${JSON.stringify(later)}\n${JSON.stringify({
        sessionId,
        timestamp: '2026-06-11T00:04:00.000Z',
        type: 'assistant',
        message: { role: 'assistant', content: 'done' },
      })}\n`,
    );
    seedPersisted([
      runRec(
        sessionId,
        200,
        Date.parse('2026-06-11T12:00:00Z'),
        Date.parse('2026-06-11T12:01:00Z'),
      ),
    ]);
    const originalOpen = fs.promises.open;
    const opened: string[] = [];
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      opened.push(String(p));
      return originalOpen(p, flags as number, mode);
    }) as typeof fs.promises.open);
    try {
      const first = await loadUsageHistory(sessionId, {
        persistRebuild: false,
        beforeMsBySession: new Map([
          [sessionId, Date.parse('2026-06-11T00:02:00Z')],
        ]),
      });
      const second = await loadUsageHistory(sessionId, {
        persistRebuild: false,
        beforeMsBySession: new Map([
          [sessionId, Date.parse('2026-06-11T00:06:00Z')],
        ]),
      });
      expect(totalTokensOf(aggregateUsage(first, 'all'))).toBe(300);
      expect(totalTokensOf(aggregateUsage(second, 'all'))).toBe(500);
      expect(
        first.find((record) => record.transcriptRebuild)?.models['qwen-max']
          ?.totalTokens,
      ).toBe(100);
      expect(
        second.find((record) => record.transcriptRebuild)?.models['qwen-max']
          ?.totalTokens,
      ).toBe(300);
      expect(
        opened.filter((filePath) => filePath.endsWith(`${sessionId}.jsonl`)),
      ).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】run-scoped の履歴があっても、mtime（更新時刻）による直近窓の絞り込みは適用されること。
  it('applies the trailing mtime window even with run-scoped history', async () => {
    const now = Date.now();
    const transcriptStart = Date.parse('2026-06-11T00:00:00Z');
    const oldRunStart = transcriptStart + DAY;
    seedPersisted([
      runRec('run-only', 50, now - DAY, now),
      {
        ...runRec('old-run', 50, oldRunStart, oldRunStart + 60_000),
        project: '/repro/project',
      },
    ]);
    const knownOld = writeTranscript(
      path.basename(
        path.dirname(
          path.dirname(
            new SessionService('/repro/project', {
              runtimeBaseDir: process.env['QWEN_HOME']!,
            }).getSessionTranscriptPath('old-run'),
          ),
        ),
      ),
      'old-run',
      {
        cwd: '/repro/project',
        day: '2026-06-11',
        durationMs: 1200,
        tokens: 100,
        assistant: true,
      },
    );
    fs.utimesSync(knownOld, (now - 100 * DAY) / 1000, (now - 100 * DAY) / 1000);
    const older = plantChatJsonl('old-unrecorded', 100);
    const stale = (now - 100 * DAY) / 1000;
    fs.utimesSync(older, stale, stale);
    const recent = plantChatJsonl('recent-unrecorded', 100);
    const originalOpen = fs.promises.open;
    const opened: string[] = [];
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      opened.push(String(p));
      return originalOpen(p, flags as number, mode);
    }) as typeof fs.promises.open);
    try {
      const records = await loadUsageHistoryWithLive();
      expect(records.map((record) => record.sessionId).sort()).toEqual([
        'old-run',
        'old-run',
        'recent-unrecorded',
        'run-only',
      ]);
      expect(
        records.map((record) => [
          record.sessionId,
          record.models['qwen-max']?.totalTokens,
          record.startTime,
          record.timestamp,
        ]),
      ).toEqual([
        ['old-run', 100, transcriptStart, transcriptStart + 120_000],
        ['old-run', 50, oldRunStart, oldRunStart + 60_000],
        ['recent-unrecorded', 100, transcriptStart, transcriptStart + 120_000],
        ['run-only', 50, now - DAY, now],
      ]);
      expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(300);
      expect(opened).not.toContain(older);
      expect(opened).toContain(recent);
      expect(opened).toContain(knownOld);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】セッションを分岐（fork）すると親のトランスクリプト内容が子ファイルにコピーされる。その継承分を
  // 子セッションの追加利用量として数えないこと（合計は親 1000 + 子 run 100 = 1100 のまま）。
  // SessionService.forkSession（packages/core/src/services/sessionService.ts）を実際に呼んで再現している。
  it('does not count a forked parent transcript as additional branch usage', async () => {
    const projectRoot = process.cwd();
    const parentId = '11111111-1111-4111-8111-111111111111';
    const forkId = '22222222-2222-4222-8222-222222222222';
    const runtimeBaseDir = process.env['QWEN_HOME']!;
    const service = new SessionService(projectRoot, { runtimeBaseDir });
    const sourcePath = service.getSessionTranscriptPath(parentId);
    expect(
      writeTranscript(
        path.basename(path.dirname(path.dirname(sourcePath))),
        parentId,
        {
          cwd: projectRoot,
          day: '2026-06-11',
          durationMs: 1200,
          tokens: 1000,
          assistant: true,
        },
      ),
    ).toBe(sourcePath);
    await loadUsageHistory();
    const forked = await service.forkSession(parentId, forkId);
    expect(forked.copiedCount).toBeGreaterThan(0);
    const start = Date.parse('2026-06-12T00:00:00Z');
    fs.appendFileSync(
      usagePath(),
      `${JSON.stringify(runRec(forkId, 100, start, start + 60_000))}\n`,
    );

    const records = await loadUsageHistoryWithLive({ sinceMs: 0 });
    const report = aggregateUsage(records, 'all');
    expect(report.sessionCount).toBe(2);
    expect(report.totalDurationMs).toBe(180_000);
    expect(report.totalRequests).toBe(2);
    expect(totalTokensOf(report)).toBe(1100);
    expect(
      report.projects.reduce((sum, project) => sum + project.totalTokens, 0),
    ).toBe(1100);
    expect(
      records.find((record) => record.sessionId === forkId)?.runScoped,
    ).toBe(true);
  });

  // 【補足】分岐後に子トランスクリプトへ直接追記された活動は数え、継承された行は除外すること。
  // 区切りが改行のケースと、追記の中断で改行が失われ JSON が `}{` で連結されたケースの 2 パターンを検証する。
  it.each([
    ['line-delimited records', '\n'],
    ['small glued records', ''],
  ])(
    'retains native post-fork usage with %s while excluding inherited rows',
    async (_shape, separator) => {
      const projectRoot = process.cwd();
      const parentId = '11111111-1111-4111-8111-111111111111';
      const forkId = '22222222-2222-4222-8222-222222222222';
      const service = new SessionService(projectRoot, {
        runtimeBaseDir: process.env['QWEN_HOME']!,
      });
      const sourcePath = service.getSessionTranscriptPath(parentId);
      writeTranscript(
        path.basename(path.dirname(path.dirname(sourcePath))),
        parentId,
        {
          cwd: projectRoot,
          day: '2026-06-11',
          durationMs: 1200,
          tokens: 1000,
          assistant: true,
        },
      );
      await loadUsageHistory();
      const forked = await service.forkSession(parentId, forkId);
      const at = (minute: number) => `2026-06-13T00:0${minute}:00.000Z`;
      const native = [
        {
          sessionId: forkId,
          cwd: projectRoot,
          uuid: 'branch-u1',
          parentUuid: 'u3',
          timestamp: at(0),
          type: 'user',
          message: { role: 'user', content: 'native branch request' },
        },
        {
          sessionId: forkId,
          cwd: projectRoot,
          uuid: 'branch-u2',
          parentUuid: 'branch-u1',
          timestamp: at(1),
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': at(1),
              response_id: 'branch-response',
              model: 'qwen-max',
              duration_ms: 800,
              input_token_count: 300,
              output_token_count: 150,
              cached_content_token_count: 0,
              thoughts_token_count: 50,
              total_token_count: 500,
              prompt_id: 'branch-prompt',
            },
          },
        },
        {
          sessionId: forkId,
          cwd: projectRoot,
          uuid: 'branch-u3',
          parentUuid: 'branch-u2',
          timestamp: at(2),
          type: 'assistant',
          message: { role: 'assistant', content: 'native branch response' },
        },
      ];
      // No child run record: deriving this activity from the daemon transcript
      // is the only way it can be counted. An interrupted append may also lose
      // the inherited file's final newline, gluing it to the next JSON object.
      //
      // 日本語
      // 子の run レコードがない: この活動を数えられるのは、デーモンのトランスクリプトから導出する場合だけ。
      // 追記が中断されると、継承したファイル末尾の改行が失われ、次の JSON オブジェクトとくっついてしまうこともある。
      if (separator === '') {
        fs.writeFileSync(
          forked.filePath,
          fs.readFileSync(forked.filePath, 'utf8').trimEnd(),
        );
      }
      fs.appendFileSync(
        forked.filePath,
        native.map((record) => JSON.stringify(record)).join(separator) + '\n',
      );
      if (separator === '') {
        expect(
          fs.readFileSync(forked.filePath, 'utf8').trimEnd().split('}{'),
        ).toHaveLength(4);
      }

      const records = await loadUsageHistoryWithLive({ sinceMs: 0 });
      const report = aggregateUsage(records, 'all');
      expect(report.sessionCount).toBe(2);
      expect(totalTokensOf(report)).toBe(1500);
      expect(report.totalRequests).toBe(2);
      expect(report.totalDurationMs).toBe(240_000);
      const branch = records.find((record) => record.sessionId === forkId);
      expect(branch?.transcriptRebuild).toBe(true);
      expect(branch?.startTime).toBe(Date.parse(at(0)));
      expect(branch?.timestamp).toBe(Date.parse(at(2)));
      expect(usageLines()).toHaveLength(1);
    },
  );

  // 【補足】/clear や終了時に書かれるレコードには runScoped: true が付くこと（以後の重複排除の前提）。
  it('marks what /clear and exit write as run-scoped', async () => {
    persistLive('sess-marker');

    const written = usageLines().map(
      (l) => JSON.parse(l) as UsageSummaryRecord,
    );
    expect(written).toHaveLength(1);
    expect(written[0]!.runScoped).toBe(true);
  });

  // 【補足】同じセッションでも期間が重ならない run は差分（delta）なので、すべて残して合算すること（1000 + 2000）。
  it('keeps every disjoint run of one session (run-scoped records are deltas)', async () => {
    seedPersisted([
      runRec('sess-runs', 1000, t0, t0 + 60_000),
      runRec('sess-runs', 2000, t0 + DAY, t0 + DAY + 60_000),
    ]);

    const records = await loadUsageHistory();

    expect(records).toHaveLength(2);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(3000);
  });

  // 【補足】隣接する（前の終了 = 次の開始）run も重なりとはみなさず両方残すこと。同一ミリ秒での再開（resume）を想定。
  it('keeps adjacent runs, including a same-session resume in one millisecond', async () => {
    seedPersisted([
      runRec('sess-adjacent', 1000, t0, t0 + 60_000),
      runRec('sess-adjacent', 2000, t0 + 60_000, t0 + 120_000),
    ]);

    const records = await loadUsageHistory();

    expect(records).toHaveLength(2);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(3000);
  });

  // 【補足】部分的に重なる同一セッションの run は「同じ run の二重書き込み」とみなして 1 件にまとめる（後勝ち）。
  it('still collapses a run written twice (partially overlapping windows, last wins)', async () => {
    seedPersisted([
      runRec('sess-twice', 1000, t0, t0 + 60_000),
      runRec('sess-twice', 1600, t0, t0 + 120_000),
    ]);

    const records = await loadUsageHistory();

    expect(records).toHaveLength(1);
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(1600);
  });

  // 【補足】期間が完全に一致する run（長さ 0 のコピーを含む）は 1 件にまとめること。
  it('collapses exactly identical runs, including zero-length copies', async () => {
    seedPersisted([
      runRec('sess-equal', 1000, t0, t0 + 60_000),
      runRec('sess-equal', 1600, t0, t0 + 60_000),
      runRec('sess-zero', 2000, t0, t0),
      runRec('sess-zero', 3000, t0, t0),
    ]);

    const records = await loadUsageHistory();

    expect(records).toHaveLength(2);
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(1600);
    expect(records[1]!.models['qwen-max']!.totalTokens).toBe(3000);
  });

  // 【補足】長さ 0 の同一窓を持つ run と再構築レコードも 1 件にまとめること。
  it('collapses a run and rebuild over exactly the same zero-length window', () => {
    const records = dedupBySessionId([
      { ...runRec('sess-zero-mixed', 10, t0, t0) },
      {
        ...runRec('sess-zero-mixed', 1000, t0, t0),
        runScoped: false,
        transcriptRebuild: true,
      },
    ]);

    expect(records).toHaveLength(1);
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(10);
  });

  // 【補足】run を包含する再構築レコードを残し、その run が持っていたスキル情報も保持すること。
  it('preserves a covering rebuild and its known run skills', () => {
    const records = dedupBySessionId([
      {
        ...persistedRec('sess-covered-skills', 1000),
        startTime: t0,
        timestamp: t0 + 120_000,
        transcriptRebuild: true,
        requestExecutionIds: ['request-with-skill'],
      },
      {
        ...runRec('sess-covered-skills', 500, t0 + 10_000, t0 + 20_000),
        requestExecutionIds: ['request-with-skill'],
        skills: {
          totalCalls: 2,
          totalSuccess: 2,
          totalFail: 0,
          byName: {
            'helper-skill': { count: 1, success: 1, fail: 0 },
            ['__proto__']: { count: 1, success: 1, fail: 0 },
          },
        },
      },
    ]);

    expect(records).toHaveLength(1);
    expect(records[0]!.transcriptRebuild).toBe(true);
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(1000);
    expect(records[0]!.skills?.totalCalls).toBe(2);
    expect(records[0]!.skills?.byName['helper-skill']?.count).toBe(1);
    expect(Object.hasOwn(records[0]!.skills!.byName, '__proto__')).toBe(true);
    expect(records[0]!.skills?.byName['__proto__']?.count).toBe(1);
  });

  // 【補足】終了時の永続化で生じる時刻のずれ（clock gap）があっても、run を包含する再構築レコードとして残すこと。
  it('preserves a covering rebuild across the exit-persist clock gap', () => {
    const records = dedupBySessionId([
      {
        ...persistedRec('sess-covered-at-exit', 1000),
        startTime: t0,
        timestamp: t0 + 120_000,
        transcriptRebuild: true,
        requestExecutionIds: ['request-1'],
      },
      {
        ...runRec('sess-covered-at-exit', 1000, t0 + 60_000, t0 + 120_900),
        requestExecutionIds: ['request-1'],
      },
    ]);

    expect(records).toHaveLength(1);
    expect(records[0]!.transcriptRebuild).toBe(true);
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(1000);
  });

  // 【補足】リクエスト ID がなくても、プロジェクトが異なれば同じ時間窓の run を別物として両方残すこと。
  it('keeps same-window runs for distinct projects without request ids', () => {
    const records = dedupBySessionId([
      {
        ...runRec('shared-id', 100, t0, t0 + 300),
        project: '/project/a',
      },
      {
        ...runRec('shared-id', 200, t0, t0 + 300),
        project: '/project/b',
      },
    ]);

    expect(records).toHaveLength(2);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(300);
  });

  // 【補足】カウンター値がまったく同じでも、実行 ID が違えば独立した 2 回の呼び出しとして両方残すこと。
  it('keeps two independent calls with equal counters but different execution ids', () => {
    const records = dedupBySessionId([
      {
        ...runRec('sess-distinct-calls', 100, t0, t0 + 60_000),
        transcriptRebuild: true,
        requestExecutionIds: ['request-2'],
      },
      {
        ...runRec('sess-distinct-calls', 100, t0, t0 + 60_000),
        requestExecutionIds: ['request-1'],
      },
    ]);

    expect(records).toHaveLength(2);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(200);
  });

  // 【補足】同じ時間窓の run でも、リクエスト ID が独立していれば両方残すこと（ID は時間窓より強い同一性の証拠）。
  it('keeps same-window runs with independent request identities', () => {
    const records = dedupBySessionId([
      {
        ...runRec('sess-parallel-runs', 100, t0, t0 + 300),
        requestExecutionIds: ['run-a'],
      },
      {
        ...runRec('sess-parallel-runs', 100, t0, t0 + 300),
        requestExecutionIds: ['run-b'],
      },
    ]);

    expect(records).toHaveLength(2);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(200);
  });

  // 【補足】ID が部分的に重なる 2 つの run では、重ならない側の既知の呼び出しを両側とも失わないこと。
  it('retains distinct known calls on both sides of a partial ID overlap', () => {
    const shared = modelUsage(1, 100, 0, 100);
    const records = dedupBySessionId([
      {
        ...runRec('partial-runs', 100, t0 + 1_000, t0 + 2_000),
        requestExecutionIds: ['shared', 'alpha-only'],
        models: { 'qwen-max': shared, 'alpha-model': shared },
      },
      {
        ...runRec('partial-runs', 100, t0 + 1_500, t0 + 2_500),
        requestExecutionIds: ['shared', 'beta-only'],
        models: { 'qwen-max': shared, 'beta-model': shared },
      },
    ]);
    expect(records).toHaveLength(2);
    expect(aggregateUsage(records, 'all')).toMatchObject({
      models: {
        'alpha-model': { requests: 1 },
        'beta-model': { requests: 1 },
      },
    });

    const partialNative = dedupBySessionId([
      {
        ...runRec('partial-native', 100, t0 + 1_000, t0 + 2_000),
        requestExecutionIds: ['shared'],
      },
      {
        ...persistedRec('partial-native', 200),
        startTime: t0 + 1_100,
        timestamp: t0 + 2_200,
        transcriptRebuild: true,
        models: { 'qwen-max': modelUsage(2, 200, 0, 200) },
        requestExecutionIds: ['shared', 'rebuild-only'],
      },
    ]);
    expect(partialNative).toHaveLength(1);
    expect(partialNative[0]?.transcriptRebuild).toBe(true);
    expect(aggregateUsage(partialNative, 'all')).toMatchObject({
      totalRequests: 2,
      models: { 'qwen-max': { totalTokens: 200 } },
    });

    const olderCoversNewer = dedupBySessionId([
      {
        ...runRec('older-covers-newer', 200, t0 + 1_000, t0 + 2_000),
        requestExecutionIds: ['shared', 'older-only'],
        models: { 'qwen-max': modelUsage(2, 200, 0, 200) },
      },
      {
        ...runRec('older-covers-newer', 100, t0 + 1_500, t0 + 2_500),
        requestExecutionIds: ['shared'],
      },
    ]);
    expect(olderCoversNewer).toHaveLength(1);
    expect(olderCoversNewer[0]?.requestExecutionIds).toContain('older-only');
    expect(aggregateUsage(olderCoversNewer, 'all')).toMatchObject({
      totalRequests: 2,
      models: { 'qwen-max': { totalTokens: 200 } },
    });

    const olderWithCoverage = {
      ...runRec('skill-coverage', 200, t0 + 1_000, t0 + 2_000),
      requestExecutionIds: ['shared', 'older-only'],
      models: { 'qwen-max': modelUsage(2, 200, 0, 200) },
    };
    const newerWithSkills = {
      ...runRec('skill-coverage', 100, t0 + 1_500, t0 + 2_500),
      requestExecutionIds: ['shared'],
      skills: {
        totalCalls: 3,
        totalSuccess: 3,
        totalFail: 0,
        byName: { qreview: { count: 3, success: 3, fail: 0 } },
      },
    };
    for (const records of [
      [olderWithCoverage, newerWithSkills],
      [newerWithSkills, olderWithCoverage],
    ]) {
      const reduced = dedupBySessionId(records);
      expect(reduced).toHaveLength(1);
      expect(totalTokensOf(aggregateUsage(reduced, 'all'))).toBe(200);
      expect(aggregateUsage(reduced, 'all').totalRequests).toBe(2);
      expect(reduced[0]?.skills).toMatchObject({
        totalCalls: 3,
        byName: { qreview: { count: 3 } },
      });
    }
  });

  // 【補足】3 つの run が順に包含し合う連鎖では、すべてを包含する完全な勝者 1 件だけを残すこと。
  it('retains only the complete winner of a three-run covering chain', () => {
    const first = {
      ...runRec('three-run-chain', 300, t0, t0 + 100),
      requestExecutionIds: ['a', 'b', 'c'],
      models: { 'qwen-max': modelUsage(3, 300, 0, 300) },
    };
    const middle = {
      ...runRec('three-run-chain', 100, t0 + 200, t0 + 300),
      requestExecutionIds: ['c'],
    };
    const bridge = {
      ...runRec('three-run-chain', 200, t0 + 50, t0 + 250),
      requestExecutionIds: ['b', 'c'],
      models: { 'qwen-max': modelUsage(2, 200, 0, 200) },
      skills: {
        totalCalls: 3,
        totalSuccess: 2,
        totalFail: 1,
        byName: { qreview: { count: 3, success: 2, fail: 1 } },
      },
    };

    for (const records of [
      [first, middle, bridge],
      [bridge, middle, first],
    ]) {
      const reduced = dedupBySessionId(records);
      expect(reduced).toHaveLength(1);
      expect(aggregateUsage(reduced, 'all')).toMatchObject({
        totalRequests: 3,
        models: { 'qwen-max': { totalTokens: 300 } },
        skills: { totalCalls: 3 },
      });
      expect(reduced[0]?.requestExecutionIds).toEqual(['a', 'b', 'c']);
    }
  });

  // 【補足】ID が部分的に重なるだけのものを、独立した利用量として追加計上しないこと。
  it('does not count a partial identity overlap as independent usage', () => {
    const records = dedupBySessionId([
      {
        ...persistedRec('sess-internal-overlap', 100),
        startTime: t0,
        timestamp: t0 + 300,
        transcriptRebuild: true,
        requestExecutionIds: ['shared-response'],
      },
      {
        ...runRec('sess-internal-overlap', 200, t0 + 100, t0 + 200),
        requestExecutionIds: ['shared-response', 'internal-prompt'],
      },
    ]);

    expect(records).toHaveLength(1);
    expect(records[0]!.transcriptRebuild).toBeUndefined();
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(200);
  });

  // 【補足】ID で識別できないツール詳細が食い違う場合は、run を捨てずに残すこと。
  it('keeps the run when unidentifiable tool details disagree', () => {
    const records = dedupBySessionId([
      {
        ...persistedRec('sess-tool-mismatch', 100),
        startTime: t0,
        timestamp: t0 + 120_000,
        transcriptRebuild: true,
        tools: {
          totalCalls: 1,
          totalSuccess: 0,
          totalFail: 1,
          byName: {
            read_file: { count: 1, success: 0, fail: 1 },
          },
        },
      },
      {
        ...runRec('sess-tool-mismatch', 100, t0, t0 + 210_000),
        tools: {
          totalCalls: 1,
          totalSuccess: 1,
          totalFail: 0,
          byName: {
            edit_file: { count: 1, success: 1, fail: 0 },
          },
        },
      },
    ]);

    expect(records).toHaveLength(1);
    expect(records[0]!.transcriptRebuild).toBeUndefined();
    expect(records[0]!.tools.byName['edit_file']?.success).toBe(1);
    expect(records[0]!.tools.totalFail).toBe(0);
  });

  // 【補足】ユーザーが読み込み（閲覧）でしばらく止まってから終了しても、run を包含する再構築レコードを残すこと。
  it('preserves a covering rebuild when the user exits after a reading pause', () => {
    const records = dedupBySessionId([
      {
        ...persistedRec('sess-idle-exit', 1000),
        startTime: t0,
        timestamp: t0 + 120_000,
        transcriptRebuild: true,
      },
      runRec('sess-idle-exit', 1000, t0 + 60_000, t0 + 210_000),
    ]);

    expect(records).toHaveLength(1);
    expect(records[0]!.transcriptRebuild).toBe(true);
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(1000);
  });

  // 【補足】時間窓とカウンターの両方でライブ run を包含する再構築レコードは残すこと（run 側が除かれる）。
  it('keeps a rebuild whose window and counters cover the live run', () => {
    const records = dedupBySessionId([
      {
        ...persistedRec('sess-covered', 1000),
        startTime: t0,
        timestamp: t0 + 120_000,
        transcriptRebuild: true,
        requestExecutionIds: ['request-covered'],
      },
      {
        ...runRec('sess-covered', 10, t0 + 10_000, t0 + 20_000),
        requestExecutionIds: ['request-covered'],
      },
    ]);

    expect(records).toHaveLength(1);
    expect(records[0]!.transcriptRebuild).toBe(true);
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(1000);
  });

  // 【補足】部分的に重なるだけの再構築レコードを、別の離れた run があるという理由だけで残さないこと。
  it('does not retain a partial-overlap rebuild merely for another disjoint run', () => {
    const records = dedupBySessionId([
      runRec('sess-mixed', 200, t0 + 10_000, t0 + 30_000),
      runRec('sess-mixed', 100, t0 + 60_000, t0 + 70_000),
      {
        ...persistedRec('sess-mixed', 1000),
        startTime: t0 + 20_000,
        timestamp: t0 + 50_000,
        transcriptRebuild: true,
      },
    ]);

    expect(records).toHaveLength(2);
    expect(records.every((record) => !record.transcriptRebuild)).toBe(true);
  });

  // 【補足】再構築レコードが ID を持っているというだけで、ID のない run を置き換えないこと。
  it('does not replace an identityless run merely because a rebuild has identities', () => {
    const records = dedupBySessionId([
      {
        ...persistedRec('sess-mixed-identities', 1000),
        startTime: t0,
        timestamp: t0 + 120_000,
        transcriptRebuild: true,
        requestExecutionIds: ['replayed-request'],
      },
      runRec('sess-mixed-identities', 500, t0 + 10_000, t0 + 20_000),
    ]);

    expect(records).toHaveLength(1);
    expect(records[0]!.transcriptRebuild).toBeUndefined();
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(500);
  });

  // 【補足】モデル別カウンターが run より小さい再構築レコードは、古い形式の run を包含しているとはみなさないこと。
  it('does not cover a legacy run with lower per-model counters', () => {
    const records = dedupBySessionId([
      {
        ...persistedRec('sess-lower-counters', 1000),
        startTime: t0,
        timestamp: t0 + 120_000,
        transcriptRebuild: true,
        models: {
          'qwen-max': {
            requests: 0,
            inputTokens: 1000,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 1000,
          },
        },
      },
      runRec('sess-lower-counters', 500, t0 + 10_000, t0 + 20_000),
    ]);

    expect(records).toHaveLength(1);
    expect(records[0]!.transcriptRebuild).toBeUndefined();
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(500);
  });

  // 【補足】再構築レコードにツールのテレメトリが欠けている場合は、既知の run を残すこと（ツール情報を失わないため）。
  it('retains a known run when a rebuilt record lacks tool telemetry', () => {
    const run = runRec('sess-missing-tools', 500, t0 + 10_000, t0 + 20_000);
    const records = dedupBySessionId([
      {
        ...persistedRec('sess-missing-tools', 1000),
        startTime: t0,
        timestamp: t0 + 120_000,
        transcriptRebuild: true,
        tools: undefined,
      } as unknown as UsageSummaryRecord,
      run,
    ]);

    expect(records).toEqual([run]);
  });

  // 【補足】runScoped のない累積レコードは「差分」ではなく「同じ会話のコピー」なので、期間が離れていても後勝ちで 1 件にまとめること。
  it('keeps last-wins for cumulative records, which are copies not runs', async () => {
    // Pre-run-scoped history: a resume replayed the conversation's history into
    // each record, so disjoint windows still describe the same spend.
    // run-scoped 導入前の履歴: 再開（resume）時に会話の履歴が各レコードへ再生されていたので、
    // 期間が離れていても同じ消費量を表している。
    const legacy = (tokens: number, startMs: number, endMs: number) => ({
      ...persistedRec('sess-legacy', tokens),
      startTime: startMs,
      timestamp: endMs,
    });
    seedPersisted([
      legacy(1000, t0, t0 + 60_000),
      legacy(1600, t0 + DAY, t0 + DAY + 60_000),
    ]);

    const records = await loadUsageHistory();

    expect(records).toHaveLength(1);
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(1600);
  });

  // 【補足】実際のトランスクリプトからの移行（再構築）レコードは、後の離れた run と並べて両方残すこと。
  it('keeps a real transcript migration beside a later disjoint run', async () => {
    writeTranscript('repro-migration', 'sess-migration', {
      cwd: '/repro/migration',
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 1000,
      assistant: true,
    });
    const migrated = await loadUsageHistory();
    expect(migrated).toHaveLength(1);
    expect(migrated[0]!.transcriptRebuild).toBe(true);
    expect(totalTokensOf(aggregateUsage(migrated, 'all'))).toBe(1000);

    persistSessionUsage({
      sessionId: 'sess-migration',
      startTime: new Date(migrated[0]!.timestamp),
      endTime: new Date(migrated[0]!.timestamp + DAY),
      project: '/repro/migration',
      metrics: makeMetrics({
        models: {
          'qwen-max': modelMetrics([2, 0, 100], [200, 0, 200, 0, 0]),
        },
      }),
    });

    const kept = await loadUsageHistory();

    expect(kept).toHaveLength(2);
    expect(kept.some((record) => record.transcriptRebuild === true)).toBe(true);
    expect(totalTokensOf(aggregateUsage(kept, 'all'))).toBe(1200);
  });

  // 【補足】古い移行レコードを run と並べて残しつつ、その後のトランスクリプト上の活動を二重に数えないこと。
  it('preserves an old migration beside a run without double-counting its later transcript activity', async () => {
    const sessionId = 'sess-legacy-with-later-run';
    const filePath = plantChatJsonl(sessionId, 1000);
    const [legacy] = await loadUsageHistory();
    expect(legacy).toBeDefined();
    delete legacy!.transcriptRebuild;

    const runStart = Date.parse('2026-06-11T00:03:00Z');
    const laterResponse = {
      sessionId,
      timestamp: new Date(runStart + 10_000).toISOString(),
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': new Date(runStart + 10_000).toISOString(),
          response_id: 'later-run',
          model: 'qwen-max',
          duration_ms: 1200,
          input_token_count: 120,
          output_token_count: 60,
          cached_content_token_count: 0,
          thoughts_token_count: 20,
          total_token_count: 200,
          prompt_id: 'later-run',
        },
      },
    };
    const assistant = {
      sessionId,
      timestamp: new Date(runStart + 60_000).toISOString(),
      type: 'assistant',
      message: { role: 'assistant', content: 'done' },
    };
    fs.appendFileSync(
      filePath,
      `${JSON.stringify(laterResponse)}\n${JSON.stringify(assistant)}\n`,
    );
    seedPersisted([
      legacy!,
      {
        ...runRec(sessionId, 200, runStart, runStart + 60_000),
        project: '/repro/project',
      },
    ]);

    const records = await loadUsageHistory();

    expect(records).toHaveLength(2);
    const rebuilt = records.find((r) => r.transcriptRebuild === true);
    expect(rebuilt?.models['qwen-max']?.inputTokens).toBe(600);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(1200);
    expect(usageLines()).toHaveLength(2);
  });

  // 【補足】1 プロジェクトのトランスクリプト全体の再構築は累積として扱い、そのコピーは 1 件にまとめること。
  it('keeps whole-transcript rebuilds cumulative for one project and collapses copies', async () => {
    writeTranscript('repro-project', 'sess-rebuilt', {
      cwd: '/repro/project',
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 1000,
      assistant: true,
    });
    writeTranscript('zzz-repro-project', 'sess-rebuilt', {
      cwd: '/repro/project',
      day: '2026-06-12',
      durationMs: 1200,
      tokens: 2000,
      assistant: true,
    });

    const records = await loadUsageHistory();

    expect(records).toHaveLength(1);
    expect(records[0]!.runScoped).toBeUndefined();
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(1000);
    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(1000);
  });

  // 【補足】同一セッションに run-scoped の run と累積レコードがある場合は run を優先し、累積レコードは捨てること。
  it('prefers run-scoped runs over a cumulative record for the same session', async () => {
    // A conversation that spans the upgrade: one trustworthy run delta plus a
    // pre-upgrade cumulative record. The cumulative one may itself be inflated
    // by a replay, so it is dropped rather than added — undercounting an
    // ambiguous legacy overlap is the safe direction, double counting is not.
    //
    // 日本語
    // アップグレードをまたぐ会話: 信頼できる run 差分 1 件と、アップグレード前の累積レコード 1 件がある。
    // 累積レコード自体が再生によって水増しされている可能性があるので、加算せずに捨てる —
    // 曖昧な古い重なりを過少に数えるのは安全な方向だが、二重計上はそうではない。
    seedPersisted([
      runRec('sess-upgrade', 1000, t0, t0 + 60_000),
      {
        ...persistedRec('sess-upgrade', 5000),
        startTime: t0 + DAY,
        timestamp: t0 + DAY + 60_000,
      },
    ]);

    const records = await loadUsageHistory();

    expect(records).toHaveLength(1);
    expect(records[0]!.models['qwen-max']!.totalTokens).toBe(1000);
  });

  // 【補足】別プロジェクトにある同じ ID のトランスクリプトは移行（永続化）するが、実行中のプロジェクト側は永続化しないこと。
  it('migrates a same-id transcript from another project without persisting the active project', async () => {
    const sessionId = 'shared-across-projects';
    const projectA = path.resolve('/migration/project-a');
    const projectB = path.resolve('/migration/project-b');
    writeTranscript('project-a', sessionId, {
      cwd: projectA,
      day: '2026-06-10',
      durationMs: 1000,
      tokens: 100,
      assistant: true,
    });
    const projectBTranscript = writeTranscript('project-b', sessionId, {
      cwd: projectB,
      day: '2026-06-11',
      durationMs: 2000,
      tokens: 200,
      assistant: true,
    });
    appendNativeResponse(
      projectBTranscript,
      sessionId,
      '2026-06-11T00:03:00.000Z',
      'project-b-after-project-a-cutoff',
      50,
    );

    const first = await loadUsageHistory(sessionId, {
      projectRoot: projectA,
      beforeMsBySession: new Map([
        [sessionId, Date.parse('2026-06-11T00:00:30.000Z')],
      ]),
    });
    expect(totalTokensOf(aggregateUsage(first, 'all'))).toBe(350);
    expect(usageLines().map((line) => JSON.parse(line))).toMatchObject([
      {
        sessionId,
        project: projectB,
        transcriptRebuild: true,
        requestExecutionIds: ['project-b-after-project-a-cutoff'],
        models: { 'qwen-max': { requests: 2, totalTokens: 250 } },
      },
    ]);

    const second = await loadUsageHistory(sessionId, {
      projectRoot: projectA,
    });
    expect(totalTokensOf(aggregateUsage(second, 'all'))).toBe(350);
    expect(usageLines()).toHaveLength(1);

    fs.rmSync(projectBTranscript);
    const withoutB = await loadUsageHistoryWithLive({ sinceMs: 0 });
    expect(totalTokensOf(aggregateUsage(withoutB, 'all'))).toBe(350);
    expect(
      withoutB.find((record) => record.project === projectB)?.models['qwen-max']
        ?.totalTokens,
    ).toBe(250);
  });

  // 【補足】projectRoot がなくても、セッション全体を移行対象から除外する指定（実行中セッション）が保たれること。
  it('retains whole-session migration exclusion without a project root', async () => {
    const sessionId = 'legacy-shared-session';
    writeTranscript('legacy-a', sessionId, {
      cwd: '/legacy/project-a',
      day: '2026-06-11',
      durationMs: 1000,
      tokens: 100,
      assistant: true,
    });
    writeTranscript('legacy-b', sessionId, {
      cwd: '/legacy/project-b',
      day: '2026-06-11',
      durationMs: 2000,
      tokens: 200,
      assistant: true,
    });

    const records = await loadUsageHistory(sessionId);

    expect(totalTokensOf(aggregateUsage(records, 'all'))).toBe(300);
    expect(fs.existsSync(usagePath())).toBe(false);
  });

  // 【補足】ダッシュボード用ローダーで、累積コピーを永続化済みの run の上に加算しないこと。
  it('withLive: a cumulative copy does not add on top of persisted runs', async () => {
    seedPersisted([
      runRec('sess-mixed', 1000, t0, t0 + 60_000),
      {
        ...persistedRec('sess-mixed', 3000),
        startTime: t0,
        timestamp: t0 + DAY + 60_000,
      },
      runRec('sess-mixed', 2000, t0 + DAY, t0 + DAY + 60_000),
    ]);

    const merged = await loadUsageHistoryWithLive();

    expect(merged).toHaveLength(2);
    expect(totalTokensOf(aggregateUsage(merged, 'all'))).toBe(3000);
  });
});

// The live merge rescans only transcripts whose mtime/size changed and serves
// the rest from an in-process replay cache; the scan itself JSON-parses just
// the header and telemetry lines, skipping the large tool-result payloads.
//
// 日本語
// ライブマージは mtime/サイズが変わったトランスクリプトだけを再スキャンし、残りはプロセス内の再生キャッシュから返す。
// スキャン自体もヘッダー行とテレメトリ行だけを JSON パースし、大きなツール結果のペイロードは読み飛ばす。
// 【補足】Web Shell のヘビーユーザーは数千のトランスクリプトを持つため、毎回全ファイルを読むとダッシュボードが遅くなる。
// この describe は、キャッシュが正しく効くこと・変更時に正しく無効化されること・失敗をキャッシュしないことを検証する。
describe('loadUsageHistoryWithLive — replay cache + selective scan', () => {
  // 【補足】再生キャッシュはモジュール内の変数（プロセス内で共有）なので、テスト間で持ち越さないよう毎回リセットする。
  useTempQwenHome('qwen-usage-replay-cache-');
  beforeEach(() => {
    _resetReplayCacheForTest();
  });

  const plant = (sessionId: string, tokens: number) =>
    writeTranscript('cache-project', sessionId, {
      cwd: '/cache/project',
      day: '2026-06-11',
      durationMs: 1200,
      tokens,
      assistant: true,
    });

  // 【補足】記録群から指定セッションの合計トークンを求めるヘルパー（見つからなければ undefined）。
  const tokensOf = (records: UsageSummaryRecord[], sessionId: string) => {
    const r = records.find((x) => x.sessionId === sessionId);
    return r
      ? Object.values(r.models).reduce((sum, m) => sum + m.totalTokens, 0)
      : undefined;
  };

  // 【補足】変更のないトランスクリプトを 2 回読み込んで、まったく同じ結果になること（キャッシュが結果を変えない）。
  it('returns identical records on a repeated load of unchanged transcripts', async () => {
    plant('sess-stable', 1000);
    const first = await loadUsageHistoryWithLive();
    const second = await loadUsageHistoryWithLive();
    expect(second).toEqual(first);
    expect(tokensOf(second, 'sess-stable')).toBe(1000);
  });

  // 【補足】beforeMs はその時刻を含まない（排他的な）境界。応答がちょうど境界時刻にある場合、
  // 以前の無制限キャッシュの応答全体を流用せず、正しく 0 件にすること。
  it('does not reuse a whole cached response at an exclusive timestamp boundary', async () => {
    const sessionId = 'sess-exclusive-boundary';
    writeTranscript('cache-project', sessionId, {
      cwd: '/cache/project',
      day: '2026-06-11',
      durationMs: 1200,
      tokens: 1000,
    });
    await loadUsageHistory(undefined, { persistRebuild: false });

    const records = await loadUsageHistory(undefined, {
      persistRebuild: false,
      beforeMsBySession: new Map([
        [sessionId, Date.parse('2026-06-11T00:01:00.000Z')],
      ]),
    });

    expect(records).toEqual([]);
  });

  // 【補足】実行中セッションのトランスクリプトが伸びた（追記された）ら、再スキャンして最新値を反映すること。
  it('rescans a transcript when it grows so active sessions stay current', async () => {
    const filePath = plant('sess-grow', 1000);
    const before = await loadUsageHistoryWithLive();
    expect(tokensOf(before, 'sess-grow')).toBe(1000);

    // Append a second api_response worth 500 tokens (size + mtime change).
    // 500 トークン分の 2 つ目の api_response を追記する（サイズと mtime が変わる）。
    fs.appendFileSync(
      filePath,
      JSON.stringify({
        sessionId: 'sess-grow',
        cwd: '/cache/project',
        uuid: 'u-grow',
        parentUuid: 'u3',
        timestamp: '2026-06-11T00:03:00.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-06-11T00:03:00.000Z',
            response_id: 'r2',
            model: 'qwen-max',
            duration_ms: 800,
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

    const after = await loadUsageHistoryWithLive();
    expect(tokensOf(after, 'sess-grow')).toBe(1500);
  });

  // 【補足】トランスクリプトが削除されたら、キャッシュからも外して結果に出さないこと（古いキャッシュが残り続けるのを防ぐ）。
  it('drops a transcript from the cache once the file is deleted', async () => {
    plant('sess-keep', 1000);
    const removed = plant('sess-remove', 500);
    const before = await loadUsageHistoryWithLive();
    expect(before.map((r) => r.sessionId).sort()).toEqual([
      'sess-keep',
      'sess-remove',
    ]);

    fs.rmSync(removed);
    const after = await loadUsageHistoryWithLive();
    expect(after.map((r) => r.sessionId)).toEqual(['sess-keep']);
  });

  // 【補足】スキャンを速くするため、まず文字列 "ui_telemetry" を含む行だけを候補にする安価な前処理（部分文字列フィルタ）がある。
  // その後の `type === 'system'` チェックで、ツール結果など system 以外のレコードを確実に除外できていることを検証する。
  it('skips large non-telemetry payloads, even ones whose text mentions ui_telemetry', async () => {
    const sessionId = 'sess-bigline';
    const dir = path.join(
      process.env['QWEN_HOME']!,
      'projects',
      'cache-project',
      'chats',
    );
    fs.mkdirSync(dir, { recursive: true });
    const base = { sessionId, cwd: '/cache/project' };
    // A ~1MB tool_result tagged `subtype:"ui_telemetry"` (so the cheap substring
    // pre-filter matches it) AND carrying its own uiEvent worth 5000 tokens with
    // distinct response/prompt ids. Only the `type === 'system'` guard keeps it
    // out: deleting that guard lets this non-system record inflate the total to
    // 6000. A fixture without a uiEvent could not discriminate the guard.
    //
    // 日本語
    // 約 1MB の tool_result で、`subtype:"ui_telemetry"` タグ付き（つまり安価な部分文字列の事前フィルタに引っかかる）、
    // かつ独自の response/prompt id を持つ 5000 トークン分の uiEvent を自前で含むレコード。これを除外できるのは
    // `type === 'system'` のガードだけ: そのガードを消すと、この system 以外のレコードが合計を 6000 に水増しする。
    // uiEvent を持たないテストデータでは、ガードの有無を判別できない。
    const bigText = 'x'.repeat(1024 * 1024);
    const records = [
      {
        ...base,
        uuid: 'u1',
        parentUuid: null,
        timestamp: '2026-06-11T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', content: 'hi' },
      },
      {
        ...base,
        uuid: 'u2',
        parentUuid: 'u1',
        timestamp: '2026-06-11T00:01:00.000Z',
        type: 'tool_result',
        subtype: 'ui_telemetry',
        message: { role: 'user', content: bigText },
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-06-11T00:01:00.000Z',
            response_id: 'r-embedded',
            model: 'qwen-max',
            duration_ms: 900,
            input_token_count: 3000,
            output_token_count: 1500,
            cached_content_token_count: 0,
            thoughts_token_count: 500,
            total_token_count: 5000,
            prompt_id: 'p-embedded',
          },
        },
      },
      {
        ...base,
        uuid: 'u3',
        parentUuid: 'u2',
        timestamp: '2026-06-11T00:02:00.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-06-11T00:02:00.000Z',
            response_id: 'r1',
            model: 'qwen-max',
            duration_ms: 1200,
            input_token_count: 600,
            output_token_count: 300,
            cached_content_token_count: 0,
            thoughts_token_count: 100,
            total_token_count: 1000,
            prompt_id: 'p1',
          },
        },
      },
    ];
    fs.writeFileSync(
      path.join(dir, `${sessionId}.jsonl`),
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );

    const merged = await loadUsageHistoryWithLive();
    // Only the real system telemetry counts (1000). The embedded uiEvent on the
    // non-system tool_result (5000) must be rejected by the type guard — without
    // the guard this total would be 6000.
    //
    // 日本語
    // 実際の system テレメトリ（1000）だけが数えられる。system 以外の tool_result に埋め込まれた uiEvent（5000）は
    // type ガードで拒否されなければならない — ガードがなければこの合計は 6000 になる。
    expect(tokensOf(merged, sessionId)).toBe(1000);
  });

  // 【補足】追記途中で切れた（壊れた）末尾行があっても、正規表現で抜き出したその行の timestamp を終了時刻として使うこと。
  it('uses the regex-extracted timestamp when the trailing line is corrupt', async () => {
    const sessionId = 'sess-corrupt-tail';
    const dir = path.join(
      process.env['QWEN_HOME']!,
      'projects',
      'cache-project',
      'chats',
    );
    fs.mkdirSync(dir, { recursive: true });
    const base = { sessionId, cwd: '/cache/project' };
    const records = [
      {
        ...base,
        uuid: 'u1',
        parentUuid: null,
        timestamp: '2026-06-11T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', content: 'hi' },
      },
      {
        ...base,
        uuid: 'u2',
        parentUuid: 'u1',
        timestamp: '2026-06-11T00:01:00.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-06-11T00:01:00.000Z',
            response_id: 'r1',
            model: 'qwen-max',
            duration_ms: 1200,
            input_token_count: 600,
            output_token_count: 300,
            cached_content_token_count: 0,
            thoughts_token_count: 100,
            total_token_count: 1000,
            prompt_id: 'p1',
          },
        },
      },
    ];
    // A truncated append: the final physical line is unparseable but still
    // carries its own timestamp. The scan must keep the session and use that
    // trailing timestamp (not drop the record, not reuse the earlier one).
    //
    // 日本語
    // 途中で切れた追記: 最後の物理行はパースできないが、自分の timestamp は持っている。スキャンはセッションを保持し、
    // その末尾の timestamp を使わなければならない（レコードを捨てたり、それより前の timestamp を流用したりしない）。
    const body =
      records.map((r) => JSON.stringify(r)).join('\n') +
      '\n' +
      '{"timestamp":"2026-06-11T00:02:00.000Z","type":"assis';
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), body);

    const merged = await loadUsageHistoryWithLive();
    const r = merged.find((x) => x.sessionId === sessionId);
    expect(r).toBeDefined();
    expect(tokensOf(merged, sessionId)).toBe(1000);
    expect(r!.timestamp).toBe(new Date('2026-06-11T00:02:00.000Z').getTime());
  });

  // 【補足】並列スキャンの worker プールで、ファイル数が同時実行数より多くても漏れ・重複なく全セッションを返すこと。
  it('returns every session when candidates exceed the scan concurrency', async () => {
    // More transcripts than REBUILD_CONCURRENCY (8) so the worker pool must
    // hand off indices; none may be lost or duplicated by the parallel pass.
    // REBUILD_CONCURRENCY（8）より多いトランスクリプトを用意し、worker プールがインデックスを受け渡す必要がある状況にする。
    // 並列処理でどれも失われたり重複したりしてはならない。
    const n = 12;
    const expected = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      const sid = `sess-many-${String(i).padStart(2, '0')}`;
      plant(sid, 100 + i);
      expected.set(sid, 100 + i);
    }

    const merged = await loadUsageHistoryWithLive();
    expect(merged.length).toBe(n);
    for (const [sid, tokens] of expected) {
      expect(tokensOf(merged, sid)).toBe(tokens);
    }
  });

  // 【補足】一時的な open 失敗（EACCES 相当）を「利用量なし」としてキャッシュしないこと。キャッシュすると
  // そのセッションがファイルが変わるまでずっとダッシュボードから消えてしまう。fs.promises.open をモックして初回だけ失敗させる。
  it('does not cache a failed scan: a transient open failure recovers on the next load', async () => {
    const filePath = plant('sess-transient', 1000);
    const orig = fs.promises.open;
    let failedOnce = false;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      if (!failedOnce && String(p) === filePath) {
        failedOnce = true;
        // An asynchronous open failure (EACCES-like), not a sync throw: this is
        // the path that must NOT be memoized as "no usage".
        // 同期的な throw ではなく非同期の open 失敗（EACCES 相当）: これが「利用量なし」としてメモ化（キャッシュ）しては
        // ならない経路である。
        return Promise.reject(
          Object.assign(new Error('EACCES: simulated'), { code: 'EACCES' }),
        );
      }
      return orig(p, flags as number, mode);
    }) as typeof fs.promises.open);
    try {
      const first = await loadUsageHistoryWithLive();
      expect(
        first.find((r) => r.sessionId === 'sess-transient'),
      ).toBeUndefined();
      // The failure was not cached, so the next load rescans and recovers.
      // 失敗はキャッシュされていないので、次の読み込みで再スキャンして回復する。
      const second = await loadUsageHistoryWithLive();
      expect(tokensOf(second, 'sess-transient')).toBe(1000);
    } finally {
      spy.mockRestore();
    }
  });

  // POSIX-only: the fake handle witnesses the fd-level read/close semantics;
  // openNoFollow's Windows fallback inserts an lstat/fstat identity step that a
  // bare fake handle cannot satisfy (the helper's own tests cover that path).
  //
  // 日本語
  // POSIX 限定: 偽のファイルハンドル（fake handle）が fd レベルの read/close の動作を確認する役目を持つ。
  // openNoFollow の Windows 向けフォールバックは lstat/fstat による同一性確認の手順を挟むが、
  // 素の偽ハンドルではそれを満たせない（その経路はヘルパー自身のテストがカバーしている）。
  it.skipIf(process.platform === 'win32')(
    'does not cache a failed scan: a read error after a successful open recovers on the next load',
    async () => {
      // The open succeeds and the fd recheck passes; the failure lands mid-read
      // (the `for await` catch -> rethrow branch), which an open-time rejection
      // never exercises. A failed scan must not be memoized as "no usage".
      // open は成功し fd の再確認も通る。失敗は読み込み途中で起きる（`for await` の catch → 再 throw の分岐）。
      // open 時の reject ではこの分岐は通らない。失敗したスキャンは「利用量なし」としてメモ化してはならない。
      const filePath = plant('sess-read-err', 1000);
      const orig = fs.promises.open;
      let failedOnce = false;
      let closeCalls = 0;
      const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
        p: fs.PathLike,
        flags?: string | number,
        mode?: fs.Mode,
      ) => {
        if (!failedOnce && String(p) === filePath) {
          failedOnce = true;
          const fakeHandle = {
            stat: async () => ({ isFile: () => true }) as unknown as fs.Stats,
            createReadStream: () =>
              new Readable({
                read() {
                  this.destroy(
                    Object.assign(new Error('EIO: simulated'), { code: 'EIO' }),
                  );
                },
              }),
            close: async () => {
              closeCalls++;
            },
          };
          return Promise.resolve(
            fakeHandle as unknown as fs.promises.FileHandle,
          );
        }
        return orig(p, flags as number, mode);
      }) as typeof fs.promises.open);
      try {
        const first = await loadUsageHistoryWithLive();
        expect(
          first.find((r) => r.sessionId === 'sess-read-err'),
        ).toBeUndefined();
        // The fd is owned explicitly, so it is closed even on the read-error path.
        // fd は明示的に所有されているので、読み込みエラーの経路でも close される。
        expect(closeCalls).toBe(1);
        // The failure was not cached, so the next load rescans and recovers.
        // 失敗はキャッシュされていないので、次の読み込みで再スキャンして回復する。
        const second = await loadUsageHistoryWithLive();
        expect(tokensOf(second, 'sess-read-err')).toBe(1000);
      } finally {
        spy.mockRestore();
      }
    },
  );

  // POSIX-only for the same reason as the read-error companion above.
  // 上の読み込みエラー版と同じ理由で POSIX 限定。
  it.skipIf(process.platform === 'win32')(
    'closes the handle when stat() rejects before a stream exists, and does not cache the failure',
    async () => {
      // stat() can reject (EIO/ESTALE on a network- or FUSE-backed home) after a
      // successful open but before any stream exists to inherit the fd. The
      // handle must still be closed, and the failed scan must not be memoized.
      // stat() は、open が成功した後でストリームが fd を引き継ぐ前に reject しうる（ネットワークや FUSE 上の
      // ホームディレクトリでの EIO/ESTALE）。それでもハンドルは close されなければならず、失敗したスキャンはメモ化してはならない。
      const filePath = plant('sess-stat-err', 1000);
      const orig = fs.promises.open;
      let failedOnce = false;
      let closeCalls = 0;
      let readStreamCalls = 0;
      const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
        p: fs.PathLike,
        flags?: string | number,
        mode?: fs.Mode,
      ) => {
        if (!failedOnce && String(p) === filePath) {
          failedOnce = true;
          const fakeHandle = {
            stat: async () => {
              throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
            },
            createReadStream: () => {
              readStreamCalls++;
              return new Readable({ read() {} });
            },
            close: async () => {
              closeCalls++;
            },
          };
          return Promise.resolve(
            fakeHandle as unknown as fs.promises.FileHandle,
          );
        }
        return orig(p, flags as number, mode);
      }) as typeof fs.promises.open);
      try {
        const first = await loadUsageHistoryWithLive();
        expect(
          first.find((r) => r.sessionId === 'sess-stat-err'),
        ).toBeUndefined();
        expect(closeCalls).toBe(1);
        // The recheck must refuse before any stream is created: counting is
        // discriminating (a createReadStream that throws would be swallowed by
        // the inner catch and produce the same observables).
        // 再確認はストリームを作る前に拒否しなければならない: 呼び出し回数を数えることで判別できる
        // （createReadStream が throw しても内側の catch に握りつぶされ、同じ観測結果になってしまうため）。
        expect(readStreamCalls).toBe(0);
        const second = await loadUsageHistoryWithLive();
        expect(tokensOf(second, 'sess-stat-err')).toBe(1000);
      } finally {
        spy.mockRestore();
      }
    },
  );

  // POSIX-only: fake-handle fd semantics, like the companions above.
  // POSIX 限定: 上の兄弟テストと同様、偽ハンドルの fd の動作に依存する。
  it.skipIf(process.platform === 'win32')(
    'a close() failure after a complete read does not discard the scan',
    async () => {
      // The bytes are fully read; a best-effort close() that rejects must not
      // replace the success (nor, on the read-error path, mask the read error).
      // バイトはすべて読み終えている。ベストエフォートの close() が reject しても、成功結果を置き換えてはならない
      // （読み込みエラー経路では、読み込みエラーを覆い隠してもならない）。
      const filePath = plant('sess-close-err', 1000);
      const orig = fs.promises.open;
      let failedOnce = false;
      const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
        p: fs.PathLike,
        flags?: string | number,
        mode?: fs.Mode,
      ) => {
        if (!failedOnce && String(p) === filePath) {
          failedOnce = true;
          const content = fs.readFileSync(filePath, 'utf8');
          const fakeHandle = {
            stat: async () => ({ isFile: () => true }) as unknown as fs.Stats,
            createReadStream: () =>
              new Readable({
                read() {
                  this.push(content);
                  this.push(null);
                },
              }),
            close: async () => {
              throw Object.assign(new Error('EIO: close failed'), {
                code: 'EIO',
              });
            },
          };
          return Promise.resolve(
            fakeHandle as unknown as fs.promises.FileHandle,
          );
        }
        return orig(p, flags as number, mode);
      }) as typeof fs.promises.open);
      try {
        const first = await loadUsageHistoryWithLive();
        expect(tokensOf(first, 'sess-close-err')).toBe(1000);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it('degrades to a plain open on an inode-0 volume so usage is not silently emptied', async () => {
    // openNoFollow's no-O_NOFOLLOW fallback refuses an inode-0 volume (FAT/exFAT,
    // some SMB) as unverifiable. A usage replay is not identity-sensitive, so it
    // must degrade to the plain non-blocking open and still read the transcript
    // (the gitDiff.ts posture). Force the fallback: hide O_NOFOLLOW and report
    // ino 0 from the pre-open lstat, then load through a freshly imported module.
    //
    // 日本語
    // openNoFollow の O_NOFOLLOW なしフォールバックは、inode 0 のボリューム（FAT/exFAT、一部の SMB）を検証不能として拒否する。
    // 利用量の再生はファイルの同一性に敏感な処理ではないので、通常のノンブロッキング open に格下げして
    // トランスクリプトを読み続けなければならない（gitDiff.ts と同じ方針）。O_NOFOLLOW を隠し、open 前の lstat で
    // ino 0 を返すことでフォールバックを強制し、新たに import し直したモジュール経由で読み込む。
    // 【補足】vi.resetModules() でモジュールキャッシュを捨て、vi.doMock('node:fs') で差し替えた fs を使う新しいインスタンスを
    // 動的 import する。O_NOFOLLOW はシンボリックリンクを辿らずに開く OS フラグ（シンボリックリンク攻撃対策）。
    const filePath = plant('sess-eunv', 1000);
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs')>();
      const modified = {
        ...actual,
        constants: { ...actual.constants, O_NOFOLLOW: undefined },
        promises: {
          ...actual.promises,
          lstat: ((p: fs.PathLike, opts?: unknown) => {
            if (String(p) === filePath) {
              return Promise.resolve({
                isSymbolicLink: () => false,
                dev: 1n,
                ino: 0n,
              });
            }
            return actual.promises.lstat(p, opts as never);
          }) as typeof actual.promises.lstat,
        },
      };
      return { ...modified, default: modified };
    });
    try {
      const { loadUsageHistoryWithLive: load } = await import(
        './usageHistoryService.js'
      );
      const merged = await load();
      expect(tokensOf(merged, 'sess-eunv')).toBe(1000);
    } finally {
      vi.doUnmock('node:fs');
      vi.resetModules();
    }
  });

  // 【補足】ランタイムルートごとのキャッシュは保持数に上限があり（メモリ肥大化を防ぐ）、上限を超えても直近に読んだものは失わないこと。
  it('limits retained runtime root caches without losing recent reads', async () => {
    const originalQwenHome = process.env['QWEN_HOME'];
    const base = process.env['QWEN_HOME']!;
    const originalOpen = fs.promises.open;
    const opened: string[] = [];
    const persistedRecords: UsageSummaryRecord[] = [];
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      opened.push(String(p));
      return originalOpen(p, flags as number, mode);
    }) as typeof fs.promises.open);
    try {
      const roots = Array.from({ length: 65 }, (_, index) => {
        const qwenHomeDir = path.join(base, `runtime-root-${index}`);
        process.env['QWEN_HOME'] = qwenHomeDir;
        const transcript = writeTranscript('project', `session-${index}`, {
          cwd: `/runtime/project-${index}`,
          day: '2026-06-11',
          durationMs: 1000,
          tokens: 100,
        });
        return { qwenHomeDir, transcript };
      });
      for (const root of roots) {
        await loadUsageHistoryWithLive({
          qwenHomeDir: root.qwenHomeDir,
          sinceMs: 0,
          persistedRecords,
        });
      }
      opened.length = 0;
      await loadUsageHistoryWithLive({
        qwenHomeDir: roots[0]!.qwenHomeDir,
        sinceMs: 0,
        persistedRecords,
      });
      expect(
        opened.filter((entry) => entry === roots[0]!.transcript),
      ).toHaveLength(1);
      await loadUsageHistoryWithLive({
        qwenHomeDir: roots.at(-1)!.qwenHomeDir,
        sinceMs: 0,
        persistedRecords,
      });
      expect(
        opened.filter((entry) => entry === roots.at(-1)!.transcript),
      ).toHaveLength(0);
    } finally {
      spy.mockRestore();
      if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalQwenHome;
    }
  });

  // 【補足】変更のないトランスクリプトは 2 回目以降ファイルを開かずキャッシュから返し、伸びたファイルだけを読み直すこと。
  it('serves unchanged transcripts from the replay cache without re-reading them', async () => {
    const paths = [
      plant('sess-cache-a', 100),
      plant('sess-cache-b', 200),
      plant('sess-cache-c', 300),
    ];
    const opened: string[] = [];
    const orig = fs.promises.open;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      opened.push(String(p));
      return orig(p, flags as number, mode);
    }) as typeof fs.promises.open);
    const transcriptOpens = () =>
      opened.filter((p) => paths.includes(p)).length;
    try {
      await loadUsageHistoryWithLive();
      expect(transcriptOpens()).toBe(3); // cold: every transcript read （コールド: すべてのトランスクリプトを読む）

      opened.length = 0;
      await loadUsageHistoryWithLive();
      expect(transcriptOpens()).toBe(0); // warm: no transcript re-read （ウォーム: トランスクリプトの再読み込みなし）

      // Grow one transcript; only it may be re-read on the next load.
      // 1 つのトランスクリプトを伸ばす。次の読み込みで読み直してよいのはそのファイルだけ。
      fs.appendFileSync(
        paths[0]!,
        JSON.stringify({
          sessionId: 'sess-cache-a',
          cwd: '/cache/project',
          uuid: 'u-extra',
          parentUuid: 'u3',
          timestamp: '2026-06-11T00:03:00.000Z',
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': 'qwen-code.api_response',
              'event.timestamp': '2026-06-11T00:03:00.000Z',
              response_id: 'r-extra',
              model: 'qwen-max',
              duration_ms: 500,
              input_token_count: 60,
              output_token_count: 30,
              cached_content_token_count: 0,
              thoughts_token_count: 10,
              total_token_count: 100,
              prompt_id: 'p-extra',
            },
          },
        }) + '\n',
      );
      opened.length = 0;
      const third = await loadUsageHistoryWithLive();
      expect(transcriptOpens()).toBe(1); // only the grown transcript （伸びたトランスクリプトだけ）
      expect(tokensOf(third, 'sess-cache-a')).toBe(200);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】末尾にある巨大な tool_result 行（約 1MB）を JSON.parse しないこと。性能対策の検証で、JSON.parse をスパイして
  // パース対象の文字列長を確認している。
  it('does not JSON-parse a large trailing tool_result line', async () => {
    const sessionId = 'sess-bigtail';
    const dir = path.join(
      process.env['QWEN_HOME']!,
      'projects',
      'cache-project',
      'chats',
    );
    fs.mkdirSync(dir, { recursive: true });
    const base = { sessionId, cwd: '/cache/project' };
    // The FINAL record is a ~1MB tool_result — the shape a session idles on
    // right after a big tool call. It must not be parsed after the loop.
    // 最後のレコードは約 1MB の tool_result — 大きなツール呼び出しの直後にセッションが待機しているときの形。
    // ループの後でこれをパースしてはならない。
    const records = [
      {
        ...base,
        uuid: 'u1',
        parentUuid: null,
        timestamp: '2026-06-11T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', content: 'hi' },
      },
      {
        ...base,
        uuid: 'u2',
        parentUuid: 'u1',
        timestamp: '2026-06-11T00:01:00.000Z',
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.api_response',
            'event.timestamp': '2026-06-11T00:01:00.000Z',
            response_id: 'r1',
            model: 'qwen-max',
            duration_ms: 1200,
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
        timestamp: '2026-06-11T00:02:00.000Z',
        type: 'tool_result',
        message: { role: 'user', content: 'x'.repeat(1024 * 1024) },
      },
    ];
    fs.writeFileSync(
      path.join(dir, `${sessionId}.jsonl`),
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );

    const parseInputLengths: number[] = [];
    const origParse = JSON.parse;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((text: string) => {
      parseInputLengths.push(text.length);
      return origParse(text);
    });
    try {
      const merged = await loadUsageHistoryWithLive();
      expect(tokensOf(merged, sessionId)).toBe(1000);
      // No parse may touch the megabyte trailing payload; header + telemetry
      // lines are a few hundred chars each.
      // メガバイト級の末尾ペイロードには一切パースが触れてはならない。ヘッダー行とテレメトリ行はそれぞれ数百文字程度。
      expect(Math.max(...parseInputLengths)).toBeLessThan(10_000);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】fork（分岐）由来の行を示すマーカーをトップレベルでだけ検出し、大きなペイロード内に入れ子になったマーカーは
  // パースせずに無視すること（継承行を正しく除外するため）。
  it('detects root fork markers without parsing nested markers in large payloads', async () => {
    const sessionId = 'sess-nested-fork';
    const filePath = plant(sessionId, 1000);
    const records = fs
      .readFileSync(filePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    // Put the marker last and add whitespace outside the key/value compact
    // shape. A >64 KiB inherited row is glued to the next native telemetry
    // record: only the inherited object may be discarded, without parsing it.
    //
    // 日本語
    // マーカーを最後に置き、キーと値の詰まった形の外側に空白を入れる。64 KiB を超える継承行が、
    // 次のトランスクリプト由来テレメトリレコードとくっついている: 継承されたオブジェクトだけを、パースせずに捨てなければならない。
    records[0]!['content'] = 'y'.repeat(70 * 1024);
    records[0]!['forkedFrom'] = {
      sessionId: 'parent-session',
      messageUuid: records[0]!['uuid'],
    };
    const inheritedLine = JSON.stringify(records[0]).replace(
      /"forkedFrom":/,
      '"forkedFrom" :',
    );
    records.push({
      sessionId,
      cwd: '/cache/project',
      uuid: 'u-big-tool-result',
      parentUuid: 'u3',
      timestamp: '2026-06-11T00:03:00.000Z',
      type: 'tool_result',
      message: {
        role: 'user',
        content: 'x'.repeat(1024 * 1024),
        response: {
          forkedFrom: { sessionId: 'nested-marker' },
          text: '{"forkedFrom":"quoted-marker",',
        },
      },
    });
    fs.writeFileSync(
      filePath,
      [
        inheritedLine + JSON.stringify(records[1]),
        ...records.slice(2).map((record) => JSON.stringify(record)),
      ].join('\n') + '\n',
    );
    expect(fs.statSync(filePath).size).toBeGreaterThan(1024 * 1024);
    const parseInputLengths: number[] = [];
    const origParse = JSON.parse;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((text: string) => {
      parseInputLengths.push(text.length);
      return origParse(text);
    });
    try {
      const merged = await loadUsageHistoryWithLive();
      expect(tokensOf(merged, sessionId)).toBe(1000);
      expect(Math.max(...parseInputLengths)).toBeLessThan(10_000);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】末尾の小さな行に 2 レコードがくっついている場合、後ろのレコードの（より遅い）timestamp を採用すること。
  it('recovers the later timestamp from a small glued trailing line', async () => {
    const sessionId = 'sess-glued-small';
    const dir = path.join(
      process.env['QWEN_HOME']!,
      'projects',
      'cache-project',
      'chats',
    );
    fs.mkdirSync(dir, { recursive: true });
    const base = { sessionId, cwd: '/cache/project' };
    const u1 = {
      ...base,
      uuid: 'u1',
      parentUuid: null,
      timestamp: '2026-06-11T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', content: 'hi' },
    };
    const u2 = {
      ...base,
      uuid: 'u2',
      parentUuid: 'u1',
      timestamp: '2026-06-11T00:01:00.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': '2026-06-11T00:01:00.000Z',
          response_id: 'r1',
          model: 'qwen-max',
          duration_ms: 1200,
          input_token_count: 600,
          output_token_count: 300,
          cached_content_token_count: 0,
          thoughts_token_count: 100,
          total_token_count: 1000,
          prompt_id: 'p1',
        },
      },
    };
    // Two records fused on the final physical line (interrupted append); the
    // second carries a much later timestamp. The small-tail parse must take the
    // LAST recovered record, not the first.
    //
    // 日本語
    // 最後の物理行に 2 つのレコードが融合している（追記の中断）。2 つ目の方がずっと遅い timestamp を持つ。
    // 小さな末尾用のパース処理は、回復したレコードの最初ではなく「最後」のものを採らなければならない。
    const recA = {
      ...base,
      uuid: 'u3',
      parentUuid: 'u2',
      timestamp: '2026-06-11T00:02:00.000Z',
      type: 'assistant',
      message: { role: 'assistant', content: 'a' },
    };
    const recB = {
      ...base,
      uuid: 'u4',
      parentUuid: 'u3',
      timestamp: '2026-06-11T23:59:00.000Z',
      type: 'assistant',
      message: { role: 'assistant', content: 'b' },
    };
    const body =
      [u1, u2].map((r) => JSON.stringify(r)).join('\n') +
      '\n' +
      JSON.stringify(recA) +
      JSON.stringify(recB) +
      '\n';
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), body);

    const merged = await loadUsageHistoryWithLive();
    const r = merged.find((x) => x.sessionId === sessionId);
    expect(r).toBeDefined();
    expect(tokensOf(merged, sessionId)).toBe(1000);
    expect(r!.timestamp).toBe(new Date('2026-06-11T23:59:00.000Z').getTime());
  });

  // 【補足】64KB を超える末尾行にレコードがくっついている場合も、パースせずに最後のトップレベル timestamp を採用すること。
  it('takes the later timestamp from a large glued trailing line without parsing it', async () => {
    const sessionId = 'sess-glued-large';
    const dir = path.join(
      process.env['QWEN_HOME']!,
      'projects',
      'cache-project',
      'chats',
    );
    fs.mkdirSync(dir, { recursive: true });
    const base = { sessionId, cwd: '/cache/project' };
    const u1 = {
      ...base,
      uuid: 'u1',
      parentUuid: null,
      timestamp: '2026-06-11T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', content: 'hi' },
    };
    const u2 = {
      ...base,
      uuid: 'u2',
      parentUuid: 'u1',
      timestamp: '2026-06-11T00:01:00.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': '2026-06-11T00:01:00.000Z',
          response_id: 'r1',
          model: 'qwen-max',
          duration_ms: 1200,
          input_token_count: 600,
          output_token_count: 300,
          cached_content_token_count: 0,
          thoughts_token_count: 100,
          total_token_count: 1000,
          prompt_id: 'p1',
        },
      },
    };
    // A >64KB final line: a megabyte tool_result fused to a later record. The
    // large-tail branch must take the LAST top-level timestamp as raw text
    // (first-match would pick the earlier one) and must not JSON-parse the line.
    //
    // 日本語
    // 64KB を超える最終行: メガバイト級の tool_result が、より遅いレコードと融合している。大きな末尾用の分岐は、
    // 最後のトップレベルの timestamp を生テキストとして取り出さなければならず（最初の一致だと早い方を拾ってしまう）、
    // 行を JSON パースしてもならない。
    const recA = {
      ...base,
      uuid: 'u3',
      parentUuid: 'u2',
      timestamp: '2026-06-11T00:05:00.000Z',
      type: 'tool_result',
      message: { role: 'user', content: 'x'.repeat(1024 * 1024) },
    };
    const recB = {
      ...base,
      uuid: 'u4',
      parentUuid: 'u3',
      timestamp: '2026-06-11T00:09:00.000Z',
      type: 'assistant',
      message: { role: 'assistant', content: 'ok' },
    };
    const body =
      [u1, u2].map((r) => JSON.stringify(r)).join('\n') +
      '\n' +
      JSON.stringify(recA) +
      JSON.stringify(recB) +
      '\n';
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), body);

    const parseInputLengths: number[] = [];
    const origParse = JSON.parse;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((text: string) => {
      parseInputLengths.push(text.length);
      return origParse(text);
    });
    try {
      const merged = await loadUsageHistoryWithLive();
      const r = merged.find((x) => x.sessionId === sessionId);
      expect(r).toBeDefined();
      expect(tokensOf(merged, sessionId)).toBe(1000);
      expect(r!.timestamp).toBe(new Date('2026-06-11T00:09:00.000Z').getTime());
      expect(Math.max(...parseInputLengths)).toBeLessThan(10_000);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】大きな末尾 tool_result のペイロード内部に入れ子の timestamp があっても、それに惑わされずレコード自身の timestamp を使うこと。
  it('ignores a nested payload timestamp on a large trailing tool_result', async () => {
    const sessionId = 'sess-nested-ts';
    const dir = path.join(
      process.env['QWEN_HOME']!,
      'projects',
      'cache-project',
      'chats',
    );
    fs.mkdirSync(dir, { recursive: true });
    const base = { sessionId, cwd: '/cache/project' };
    const u1 = {
      ...base,
      uuid: 'u1',
      parentUuid: null,
      timestamp: '2026-06-11T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', content: 'hi' },
    };
    const u2 = {
      ...base,
      uuid: 'u2',
      parentUuid: 'u1',
      timestamp: '2026-06-11T00:01:00.000Z',
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': '2026-06-11T00:01:00.000Z',
          response_id: 'r1',
          model: 'qwen-max',
          duration_ms: 1200,
          input_token_count: 600,
          output_token_count: 300,
          cached_content_token_count: 0,
          thoughts_token_count: 100,
          total_token_count: 1000,
          prompt_id: 'p1',
        },
      },
    };
    // A >64KB final tool_result whose own timestamp is 00:05 but whose payload
    // (functionResponse.response) carries a much LATER nested timestamp. The
    // depth-aware scan must keep the record's own 00:05, not the nested 2035.
    //
    // 日本語
    // 64KB を超える最終 tool_result で、自身の timestamp は 00:05 だが、ペイロード（functionResponse.response）は
    // それよりずっと「後」の入れ子の timestamp を持つ。ネストの深さを考慮したスキャンは、入れ子の 2035 年ではなく
    // レコード自身の 00:05 を保たなければならない。
    const recA = {
      ...base,
      uuid: 'u3',
      parentUuid: 'u2',
      timestamp: '2026-06-11T00:05:00.000Z',
      type: 'tool_result',
      message: {
        role: 'user',
        content: [
          {
            functionResponse: {
              name: 'read_file',
              response: {
                timestamp: '2035-01-01T00:00:00.000Z',
                output: 'x'.repeat(100 * 1024),
              },
            },
          },
        ],
      },
    };
    const body =
      [u1, u2].map((r) => JSON.stringify(r)).join('\n') +
      '\n' +
      JSON.stringify(recA) +
      '\n';
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), body);

    const parseInputLengths: number[] = [];
    const origParse = JSON.parse;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((text: string) => {
      parseInputLengths.push(text.length);
      return origParse(text);
    });
    try {
      const merged = await loadUsageHistoryWithLive();
      const r = merged.find((x) => x.sessionId === sessionId);
      expect(r).toBeDefined();
      expect(tokensOf(merged, sessionId)).toBe(1000);
      expect(r!.timestamp).toBe(new Date('2026-06-11T00:05:00.000Z').getTime());
      expect(Math.max(...parseInputLengths)).toBeLessThan(10_000);
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】再生スキャンの同時実行数が、候補ファイル数ぶんの worker を作らず REBUILD_CONCURRENCY（8）以下に制限されること。
  // open を保留状態（pending の Promise）でブロックさせ、その間に何回 open が呼ばれたかを数えて検証している。
  it('bounds the replay scan concurrency instead of one worker per candidate', async () => {
    const paths: string[] = [];
    for (let i = 0; i < 12; i++) paths.push(plant(`sess-conc-${i}`, 100));
    const gated: Array<{
      path: string;
      resolve: (h: fs.promises.FileHandle) => void;
    }> = [];
    let opens = 0;
    let gating = true;
    const orig = fs.promises.open;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(((
      p: fs.PathLike,
      flags?: string | number,
      mode?: fs.Mode,
    ) => {
      if (gating && paths.includes(String(p))) {
        opens++;
        // A pending open: the worker blocks here, so no further opens occur.
        // 保留中の open: worker はここでブロックするので、それ以上の open は起きない。
        return new Promise<fs.promises.FileHandle>((resolve) => {
          gated.push({ path: String(p), resolve });
        });
      }
      return orig(p, flags as number, mode);
    }) as typeof fs.promises.open);
    try {
      const pending = loadUsageHistoryWithLive();
      // Let the persisted-file read settle and the pool start: each worker
      // blocks on its gated open, so no further opens can occur.
      // 永続化ファイルの読み込みを完了させてプールを開始させる: 各 worker はゲート付きの open でブロックするので、
      // それ以上の open は起こりえない。
      await new Promise((r) => setTimeout(r, 150));
      expect(opens).toBeGreaterThan(0);
      expect(opens).toBeLessThanOrEqual(8); // REBUILD_CONCURRENCY （REBUILD_CONCURRENCY の値）
      // Release the gates with real handles and stop gating so the load finishes.
      // 本物のハンドルでゲートを解放し、以後はゲートをやめて読み込みを完了させる。
      gating = false;
      for (const g of gated) {
        g.resolve(
          await orig(g.path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK),
        );
      }
      await pending;
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】Phase 1 の stat の後で FIFO にすり替えられたファイルも、ハングせずに処理を終え（settle）、スキップすること。
  // TOCTOU（チェック時点と使用時点のずれ）対策として、open 後の fd に対する isFile() 再確認が働くことを検証する。
  it.skipIf(process.platform === 'win32')(
    'settles and skips a FIFO swapped in after the Phase-1 stat',
    async () => {
      // A real transcript plus a real FIFO. statSync is fooled into reporting
      // the FIFO as a regular file (Phase 1), so only the fd-level recheck in
      // summarizeTranscriptFile can reject it. O_NONBLOCK keeps the open from
      // blocking (a writerless FIFO then reads as an empty stream), so the
      // settle alone does not witness the recheck; the isFile() check is what
      // refuses a non-regular file, and only its throw logs the message below.
      //
      // 日本語
      // 本物のトランスクリプトと本物の FIFO を用意する。statSync をだまして FIFO を通常ファイルと報告させる（Phase 1）ので、
      // FIFO を拒否できるのは summarizeTranscriptFile 内の fd レベルの再確認だけになる。O_NONBLOCK により open はブロックしない
      // （書き手のいない FIFO は空ストリームとして読める）ので、処理が終わる（settle）ことだけでは再確認の存在を証明できない。
      // 通常ファイル以外を拒否するのは isFile() チェックであり、その throw だけが下記のメッセージをログに出す。
      const real = plant('sess-real', 1000);
      const fifoPath = path.join(path.dirname(real), 'sess-fifo.jsonl');
      const mkfifo = spawnSync('mkfifo', [fifoPath]);
      expect(mkfifo.status).toBe(0);
      const origStat = fs.statSync;
      const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((
        p: fs.PathLike,
      ) => {
        if (String(p) === fifoPath) {
          return {
            isFile: () => true,
            mtimeMs: Date.now(),
            size: 100,
          } as unknown as fs.Stats;
        }
        return origStat(p);
      }) as typeof fs.statSync);
      debugMock.mockClear();
      try {
        const merged = await loadUsageHistoryWithLive();
        expect(merged.map((r) => r.sessionId)).toEqual(['sess-real']);
        // Pin the rejection, not just the settle: only the fd-level isFile()
        // recheck throws "non-regular transcript", which the worker logs. With
        // the recheck deleted the FIFO reads as an empty transcript and this
        // message never appears.
        //
        // 日本語
        // 処理が終わることだけでなく、拒否されたことを固定する: "non-regular transcript" を throw するのは fd レベルの
        // isFile() 再確認だけで、worker がそれをログに出す。再確認を削除すると FIFO は空のトランスクリプトとして読まれ、
        // このメッセージは決して現れない。
        expect(debugMock).toHaveBeenCalledWith(
          expect.stringContaining(`non-regular transcript: ${fifoPath}`),
        );
      } finally {
        statSpy.mockRestore();
        fs.rmSync(fifoPath, { force: true });
      }
    },
  );

  // 【補足】chats ディレクトリに置かれたシンボリックリンクを辿らず（no-follow）、リンク先の利用量を再生しないこと。
  // 悪意あるリンクで他のファイルを読ませる攻撃や、二重計上を防ぐためのセキュリティ上の検証。
  it.skipIf(process.platform === 'win32')(
    'refuses a symlinked transcript rather than replaying its target (no-follow open)',
    async () => {
      // The no-follow open refuses a symlinked final component, so a symlink
      // planted in chats must not replay its target's usage. The target lives
      // outside the chats enumeration with a distinct sessionId: if the open
      // followed symlinks, that session would appear; refused, it must not.
      //
      // 日本語
      // no-follow の open は、パスの最後の要素がシンボリックリンクなら拒否するので、chats に仕込まれたシンボリックリンクは
      // リンク先の利用量を再生してはならない。リンク先は chats の列挙対象外にあり、別の sessionId を持つ:
      // open がシンボリックリンクを辿ればそのセッションが現れ、拒否されれば現れてはならない。
      const real = plant('sess-real', 1000);
      // Reuse the same fixture as the real transcripts (no hand-copied records
      // that could drift and make this negative assertion vacuous), then move
      // the target out of the chats enumeration so it is reachable only through
      // the symlink.
      //
      // 日本語
      // 本物のトランスクリプトと同じテストデータ作成処理を再利用し（手でコピーしたレコードはずれていき、
      // この否定のアサーションを無意味にしかねないため）、その後リンク先を chats の列挙対象外へ移して、
      // シンボリックリンク経由でしか到達できないようにする。
      const targetInChats = plant('sess-link-target', 2000);
      const targetPath = path.join(
        process.env['QWEN_HOME']!,
        'symlink-target.jsonl',
      );
      fs.renameSync(targetInChats, targetPath);
      const linkPath = path.join(path.dirname(real), 'sess-link.jsonl');
      fs.symlinkSync(targetPath, linkPath);
      try {
        const merged = await loadUsageHistoryWithLive();
        expect(merged.map((r) => r.sessionId)).toEqual(['sess-real']);
      } finally {
        fs.rmSync(linkPath, { force: true });
        fs.rmSync(targetPath, { force: true });
      }
    },
  );
});

// Regression for #7384: deleting a session erased its usage from the
// rebuild-from-transcript fallback forever. The salvage runs right before
// transcript deletion.
//
// 日本語
// #7384 の回帰テスト: セッションを削除すると、その利用量が「トランスクリプトからの再構築」によるフォールバックから
// 永久に消えていた。救済（salvage）処理はトランスクリプト削除の直前に実行される。
// 【補足】本番では packages/core/src/services/sessionService.ts がセッション削除前に
// prepare/commitUsageBeforeTranscriptDeletion（またはまとめた persistUsageBeforeTranscriptDeletion）を呼ぶ。
describe('persistUsageBeforeTranscriptDeletion (issue #7384)', () => {
  const tmpHome = useTempQwenHome('qwen-usage-salvage-');

  // 【補足】救済テスト用に、salvage-project 配下へトランスクリプトを置くヘルパー。withTelemetry=false ならトークンなし。
  const plantTranscript = (sessionId: string, withTelemetry: boolean) =>
    writeTranscript('salvage-project', sessionId, {
      cwd: '/salvage/project',
      day: '2026-07-01',
      durationMs: 900,
      ...(withTelemetry ? { tokens: 1000 } : {}),
    });

  // 【補足】削除前の救済で、トランスクリプトの要約が usage_record.jsonl に書かれること。
  it('writes the session summary before the transcript disappears', async () => {
    const filePath = plantTranscript('sess-salvage-1', true);
    await expect(persistUsageBeforeTranscriptDeletion(filePath)).resolves.toBe(
      true,
    );
    const lines = usageLines().map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0].sessionId).toBe('sess-salvage-1');
    expect(lines[0].models['qwen-max'].totalTokens).toBe(1000);
    expect(lines[0].project).toBe('/salvage/project');
  });

  // 【補足】履歴に既に同じセッションがあれば書き込みを省略すること（#4994 のような重複行を作らない）。
  it('skips the write when the history already has the session (no #4994 duplicates)', async () => {
    const filePath = plantTranscript('sess-salvage-2', true);
    await persistUsageBeforeTranscriptDeletion(filePath);
    await expect(persistUsageBeforeTranscriptDeletion(filePath)).resolves.toBe(
      false,
    );
    expect(usageLines()).toHaveLength(1);
  });

  // 【補足】プロジェクト単位の削除救済が、別プロジェクトのレコードを消したり壊したりしないこと。
  it('project-scoped deletion salvage preserves another project', async () => {
    const sessionId = 'sess-salvage-other-project';
    const filePath = writeTranscript('salvage-other-project', sessionId, {
      cwd: '/salvage/project-b',
      day: '2026-07-01',
      durationMs: 900,
      tokens: 200,
    });
    persistSessionUsage({
      sessionId,
      project: '/salvage/project-a',
      startTime: new Date('2026-07-01T00:00:00Z'),
      endTime: new Date('2026-07-01T00:01:00Z'),
      metrics: makeMetrics(),
    });

    const prepared = await prepareUsageBeforeTranscriptDeletion(filePath);
    expect(prepared?.record.project).toBe('/salvage/project-b');
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    const lines = usageLines().map((line) => JSON.parse(line));
    expect(lines.map((line) => line.project)).toEqual([
      '/salvage/project-a',
      '/salvage/project-b',
    ]);
    expect(lines[1].models['qwen-max'].totalTokens).toBe(200);
  });

  // 【補足】救済中に別プロジェクトの書き込みが同時に発生しても、その書き込みが失われないこと。
  it('project-scoped deletion salvage survives a concurrent other-project write', async () => {
    const sessionId = 'sess-salvage-concurrent-project';
    const filePath = writeTranscript('salvage-concurrent-project', sessionId, {
      cwd: '/salvage/project-b',
      day: '2026-07-01',
      durationMs: 900,
      tokens: 200,
    });
    const prepared = await prepareUsageBeforeTranscriptDeletion(filePath);
    persistSessionUsage({
      sessionId,
      project: '/salvage/project-a',
      startTime: new Date('2026-07-01T00:00:00Z'),
      endTime: new Date('2026-07-01T00:01:00Z'),
      metrics: makeMetrics(),
    });

    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);
    expect(usageLines().map((line) => JSON.parse(line).project)).toEqual([
      '/salvage/project-a',
      '/salvage/project-b',
    ]);
  });

  // 【補足】正式な利用量が永続化された後で、古い救済結果を追記しないこと（二重計上防止）。
  it('does not append stale salvage after authoritative usage is persisted', async () => {
    const sessionId = 'sess-salvage-race';
    const filePath = plantTranscript(sessionId, true);
    const prepared = await prepareUsageBeforeTranscriptDeletion(filePath);
    expect(prepared).not.toBeNull();
    persistSessionUsage({
      sessionId,
      project: '/salvage/project',
      startTime: new Date('2026-07-01T00:00:00Z'),
      endTime: new Date('2026-07-01T00:01:00Z'),
      metrics: makeMetrics(),
    });

    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(false);
    expect(usageLines()).toHaveLength(1);
  });

  // 【補足】後の run-scoped レコードと期間が重ならないトランスクリプトの履歴は、救済して並べて残すこと。
  it('salvages disjoint transcript history beside a later run-scoped record', async () => {
    const sessionId = 'sess-salvage-disjoint';
    const filePath = plantTranscript(sessionId, true);
    persistSessionUsage({
      sessionId,
      project: '/salvage/project',
      startTime: new Date('2026-07-01T01:00:00Z'),
      endTime: new Date('2026-07-01T01:01:00Z'),
      metrics: makeMetrics(),
    });

    const prepared = await prepareUsageBeforeTranscriptDeletion(filePath);
    expect(prepared).not.toBeNull();
    expect(commitUsageBeforeTranscriptDeletion(prepared!)).toBe(true);

    const lines = usageLines().map((line) => JSON.parse(line));
    expect(lines).toHaveLength(2);
    expect(lines.at(-1)?.transcriptRebuild).toBe(true);
  });

  // 【補足】テレメトリを含まないトランスクリプトでは false を返し、何も書かないこと。
  it('returns false for a transcript with no telemetry and writes nothing', async () => {
    const filePath = plantTranscript('sess-salvage-3', false);
    await expect(persistUsageBeforeTranscriptDeletion(filePath)).resolves.toBe(
      false,
    );
    expect(fs.existsSync(usagePath())).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'salvage refuses a symlinked transcript without throwing or persisting (no-follow)',
    async () => {
      // The shared reader is no-follow for every caller, including the salvage:
      // a symlinked transcript is refused (the salvage never throws) and nothing
      // is written. If the open followed the link, the target's usage would be
      // persisted instead.
      //
      // 日本語
      // 共有の読み込み処理は救済も含めすべての呼び出し元で no-follow: シンボリックリンクのトランスクリプトは拒否され
      // （救済は決して throw しない）、何も書かれない。open がリンクを辿っていたら、代わりにリンク先の利用量が永続化されてしまう。
      const target = plantTranscript('sess-salvage-link-target', true);
      const linkPath = path.join(
        path.dirname(target),
        'sess-salvage-link.jsonl',
      );
      fs.symlinkSync(target, linkPath);
      try {
        await expect(
          persistUsageBeforeTranscriptDeletion(linkPath),
        ).resolves.toBe(false);
        expect(fs.existsSync(usagePath())).toBe(false);
      } finally {
        fs.rmSync(linkPath, { force: true });
      }
    },
  );

  // 【補足】request/tool/hook の lifecycle イベント（処理の開始・終了を知らせるフレーム）は利用量ではないので、
  // 再構築・救済の両方で無視すること。メトリクスの有無 × イベント種別の 6 パターンを it.each で検証する。
  it.each([
    [false, 'request_lifecycle'],
    [true, 'request_lifecycle'],
    [false, 'tool_lifecycle'],
    [true, 'tool_lifecycle'],
    [false, 'hook_lifecycle'],
    [true, 'hook_lifecycle'],
  ] as const)(
    'ignores lifecycle frames during usage rebuild and salvage (metrics: %s, event: %s)',
    async (withMetrics, eventName) => {
      const sessionId = `sess-lifecycle-${withMetrics}`;
      const filePath = plantTranscript(sessionId, withMetrics);
      const started = {
        'event.name': eventName,
        v: 1,
        kind: eventName === 'tool_lifecycle' ? 'tool' : 'request',
        ...(eventName === 'tool_lifecycle'
          ? {
              callId: 'call',
              toolName: 'read_file',
              executionStatus: 'running',
            }
          : {}),
        executionId: 'execution',
        sessionId,
        promptId: `${sessionId}########1`,
        model: 'qwen-max',
        startedAt: 100,
        phase: 'started',
      };
      fs.appendFileSync(
        filePath,
        [
          started,
          {
            ...started,
            phase: 'ended',
            endedAt: 120,
            durationMs: 20,
            outcome: 'cancelled',
            ...(eventName === 'tool_lifecycle'
              ? { executionStatus: 'cancelled', executionDurationMs: 20 }
              : {}),
          },
        ]
          .map((uiEvent, i) =>
            JSON.stringify({
              uuid: `lifecycle-${i}`,
              parentUuid: i === 0 ? 'u1' : 'lifecycle-0',
              sessionId,
              cwd: '/salvage/project',
              timestamp: '2026-07-01T00:01:00.000Z',
              type: 'system',
              subtype: 'ui_telemetry',
              systemPayload: { uiEvent },
            }),
          )
          .join('\n') + '\n',
      );

      const rebuilt = await loadUsageHistory(undefined, {
        persistRebuild: false,
      });
      expect(rebuilt).toHaveLength(withMetrics ? 1 : 0);
      expect(aggregateUsage(rebuilt, 'all').sessionCount).toBe(
        withMetrics ? 1 : 0,
      );
      const prepared = await prepareUsageBeforeTranscriptDeletion(filePath);
      if (withMetrics) {
        expect(prepared?.record.models['qwen-max']?.totalTokens).toBe(1000);
      } else {
        expect(prepared).toBeNull();
        await expect(
          persistUsageBeforeTranscriptDeletion(filePath),
        ).resolves.toBe(false);
        expect(fs.existsSync(usagePath())).toBe(false);
      }
    },
  );

  // 【補足】トランスクリプトが存在しなくても救済処理が例外を投げないこと（削除処理自体を止めないため）。
  it('never throws for a missing transcript', async () => {
    await expect(
      persistUsageBeforeTranscriptDeletion(
        path.join(tmpHome(), 'nope', 'missing.jsonl'),
      ),
    ).resolves.toBe(false);
  });
});

// 【補足】スキル（skills）の利用回数集計を検証する。skills を持つ / 持たないレコードを skillRecord で作る。
describe('aggregateUsage — skills', () => {
  function skillRecord(
    sessionId: string,
    skills?: UsageSummaryRecord['skills'],
  ): UsageSummaryRecord {
    return {
      version: 1,
      sessionId,
      timestamp: Date.now(),
      startTime: Date.now(),
      project: '/p',
      durationMs: 0,
      totalLatencyMs: 0,
      models: { m: { ...modelUsage(1, 0, 0, 0), totalLatencyMs: 0 } },
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      files: { linesAdded: 0, linesRemoved: 0 },
      ...(skills ? { skills } : {}),
    };
  }

  // 【補足】複数セッションのスキル回数を合算し、回数の多い順に並べること。
  it('sums skill counts across sessions, sorted by count desc', () => {
    const report = aggregateUsage(
      [
        skillRecord('a', {
          totalCalls: 3,
          totalSuccess: 3,
          totalFail: 0,
          byName: {
            qreview: { count: 2, success: 2, fail: 0 },
            simplify: { count: 1, success: 1, fail: 0 },
          },
        }),
        skillRecord('b', {
          totalCalls: 1,
          totalSuccess: 1,
          totalFail: 0,
          byName: { qreview: { count: 1, success: 1, fail: 0 } },
        }),
      ],
      'all',
    );
    expect(report.skills.totalCalls).toBe(4);
    expect(report.skills.topSkills).toEqual([
      { name: 'qreview', count: 3, success: 3, fail: 0 },
      { name: 'simplify', count: 1, success: 1, fail: 0 },
    ]);
  });

  // 【補足】topSkills は上位 25 件に制限され、回数の多いスキルが残ること。
  it('caps topSkills at 25, keeping the highest-count skills', () => {
    const byName: NonNullable<UsageSummaryRecord['skills']>['byName'] = {};
    for (let i = 0; i < 40; i++) {
      byName[`skill-${i}`] = { count: i + 1, success: i + 1, fail: 0 };
    }
    const report = aggregateUsage(
      [
        skillRecord('a', {
          totalCalls: 820,
          totalSuccess: 820,
          totalFail: 0,
          byName,
        }),
      ],
      'all',
    );
    expect(report.skills.topSkills.length).toBe(25);
    expect(report.skills.topSkills[0]!.name).toBe('skill-39');
  });

  // 【補足】skills フィールドのない古いレコードは集計に影響しないこと。
  it('is inert for records without a skills field', () => {
    const report = aggregateUsage([skillRecord('a')], 'all');
    expect(report.skills.totalCalls).toBe(0);
    expect(report.skills.topSkills).toEqual([]);
  });
});

// 【補足】getTimeRangeBounds（'week' / 'month' 等の期間の開始時刻）が、ローカルタイムゾーンの暦日で計算されることを検証する。
// process.env.TZ を書き換えてタイムゾーンを固定し、afterEach で元に戻す。
describe('getTimeRangeBounds — local calendar-day windows', () => {
  const originalTimeZone = process.env['TZ'];
  afterEach(() => {
    vi.useRealTimers();
    if (originalTimeZone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = originalTimeZone;
  });

  // 【補足】夏時間（DST）の切り替えをまたいでも、期間に余分な境界日が加わらないこと。
  // ニューヨークでは 2026-03-08 に夏時間が始まる（1 日が 23 時間になる）ため、ミリ秒で日数を引くと 1 日ずれうる。
  it('does not add a boundary day across a DST transition', () => {
    process.env['TZ'] = 'America/New_York';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T04:30:00Z'));
    expect(localDateKey(getTimeRangeBounds('week').start.getTime())).toBe(
      '2026-03-02',
    );
    expect(localDateKey(getTimeRangeBounds('month').start.getTime())).toBe(
      '2026-02-07',
    );
  });
});
