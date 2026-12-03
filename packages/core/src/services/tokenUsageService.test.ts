/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import { AuthType } from '../core/contentGenerator.js';
import { Storage } from '../config/storage.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { ApiResponseEvent } from '../telemetry/types.js';
import { setDebugLogSession } from '../utils/debugLogger.js';
import * as jsonl from '../utils/jsonl-utils.js';
import {
  MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS,
  __overrideNowForTesting,
  apiResponseEventToTokenUsageRecord,
  exportTokenUsageSummary,
  formatTokenUsageSummaryAsCsv,
  formatTokenUsageSummaryAsJson,
  getTokenUsageExecutionIds,
  getTokenUsageExecutionRecords,
  getTokenUsageFilePath,
  getTokenUsageSessionIds,
  getTokenUsageUnidentifiedSessionIds,
  isCompleteLedgerExecutionEvidence,
  loadTokenUsageDailyByModel,
  mergeTokenUsageExecutionIds,
  mergeTokenUsageSessionIds,
  queryTokenUsage,
  recordTokenUsageFromApiResponse,
  recordTokenUsageFromApiResponseBestEffort,
  resetTokenUsageFailureLogging,
  subtractTokenUsageFromDailyByModel,
} from './tokenUsageService.js';
import type {
  TokenUsageCompletedMonthCache,
  TokenUsageDailyByModel,
  TokenUsageRecord,
} from './tokenUsageService.js';
import {
  buildUsageDashboard,
  loadUsageDashboardSources,
  localDateKey,
  setLedgerTranscriptScope,
} from './usage-dashboard-service.js';
import {
  persistSessionUsage,
  type UsageSummaryRecord,
} from './usageHistoryService.js';
import { SessionService } from './sessionService.js';
import {
  UiTelemetryService,
  uiTelemetryService,
  type UiEvent,
} from '../telemetry/uiTelemetry.js';
import { EVENT_API_RESPONSE } from '../telemetry/constants.js';

// 【補足】このファイルの役割: tokenUsageService.ts（API 応答ごとのトークン使用量を
// 月別 JSONL 台帳 `<runtimeBaseDir>/usage/token-usage-YYYY-MM.jsonl` に記録・集計するサービス）の単体テスト。
// 検証対象は大きく次の 4 群:
// 1. 記録: ApiResponseEvent → 台帳レコードへの変換（個人情報を残さない、トークン数の正規化）と、
//    ベストエフォート書き込み（失敗しても例外を投げず、ログはエラーコードごとにレート制限）。
// 2. 集計: queryTokenUsage()（/stats 用の日/月サマリー）と JSON/CSV エクスポート（CSV インジェクション対策含む）。
// 3. ダッシュボード用の日別×モデル別集計 loadTokenUsageDailyByModel() と、完了済みの月のキャッシュ再利用・無効化。
// 4. 「証拠（evidence）」メタデータ: 台帳行がどのセッション/実行 ID（executionId）由来かを保持し、
//    usage-dashboard-service.ts がセッション記録と台帳の重複を差し引けるようにする仕組み（上限件数・マージ）。
// 実ファイルを一時ディレクトリに書くため、環境変数 QWEN_RUNTIME_DIR / QWEN_HOME をテストごとに差し替える。
describe('tokenUsageService', () => {
  let tempDir: string;
  let originalRuntimeDir: string | undefined;
  let originalQwenHome: string | undefined;
  let originalDebugLogFileEnv: string | undefined;

  // 【補足】各テストの前準備: 偽タイマーで現在時刻を 2026-05-25 に固定し（localDate の判定を安定させる）、
  // 台帳の保存先を毎回新しい一時ディレクトリへ向ける。元の環境変数は afterEach で戻すため退避しておく。
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-25T10:00:00.000Z'));
    originalRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    originalQwenHome = process.env['QWEN_HOME'];
    originalDebugLogFileEnv = process.env['QWEN_DEBUG_LOG_FILE'];
    tempDir = await mkdtemp(path.join(tmpdir(), 'qwen-token-usage-'));
    process.env['QWEN_RUNTIME_DIR'] = tempDir;
    process.env['QWEN_HOME'] = tempDir;
  });

  // 【補足】後片付け: モック・タイマー・デバッグログ設定・失敗ログのレート制限状態・環境変数・
  // Storage のランタイムディレクトリ上書きを元に戻し、一時ディレクトリを削除する。
  // モジュール内の状態（レート制限用 Map 等）がテスト間で漏れると結果が順序依存になるため。
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    setDebugLogSession(null);
    resetTokenUsageFailureLogging();
    if (originalRuntimeDir === undefined) {
      delete process.env['QWEN_RUNTIME_DIR'];
    } else {
      process.env['QWEN_RUNTIME_DIR'] = originalRuntimeDir;
    }
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    if (originalDebugLogFileEnv === undefined) {
      delete process.env['QWEN_DEBUG_LOG_FILE'];
    } else {
      process.env['QWEN_DEBUG_LOG_FILE'] = originalDebugLogFileEnv;
    }
    Storage.setRuntimeBaseDir(null);
    await rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】テスト用の ApiResponseEvent（テレメトリの API 応答イベント）を作るヘルパー。
  // options で認証方式・サブエージェント名・応答 ID・所要時間・タイムスタンプを上書きできる。
  // event['event.timestamp'] はドットを含むキー名なのでブラケット記法でアクセスしている。
  function createEvent(
    model: string,
    promptId: string,
    usageData: GenerateContentResponseUsageMetadata,
    options: {
      timestamp?: string;
      authType?: string;
      responseId?: string;
      subagentName?: string;
      durationMs?: number;
    } = {},
  ): ApiResponseEvent {
    const event = new ApiResponseEvent(
      options.responseId ?? `${promptId}-response`,
      model,
      options.durationMs ?? 100,
      promptId,
      options.authType ?? AuthType.USE_GEMINI,
      usageData,
      undefined,
      options.subagentName,
    );
    event['event.timestamp'] = options.timestamp ?? '2026-05-25T10:00:00.000Z';
    return event;
  }

  // 【補足】セッション ID 'session-1' を持つ最小限の Config。
  const fakeConfig = () =>
    makeFakeConfig({
      sessionId: 'session-1',
      targetDir: path.join(tempDir, 'project'),
    });

  /** Usage with only prompt, candidates and total token counts. （プロンプト・出力（candidates）・合計のトークン数だけを持つ usage。） */
  const usage = (
    promptTokenCount: number,
    candidatesTokenCount: number,
    totalTokenCount: number,
  ): GenerateContentResponseUsageMetadata => ({
    promptTokenCount,
    candidatesTokenCount,
    totalTokenCount,
  });

  // 【補足】イベントを作って台帳へ書き込む（await 可能な版）ショートカット。
  // `...event: Parameters<typeof createEvent>` は createEvent の引数リストの型をそのまま可変長引数として受け取る書き方。
  const recordUsage = (
    config: ReturnType<typeof makeFakeConfig>,
    ...event: Parameters<typeof createEvent>
  ) => recordTokenUsageFromApiResponse(config, createEvent(...event));

  // 【補足】よく使うクエリ「2026-05-25 の日次」。`as const` で period をリテラル型 'day' に固定する。
  const may25 = { period: 'day', value: '2026-05-25' } as const;

  // 【補足】console.error をスパイ化して出力を抑止しつつ、呼ばれ方を検証できるようにする。
  const silenceStderr = () =>
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

  // 【補足】「会話記録（transcript）が無い実行」のダッシュボードを組み立てるヘルパー。手順:
  // 1. 各 API 応答を台帳に書き、同時に UI テレメトリにも流してセッションのライブ集計を作る。
  // 2. persistSessionUsage() でセッション単位の使用量記録（usage history）を保存する。
  // 3. loadUsageDashboardSources() で台帳とセッション記録の両方を読み込み、buildUsageDashboard() で集計する。
  // 同じ API 応答が台帳とセッション記録の両方に現れるため、二重計上されないかの検証に使う。
  const buildTranscriptlessRunDashboard = async (
    startTime: Date,
    endTime: Date,
    responses: ApiResponseEvent[],
  ) => {
    const originalQwenHome = process.env['QWEN_HOME'];
    const config = fakeConfig();
    const sessionId = config.getSessionId();
    const telemetry = new UiTelemetryService();
    process.env['QWEN_HOME'] = tempDir;
    try {
      for (const response of responses) {
        await recordTokenUsageFromApiResponse(config, response);
        telemetry.addEvent(
          { ...response, 'event.name': EVENT_API_RESPONSE } as UiEvent,
          sessionId,
        );
      }
      persistSessionUsage({
        sessionId,
        startTime,
        endTime,
        project: path.join(tempDir, 'identified-project'),
        metrics: telemetry.getLiveMetrics(),
      });
      vi.setSystemTime(Math.max(Date.now(), endTime.getTime()));
      const sources = await loadUsageDashboardSources([tempDir]);
      return buildUsageDashboard(
        sources.records,
        { range: 'all' },
        sources.ledgerDaily,
        sources.runtimeScopes,
      );
    } finally {
      if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalQwenHome;
    }
  };

  // 【補足】イベント → 台帳レコードの変換。トークン数・ローカル日付/月・source（サブエージェント名）が
  // 入る一方、promptId / responseId / プロジェクトパス / 応答本文といった個人情報や内容に結び付く
  // 情報は保存しないこと（プライバシー保護）を確認する。
  it('maps an API response event to a privacy-preserving usage record', () => {
    const config = fakeConfig();
    const event = createEvent(
      'qwen-model',
      'prompt-1',
      {
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        cachedContentTokenCount: 3,
        thoughtsTokenCount: 5,
        totalTokenCount: 35,
      },
      {
        authType: AuthType.QWEN_OAUTH,
        subagentName: 'agent-a',
      },
    );

    const record = apiResponseEventToTokenUsageRecord(config, event);

    expect(record).toMatchObject({
      schemaVersion: 1,
      timestamp: '2026-05-25T10:00:00.000Z',
      localDate: '2026-05-25',
      localMonth: '2026-05',
      sessionId: 'session-1',
      model: 'qwen-model',
      authType: AuthType.QWEN_OAUTH,
      source: 'agent-a',
      inputTokens: 10,
      outputTokens: 20,
      cachedTokens: 3,
      thoughtsTokens: 5,
      totalTokens: 35,
      apiDurationMs: 100,
    });
    expect(record).not.toHaveProperty('promptId');
    expect(record).not.toHaveProperty('responseId');
    expect(record).not.toHaveProperty('projectRoot');
    expect(record).not.toHaveProperty('response_text');
  });

  // 【補足】タイムスタンプが不正・欠落していても例外にせず、現在時刻（偽タイマーの 2026-05-25）で日付区分すること。
  it('uses current local date when API timestamps are missing or invalid', () => {
    const config = fakeConfig();
    const invalidEvent = createEvent('model-a', 'prompt-1', usage(1, 2, 3));
    invalidEvent['event.timestamp'] = 'not-a-date';
    const missingEvent = createEvent('model-b', 'prompt-2', usage(1, 2, 3));
    Reflect.deleteProperty(missingEvent, 'event.timestamp');

    const invalidRecord = apiResponseEventToTokenUsageRecord(
      config,
      invalidEvent,
    );
    const missingRecord = apiResponseEventToTokenUsageRecord(
      config,
      missingEvent,
    );

    expect(invalidRecord.localDate).toBe('2026-05-25');
    expect(invalidRecord.localMonth).toBe('2026-05');
    expect(missingRecord.timestamp).toBe('2026-05-25T10:00:00.000Z');
    expect(missingRecord.localDate).toBe('2026-05-25');
    expect(missingRecord.localMonth).toBe('2026-05');
  });

  // 【補足】3 件を記録すると同じ月のファイルに 3 行追記され、日次クエリ（5/25）では 5/26 の行を除いた
  // 2 件だけが合計されること。モデル別・認証方式別のグループ化も確認する。
  it('persists API usage to monthly JSONL and aggregates daily totals', async () => {
    const config = fakeConfig();

    await recordUsage(config, 'model-a', 'prompt-1', {
      promptTokenCount: 10,
      candidatesTokenCount: 20,
      cachedContentTokenCount: 5,
      thoughtsTokenCount: 2,
      totalTokenCount: 32,
    });
    await recordUsage(
      config,
      'model-b',
      'prompt-2',
      {
        promptTokenCount: 7,
        candidatesTokenCount: 8,
        cachedContentTokenCount: 1,
        thoughtsTokenCount: 0,
        totalTokenCount: 15,
      },
      {
        authType: AuthType.USE_VERTEX_AI,
        timestamp: '2026-05-25T12:00:00.000Z',
      },
    );
    await recordUsage(config, 'model-a', 'prompt-3', usage(100, 100, 200), {
      timestamp: '2026-05-26T12:00:00.000Z',
    });

    const fileContent = await readFile(
      getTokenUsageFilePath('2026-05'),
      'utf-8',
    );
    expect(fileContent.trim().split('\n')).toHaveLength(3);

    const summary = await queryTokenUsage(may25);

    expect(summary.totals).toMatchObject({
      requests: 2,
      inputTokens: 17,
      outputTokens: 28,
      cachedTokens: 6,
      thoughtsTokens: 2,
      totalTokens: 47,
      apiDurationMs: 200,
    });
    expect(summary.byModel.map((group) => group.key)).toEqual([
      'model-a',
      'model-b',
    ]);
    expect(summary.byAuthType.map((group) => group.key)).toEqual([
      AuthType.USE_GEMINI,
      AuthType.USE_VERTEX_AI,
    ]);
  });

  // 【補足】ベストエフォート版は書き込み失敗（ディスクフル ENOSPC）でも例外を投げず、
  // ENOENT 以外のエラーは console.error に出してユーザーが気付けるようにすること。
  // 書き込みは非同期で待たないため vi.waitFor() でログ出力をポーリングして待つ。
  it('swallows best-effort write errors and surfaces non-ENOENT failures', async () => {
    const config = fakeConfig();
    const event = createEvent('model-a', 'prompt-1', usage(1, 2, 3));
    const error = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const writeSpy = vi.spyOn(jsonl, 'writeLine').mockRejectedValueOnce(error);
    const stderrSpy = silenceStderr();

    expect(() =>
      recordTokenUsageFromApiResponseBestEffort(config, event),
    ).not.toThrow();

    expect(writeSpy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(stderrSpy).toHaveBeenCalledWith(
        '[token-usage] Write failed (ENOSPC):',
        'disk full',
      );
    });
  });

  // 【補足】書き込み以前のレコード変換（getSessionId）で同期的に例外が出ても外へ漏らさず、書き込みもしないこと。
  it('swallows synchronous best-effort record conversion errors', () => {
    const config = {
      getSessionId: () => {
        throw Object.assign(new Error('session unavailable'), {
          code: 'EACCES',
        });
      },
    } as unknown as ReturnType<typeof makeFakeConfig>;
    const event = createEvent('model-a', 'prompt-1', usage(1, 2, 3));
    const writeSpy = vi.spyOn(jsonl, 'writeLine');
    const stderrSpy = silenceStderr();

    expect(() =>
      recordTokenUsageFromApiResponseBestEffort(config, event),
    ).not.toThrow();

    expect(writeSpy).not.toHaveBeenCalled();
    expect(stderrSpy).toHaveBeenCalledWith(
      '[token-usage] Write failed (EACCES):',
      'session unavailable',
    );
  });

  // 【補足】失敗ログのレート制限の検証。__overrideNowForTesting で時刻を手動制御し、手順を追う:
  // 1. ENOSPC 初回 → 表示（1 回）
  // 2. ENOSPC 2 回目（クールダウン 60 秒以内）→ 抑制（1 回のまま）
  // 3. EACCES（別のエラーコード）→ コードごとに独立なので表示（2 回）
  // 4. 61 秒進めて ENOSPC → 再表示し、抑制した件数「1 similar suppressed」を添える（3 回）
  // 永続的な失敗でコンソールが埋まるのを防ぎつつ、問題は見えるようにするための仕組み。
  it('suppresses repeated console.error for same error code within 60s cooldown, re-fires after cooldown', async () => {
    const config = fakeConfig();
    const event = createEvent('model-a', 'prompt-1', usage(1, 2, 3));
    const error = Object.assign(new Error('disk full'), { code: 'ENOSPC' });

    let fakeNow = 1000000;
    __overrideNowForTesting(() => fakeNow);

    const stderrSpy = silenceStderr();

    /** Fails the next write with `err`, records best-effort, then runs `check`. （次の書き込みを `err` で失敗させてベストエフォート記録を行い、その後 `check` を実行する。） */
    async function failNextWrite(err: Error, check: () => Promise<void>) {
      const writeSpy = vi.spyOn(jsonl, 'writeLine').mockRejectedValueOnce(err);
      try {
        recordTokenUsageFromApiResponseBestEffort(config, event);
        await check();
      } finally {
        writeSpy.mockRestore();
      }
    }

    // --- First failure: should log ---
    // --- 1 回目の失敗: ログに出るはず ---
    await failNextWrite(error, async () => {
      await vi.waitFor(() => {
        expect(stderrSpy).toHaveBeenCalledTimes(1);
      });
      expect(stderrSpy).toHaveBeenCalledWith(
        '[token-usage] Write failed (ENOSPC):',
        'disk full',
      );
    });

    // --- Second failure, same code, within cooldown: suppressed ---
    // --- 2 回目の失敗（同じコード、クールダウン中）: 抑制される ---
    await failNextWrite(error, async () => {
      await vi.runAllTimers();
      // Still only 1 call — the second was suppressed
      // まだ 1 回だけ。2 回目は抑制された
      expect(stderrSpy).toHaveBeenCalledTimes(1);
    });

    const eaccesError = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    await failNextWrite(eaccesError, async () => {
      await vi.waitFor(() => {
        expect(stderrSpy).toHaveBeenCalledTimes(2);
      });
      expect(stderrSpy).toHaveBeenCalledWith(
        '[token-usage] Write failed (EACCES):',
        'permission denied',
      );
    });

    // --- Advance time past cooldown: should log again with suppression count ---
    // --- クールダウンを過ぎるまで時間を進める: 抑制件数付きで再びログに出るはず ---
    fakeNow += 61_000;
    await failNextWrite(error, async () => {
      await vi.waitFor(() => {
        expect(stderrSpy).toHaveBeenCalledTimes(3);
      });
      expect(stderrSpy).toHaveBeenLastCalledWith(
        '[token-usage] Write failed (ENOSPC):',
        'disk full (1 similar suppressed since last log)',
      );
    });
  });

  // 【補足】ENOENT（ディレクトリが無い等）は想定内の一時的失敗として扱い、stderr には出さないこと（デバッグログのみ）。
  it('does not surface best-effort ENOENT write failures to stderr', async () => {
    const config = fakeConfig();
    const event = createEvent('model-a', 'prompt-1', usage(1, 2, 3));
    const error = Object.assign(new Error('missing directory'), {
      code: 'ENOENT',
    });
    const writeSpy = vi.spyOn(jsonl, 'writeLine').mockRejectedValueOnce(error);
    const stderrSpy = silenceStderr();

    recordTokenUsageFromApiResponseBestEffort(config, event);

    expect(writeSpy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(writeSpy).toHaveBeenCalledTimes(1);
    });
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  // 【補足】月次サマリーの 4 種類のグループ（モデル別・認証方式別・モデル×認証方式・source 別）の集計と、
  // totalTokens 降順の並び順を確認する。subagentName 無しの記録は source 'main'（メインエージェント）になる。
  it('aggregates monthly model, auth type, model/auth, and source groups', async () => {
    const config = fakeConfig();

    await recordUsage(config, 'model-a', 'prompt-1', usage(1, 2, 3), {
      authType: AuthType.USE_GEMINI,
      subagentName: 'agent-a',
    });
    await recordUsage(config, 'model-a', 'prompt-2', usage(4, 5, 9), {
      authType: AuthType.USE_VERTEX_AI,
      subagentName: 'agent-a',
    });
    await recordUsage(config, 'model-b', 'prompt-3', usage(6, 7, 13), {
      authType: AuthType.USE_GEMINI,
    });

    const summary = await queryTokenUsage({
      period: 'month',
      value: '2026-05',
    });

    expect(summary.totals.totalTokens).toBe(25);
    expect(summary.byModel).toEqual([
      expect.objectContaining({ key: 'model-b', totalTokens: 13 }),
      expect.objectContaining({ key: 'model-a', totalTokens: 12 }),
    ]);
    expect(summary.byAuthType).toEqual([
      expect.objectContaining({ key: AuthType.USE_GEMINI, totalTokens: 16 }),
      expect.objectContaining({ key: AuthType.USE_VERTEX_AI, totalTokens: 9 }),
    ]);
    expect(summary.byModelAndAuthType).toEqual([
      expect.objectContaining({
        key: `model-b|${AuthType.USE_GEMINI}`,
        model: 'model-b',
        authType: AuthType.USE_GEMINI,
        totalTokens: 13,
      }),
      expect.objectContaining({
        key: `model-a|${AuthType.USE_VERTEX_AI}`,
        totalTokens: 9,
      }),
      expect.objectContaining({
        key: `model-a|${AuthType.USE_GEMINI}`,
        totalTokens: 3,
      }),
    ]);
    expect(summary.bySource).toEqual([
      expect.objectContaining({ key: 'main', totalTokens: 13 }),
      expect.objectContaining({ key: 'agent-a', totalTokens: 12 }),
    ]);
  });

  // 【補足】内訳が全部 0 でもプロバイダーが合計（1500）だけ返した場合、その合計を捨てずに保持すること。
  it('preserves a provider grand total when token components are absent', async () => {
    await recordUsage(fakeConfig(), 'total-only', 'prompt-total-only', {
      promptTokenCount: 0,
      candidatesTokenCount: 0,
      cachedContentTokenCount: 0,
      thoughtsTokenCount: 0,
      totalTokenCount: 1500,
    });

    const summary = await queryTokenUsage(may25);
    const daily = await loadTokenUsageDailyByModel(may25.value);

    expect(summary.totals.totalTokens).toBe(1500);
    expect(daily.get(may25.value)?.get('total-only')?.totalTokens).toBe(1500);
  });

  // 【補足】totalTokenCount が無ければ内訳から合計を組み立てる（10 + 20 + 7 = 37。cached は input の内数なので足さない）。
  it('falls back to component totals when API total is missing', async () => {
    const config = fakeConfig();

    await recordUsage(config, 'model-a', 'prompt-1', {
      promptTokenCount: 10,
      candidatesTokenCount: 20,
      cachedContentTokenCount: 5,
      thoughtsTokenCount: 7,
    });

    const summary = await queryTokenUsage(may25);

    expect(summary.totals.totalTokens).toBe(37);
    expect(summary.totals.cachedTokens).toBe(5);
  });

  // 【補足】OpenAI 互換系・Qwen OAuth 系の認証方式では、candidates（出力）に推論トークンが既に含まれる。
  // 合計が無い（0）場合に thoughts を再加算すると二重計上になるので、合計は input + output = 1200 になること。
  // it.each で 4 つの認証方式それぞれについて同じ検証を繰り返す。
  it.each([
    AuthType.USE_OPENAI,
    AuthType.USE_OPENAI_RESPONSES,
    AuthType.QWEN_OAUTH,
    AuthType.QWEN_SUBSCRIPTION,
  ])('does not add thoughts again for %s when total is missing', (authType) => {
    const event = createEvent(
      'model-a',
      'prompt-1',
      {
        promptTokenCount: 1000,
        candidatesTokenCount: 200,
        thoughtsTokenCount: 50,
        totalTokenCount: 0,
      },
      { authType },
    );

    const record = apiResponseEventToTokenUsageRecord(fakeConfig(), event);

    expect(record.outputTokens).toBe(200);
    expect(record.thoughtsTokens).toBe(50);
    expect(record.totalTokens).toBe(1200);
    expect(record.inputTokens + record.outputTokens).toBe(record.totalTokens);
  });

  // 【補足】promptTokenCount が 0 ならキャッシュ分（5）を入力トークンとみなす（5 + 20 + 7 = 32）。
  it('uses cached tokens as fallback input when prompt tokens are missing', async () => {
    const config = fakeConfig();

    await recordUsage(config, 'model-a', 'prompt-1', {
      promptTokenCount: 0,
      candidatesTokenCount: 20,
      cachedContentTokenCount: 5,
      thoughtsTokenCount: 7,
    });

    const summary = await queryTokenUsage(may25);

    expect(summary.totals.totalTokens).toBe(32);
    expect(summary.totals.inputTokens).toBe(5);
    expect(summary.totals.cachedTokens).toBe(5);
  });

  // 【補足】該当月のファイルが無い（未使用）場合はエラーにせず、すべて 0 のサマリーを返すこと。
  it('returns empty summaries for missing usage files', async () => {
    const summary = await queryTokenUsage({
      period: 'month',
      value: '2026-04',
    });

    expect(summary.totals).toEqual({
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 0,
      apiDurationMs: 0,
    });
    expect(summary.byModel).toEqual([]);
  });

  // 【補足】一方、権限エラー（EACCES）などの読み込み失敗は 0 件と区別できなくなるので握りつぶさず例外にすること。
  // jsonl.read に throwOnNonEnoentError: true を渡していることも確認する。
  it('surfaces token usage read failures instead of returning zero totals', async () => {
    const error = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    const readSpy = vi.spyOn(jsonl, 'read').mockRejectedValueOnce(error);

    await expect(
      queryTokenUsage({ period: 'month', value: '2026-05' }),
    ).rejects.toThrow('permission denied');
    expect(readSpy).toHaveBeenCalledWith(getTokenUsageFilePath('2026-05'), {
      throwOnNonEnoentError: true,
    });
  });

  // 【補足】台帳に壊れた行（id 欠落・sessionId 欠落・必須項目欠落・JSON でない行）が混ざっていても、
  // 正しい 1 行だけを集計し、捨てた件数（3/4。JSON でない行は別扱い）をデバッグログに記録すること。
  // デバッグログを実ファイルで確認するため、このテストだけ実時間タイマーに戻している。
  it('tolerates malformed JSONL lines while querying', async () => {
    vi.useRealTimers();
    process.env['QWEN_DEBUG_LOG_FILE'] = '1';
    const filePath = getTokenUsageFilePath('2026-05');
    const sessionId = 'token-usage-read-test';
    setDebugLogSession({ getSessionId: () => sessionId });
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(
      filePath,
      [
        '{"schemaVersion":1,"id":"ok","timestamp":"2026-05-25T00:00:00.000Z","localDate":"2026-05-25","localMonth":"2026-05","sessionId":"s","model":"model-a","authType":"gemini","source":"main","inputTokens":1,"outputTokens":2,"cachedTokens":0,"thoughtsTokens":0,"totalTokens":3,"apiDurationMs":4}',
        '{"schemaVersion":1,"timestamp":"2026-05-25T00:00:00.000Z","localDate":"2026-05-25","localMonth":"2026-05","sessionId":"s","model":"model-a","authType":"gemini","source":"main","inputTokens":100,"outputTokens":100,"cachedTokens":0,"thoughtsTokens":0,"totalTokens":200,"apiDurationMs":4}',
        '{"schemaVersion":1,"id":"missing-session","timestamp":"2026-05-25T00:00:00.000Z","localDate":"2026-05-25","localMonth":"2026-05","model":"model-a","authType":"gemini","source":"main","inputTokens":100,"outputTokens":100,"cachedTokens":0,"thoughtsTokens":0,"totalTokens":200,"apiDurationMs":4}',
        '{"schemaVersion":1,"id":"invalid"}',
        'not-json',
      ].join('\n'),
      'utf-8',
    );

    const summary = await queryTokenUsage(may25);

    expect(summary.totals.totalTokens).toBe(3);
    expect(summary.totals.requests).toBe(1);
    await vi.waitFor(async () => {
      const log = await readFile(Storage.getDebugLogPath(sessionId), 'utf-8');
      expect(log).toContain(`Dropped 3/4 invalid record(s) from ${filePath}`);
    });
  });

  // 【補足】自分より新しい schemaVersion（2）の行は形式を解釈できないので無視し、既知の版（1）だけ読むこと。
  it('reads older compatible schema versions', async () => {
    const filePath = getTokenUsageFilePath('2026-05');
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(
      filePath,
      [
        '{"schemaVersion":1,"id":"ok","timestamp":"2026-05-25T00:00:00.000Z","localDate":"2026-05-25","localMonth":"2026-05","sessionId":"s","model":"model-a","authType":"gemini","source":"main","inputTokens":1,"outputTokens":2,"cachedTokens":0,"thoughtsTokens":0,"totalTokens":3,"apiDurationMs":4}',
        '{"schemaVersion":2,"id":"future","timestamp":"2026-05-25T00:00:00.000Z","localDate":"2026-05-25","localMonth":"2026-05","sessionId":"s","model":"model-a","authType":"gemini","source":"main","inputTokens":100,"outputTokens":100,"cachedTokens":0,"thoughtsTokens":0,"totalTokens":200,"apiDurationMs":4}',
      ].join('\n'),
      'utf-8',
    );

    const summary = await queryTokenUsage(may25);

    expect(summary.totals.totalTokens).toBe(3);
    expect(summary.totals.requests).toBe(1);
  });

  // 【補足】エクスポートの検証。JSON は余計なプロパティを含まないこと。CSV では
  // - `=` で始まる値に ' を前置（表計算ソフトで数式として実行される CSV インジェクションの対策）
  // - `"` を含む値は "" にエスケープしてダブルクォートで囲む（RFC 4180 形式）
  // ことを確認する。
  it('exports summaries as JSON and escaped CSV', async () => {
    const config = fakeConfig();
    await recordUsage(config, '=cmd|quoted', 'prompt-1', usage(1, 2, 3), {
      authType: 'auth"quoted',
    });

    const json = await exportTokenUsageSummary({
      period: 'day',
      value: '2026-05-25',
      format: 'json',
    });
    expect(JSON.parse(json)).toMatchObject({
      period: 'day',
      value: '2026-05-25',
      totals: { totalTokens: 3 },
    });
    expect(JSON.parse(json)).not.toHaveProperty('coordination');

    const csv = formatTokenUsageSummaryAsCsv(await queryTokenUsage(may25));
    expect(csv).toContain('day,2026-05-25,total,total,,,,1,1,2,0,0,3,100');
    expect(csv).toContain(
      "day,2026-05-25,model,'=cmd|quoted,'=cmd|quoted,,,1,1,2,0,0,3,100",
    );
    expect(csv).toContain(
      'day,2026-05-25,auth_type,"auth""quoted",,"auth""quoted",,1,1,2,0,0,3,100',
    );
  });

  // 【補足】= + - @ タブで始まる値は、先頭に空白があっても数式とみなされうるので、すべて ' を前置すること。
  it('escapes formula-like CSV fields after leading whitespace', () => {
    const group = (key: string) => ({
      key,
      model: key,
      requests: 1,
      inputTokens: 1,
      outputTokens: 2,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 3,
      apiDurationMs: 100,
    });
    const formulaKeys = [
      '=SUM(A1)',
      ' =SUM(A1)',
      '+SUM(A1)',
      ' +SUM(A1)',
      '-SUM(A1)',
      ' -SUM(A1)',
      '@SUM(A1)',
      ' @SUM(A1)',
      '\tSUM(A1)',
    ];
    const csv = formatTokenUsageSummaryAsCsv({
      period: 'day',
      value: '2026-05-25',
      generatedAt: '2026-05-25T10:00:00.000Z',
      totals: {
        requests: 9,
        inputTokens: 9,
        outputTokens: 18,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 27,
        apiDurationMs: 900,
      },
      byModel: formulaKeys.map(group),
      byAuthType: [],
      byModelAndAuthType: [],
      bySource: [],
    });

    // Each formula-like key (even after leading whitespace) gets a ' prefix.
    // 数式に見えるキーには（先頭に空白があっても）すべて ' が前置される。
    for (const key of formulaKeys)
      expect(csv).toContain(
        `day,2026-05-25,model,'${key},'${key},,,1,1,2,0,0,3,100`,
      );
  });

  // 【補足】ベストエフォート版は呼び出し元を待たせず（戻り値は void）、裏で書き込みが完了すること。
  it('persists best-effort records asynchronously without blocking callers', async () => {
    const config = fakeConfig();

    recordTokenUsageFromApiResponseBestEffort(
      config,
      createEvent('model-a', 'prompt-1', usage(1, 2, 3)),
    );

    const fileContent = await vi.waitFor(() =>
      readFile(getTokenUsageFilePath('2026-05'), 'utf-8'),
    );
    expect(fileContent).toContain('"model":"model-a"');
  });

  // 【補足】旧バージョンの書き込み処理が推論トークンを二重に足して保存した行（total=1250）を読み込む際に、
  // 台帳集計・ダッシュボード・/stats サマリー・JSON/CSV のすべてで 1200 に補正されること（後方互換）。
  it.each([AuthType.USE_OPENAI, AuthType.QWEN_SUBSCRIPTION])(
    'reads pre-upgrade chat-completions reasoning only once for %s',
    async (authType) => {
      // The old writer could store 1000 + 200 + 50 as total=1250 for openai.
      // 旧版の書き込み処理は openai で 1000 + 200 + 50 を total=1250 として保存することがあった。
      const filePath = getTokenUsageFilePath('2026-05');
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(
        filePath,
        JSON.stringify({
          schemaVersion: 1,
          id: 'legacy-reasoning',
          timestamp: '2026-05-25T10:00:00.000Z',
          localDate: '2026-05-25',
          localMonth: '2026-05',
          sessionId: 'legacy-session',
          model: 'qwen-model',
          authType,
          source: 'main',
          inputTokens: 1000,
          outputTokens: 200,
          cachedTokens: 0,
          thoughtsTokens: 50,
          totalTokens: 1250,
          apiDurationMs: 50,
        }) + '\n',
      );

      const ledgerDaily = await loadTokenUsageDailyByModel('2026-05-25');

      expect(ledgerDaily.get('2026-05-25')?.get('qwen-model')).toMatchObject({
        outputTokens: 200,
        totalTokens: 1200,
      });
      const dashboard = buildUsageDashboard(
        [],
        { range: 'today' },
        ledgerDaily,
      );
      expect(dashboard.summary).toMatchObject({
        totalTokens: 1200,
        inputTokens: 1000,
        outputTokens: 200,
        thoughtsTokens: 50,
        requests: 1,
      });
      const summary = await queryTokenUsage({
        period: 'day',
        value: '2026-05-25',
      });
      expect(summary.totals).toMatchObject({
        totalTokens: 1200,
        inputTokens: 1000,
        outputTokens: 200,
        thoughtsTokens: 50,
        requests: 1,
      });
      expect(
        JSON.parse(formatTokenUsageSummaryAsJson(summary)).totals.totalTokens,
      ).toBe(1200);
      expect(formatTokenUsageSummaryAsCsv(summary).split('\n')[1]).toBe(
        'day,2026-05-25,total,total,,,,1,1000,200,0,50,1200,50',
      );
    },
  );

  // 【補足】ダッシュボード用の日別×モデル別集計（Map<日付, Map<モデル, カウンタ>>）が正しく作られること。
  it('aggregates the ledger per local day and model', async () => {
    const config = fakeConfig();
    await recordUsage(config, 'model-a', 'p1', usage(100, 10, 110));
    await recordUsage(config, 'model-a', 'p2', usage(200, 20, 220));
    await recordUsage(config, 'model-b', 'p3', usage(5, 1, 6));
    await recordUsage(config, 'model-a', 'p4', usage(7, 3, 10), {
      timestamp: '2026-05-24T10:00:00.000Z',
    });

    const table = await loadTokenUsageDailyByModel('2026-05-01');

    expect([...table.keys()].sort()).toEqual(['2026-05-24', '2026-05-25']);
    expect(table.get('2026-05-25')?.get('model-a')).toEqual({
      requests: 2,
      inputTokens: 300,
      outputTokens: 30,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 330,
      // Two responses at the fixture's default 100 ms each.
      // フィクスチャ既定の 100 ms の応答が 2 件。
      apiDurationMs: 200,
    });
    expect(table.get('2026-05-25')?.get('model-b')?.requests).toBe(1);
    expect(table.get('2026-05-24')?.get('model-a')?.totalTokens).toBe(10);
  });

  // 【補足】複数のランタイムディレクトリ（root-a / root-b）の台帳を別々に読み、セッション ID の証拠を
  // マージできること。マージ先（first）には両方の ID が入り、マージ元（second）は変更されないことを確認する。
  // Storage.runWithResolvedRuntimeBaseDir(root, fn) は fn の実行中だけ台帳の保存先を root に切り替える。
  it('merges session evidence across runtime roots without mutating the source', async () => {
    const day = '2026-05-25';
    const roots = [path.join(tempDir, 'root-a'), path.join(tempDir, 'root-b')];
    for (const root of roots) {
      const sessionId = path.basename(root);
      Storage.runWithResolvedRuntimeBaseDir(root, () => {
        const filePath = getTokenUsageFilePath('2026-05');
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(
          filePath,
          JSON.stringify({
            schemaVersion: 1,
            id: `${sessionId}-request`,
            timestamp: `${day}T10:00:00.000Z`,
            localDate: day,
            localMonth: '2026-05',
            sessionId,
            model: 'qwen-max',
            authType: 'openai',
            source: 'main',
            inputTokens: 10,
            outputTokens: 1,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 11,
            apiDurationMs: 1,
          }) + '\n',
        );
      });
    }
    const [first, second] = await Promise.all(
      roots.map((root) =>
        Storage.runWithResolvedRuntimeBaseDir(root, () =>
          loadTokenUsageDailyByModel(day),
        ),
      ),
    );

    mergeTokenUsageSessionIds(first, second);
    expect(getTokenUsageSessionIds(first, day, 'qwen-max')).toEqual(
      new Set(['root-a', 'root-b']),
    );
    expect(getTokenUsageSessionIds(second, day, 'qwen-max')).toEqual(
      new Set(['root-b']),
    );
  });

  // 【補足】完了済みの月（現在時刻を 5/1 にして 4 月を「過去の月」にする）のキャッシュ利用中に、
  // 読み込みと同時に行が追記された場合の整合性の検証。手順:
  // 1. 4/15 と 4/30 の行を書き、1 回目の読み込みで 4 月分をキャッシュに載せる。
  // 2. 開始日を 4/15 にして再読み込みすると、期間内の証拠を作るためファイルを再走査する。
  //    その読み込み開始時（createReadStream のモック内）に 4/15 の行 middle-b を追記する。
  // 3. 返されたテーブルのカウンタ（2 件）と実行 ID 証拠（middle-a, middle-b）が同じ再走査結果に
  //    揃っていること、キャッシュ側（1 件のまま）は汚染されないことを確認する。
  // 4. 最後に middle-b を差し引くと 1 件に戻る＝カウンタと証拠の食い違いが無いこと。
  // カウンタと証拠がずれると、ダッシュボードの重複除去で差し引きすぎ/不足が起きる。
  it('keeps cached counters coherent with a rescan during a late append', async () => {
    vi.setSystemTime(new Date(2026, 4, 1, 12));
    const timestamp = '2026-04-15T04:00:00.000Z';
    const day = localDateKey(Date.parse(timestamp));
    const first: TokenUsageRecord = {
      schemaVersion: 1,
      id: 'middle-a',
      executionId: 'middle-a',
      timestamp,
      localDate: day,
      localMonth: '2026-04',
      sessionId: 'session-1',
      model: 'model-a',
      authType: 'openai',
      source: 'main',
      inputTokens: 1,
      outputTokens: 0,
      cachedTokens: 0,
      thoughtsTokens: 0,
      totalTokens: 1,
      apiDurationMs: 1,
    };
    const appended: TokenUsageRecord = {
      ...first,
      id: 'middle-b',
      executionId: 'middle-b',
    };
    const later = {
      ...first,
      id: 'latest-c',
      executionId: 'latest-c',
      timestamp: '2026-04-30T04:00:00.000Z',
      localDate: '2026-04-30',
    };
    const file = getTokenUsageFilePath('2026-04');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      [first, later].map((row) => JSON.stringify(row)).join('\n') + '\n',
      'utf8',
    );
    const cache: TokenUsageCompletedMonthCache = new Map();
    await loadTokenUsageDailyByModel('2026-04-01', cache);
    const originalStream = fs.createReadStream;
    let appendedBeforeRead = false;
    const stream = vi.spyOn(fs, 'createReadStream').mockImplementation(((
      filePath: fs.PathLike,
      options?: Parameters<typeof fs.createReadStream>[1],
    ) => {
      if (!appendedBeforeRead) {
        appendedBeforeRead = true;
        fs.appendFileSync(filePath as string, `${JSON.stringify(appended)}\n`);
      }
      return originalStream(filePath, options);
    }) as typeof fs.createReadStream);
    try {
      const table = await loadTokenUsageDailyByModel(day, cache);
      expect(table.get(day)?.get('model-a')).toMatchObject({
        requests: 2,
        totalTokens: 2,
      });
      expect(getTokenUsageExecutionIds(table, day, 'model-a')).toEqual(
        new Set(['middle-a', 'middle-b']),
      );
      expect(cache.get(file)?.get(day)?.get('model-a')?.requests).toBe(1);
      subtractTokenUsageFromDailyByModel(table, appended);
      expect(table.get(day)?.get('model-a')).toMatchObject({
        requests: 1,
        totalTokens: 1,
      });
    } finally {
      stream.mockRestore();
    }
  });

  // 【補足】完了済みの月のキャッシュ再利用の検証。開始日が 4/20 でも 4/01 でも、4 月のファイルは
  // 1 回しか読まない（createReadStream 1 回）。キャッシュからでもセッション ID 証拠が取れること。
  // その後 4 月へ追記するとファイルの mtime/size が変わるので 1 回だけ再読み込みされ（2 回目）、
  // 変化が無ければ再びキャッシュが使われる（2 回のまま）ことも確認する。
  it('reuses completed-month aggregates across different start days', async () => {
    const config = fakeConfig();
    await recordUsage(config, 'past', 'p1', usage(100, 10, 110), {
      timestamp: '2026-04-20T10:00:00.000Z',
    });
    await recordUsage(config, 'past', 'p2', usage(40, 8, 48), {
      timestamp: '2026-04-10T10:00:00.000Z',
    });
    const readStream = vi.spyOn(fs, 'createReadStream');
    const completedMonths = new Map();
    const sum = (
      daily: Awaited<ReturnType<typeof loadTokenUsageDailyByModel>>,
    ) => {
      let total = 0;
      for (const models of daily.values()) {
        for (const model of models.values()) total += model.totalTokens;
      }
      return total;
    };

    expect(
      sum(await loadTokenUsageDailyByModel('2026-04-20', completedMonths)),
    ).toBe(110);
    expect(
      sum(await loadTokenUsageDailyByModel('2026-04-01', completedMonths)),
    ).toBe(158);
    expect(readStream).toHaveBeenCalledOnce();
    expect(completedMonths.has(getTokenUsageFilePath('2026-04'))).toBe(true);
    const cached = await loadTokenUsageDailyByModel(
      '2026-04-20',
      completedMonths,
    );
    expect(getTokenUsageSessionIds(cached, '2026-04-20', 'past')).toEqual(
      new Set([config.getSessionId()]),
    );

    await recordUsage(config, 'past', 'late', usage(200, 20, 220), {
      timestamp: '2026-04-20T12:00:00.000Z',
    });
    expect(
      sum(await loadTokenUsageDailyByModel('2026-04-01', completedMonths)),
    ).toBe(378);
    expect(readStream).toHaveBeenCalledTimes(2);
    expect(
      sum(await loadTokenUsageDailyByModel('2026-04-01', completedMonths)),
    ).toBe(378);
    expect(readStream).toHaveBeenCalledTimes(2);
  });

  // 【補足】読み込み中（最初の data イベント時）に追記が起きた場合の検証。1 回目の結果は 110 か 220 の
  // どちらもあり得る（ストリームが追記分を読むかはタイミング次第）が、キャッシュのシグネチャは
  // 読み込み「前」の stat を保存しているので、2 回目で必ず不一致となり再読み込みされて 220 になる。
  // 3 回目はキャッシュが有効（読み込みは計 2 回）。読み込み後の stat を保存すると追記分を見逃したまま
  // キャッシュが固定されてしまうため、それを防ぐ仕組みのテスト。
  it('invalidates a completed-month cache after an append during reading', async () => {
    await recordUsage(fakeConfig(), 'past', 'first', usage(100, 10, 110), {
      timestamp: '2026-04-20T10:00:00.000Z',
    });
    const filePath = getTokenUsageFilePath('2026-04');
    const firstRow = JSON.parse(await readFile(filePath, 'utf8'));
    const original = fs.createReadStream;
    let injected = false;
    const stream = vi
      .spyOn(fs, 'createReadStream')
      .mockImplementation((file, options) => {
        const input = original(file, options as BufferEncoding);
        if (String(file) === filePath && !injected) {
          injected = true;
          input.once('data', () => {
            fs.appendFileSync(
              filePath,
              JSON.stringify({ ...firstRow, id: 'late-row' }) + '\n',
            );
          });
        }
        return input;
      });
    const total = (records: TokenUsageDailyByModel) =>
      [...records.values()]
        .flatMap((models) => [...models.values()])
        .reduce((sum, model) => sum + model.totalTokens, 0);
    const cache = new Map();

    const firstRead = total(
      await loadTokenUsageDailyByModel('2026-04-01', cache),
    );
    expect([110, 220]).toContain(firstRead);
    expect(injected).toBe(true);
    expect(total(await loadTokenUsageDailyByModel('2026-04-01', cache))).toBe(
      220,
    );
    expect(total(await loadTokenUsageDailyByModel('2026-04-01', cache))).toBe(
      220,
    );
    expect(stream).toHaveBeenCalledTimes(2);
  });

  // 【補足】同じキャッシュオブジェクトを使っても、ランタイムディレクトリ（QWEN_RUNTIME_DIR）を切り替えたら
  // 前のディレクトリのデータ（'past'）が混ざらないこと。キャッシュのキーが台帳ファイルの絶対パスなので分離される。
  it('does not reuse completed-month data across runtime directories', async () => {
    const firstHome = tempDir;
    const secondHome = await mkdtemp(
      path.join(tmpdir(), 'qwen-token-other-home-'),
    );
    const completedMonths = new Map();
    try {
      await recordUsage(fakeConfig(), 'past', 'p1', usage(100, 10, 110), {
        timestamp: '2026-04-20T10:00:00.000Z',
      });
      const first = await loadTokenUsageDailyByModel(
        '2026-04-01',
        completedMonths,
      );
      expect(first.get('2026-04-20')?.get('past')?.totalTokens).toBe(110);

      process.env['QWEN_RUNTIME_DIR'] = secondHome;
      Storage.setRuntimeBaseDir(secondHome);
      const empty = await loadTokenUsageDailyByModel(
        '2026-04-01',
        completedMonths,
      );
      expect(empty.size).toBe(0);
      await recordUsage(fakeConfig(), 'other', 'p2', usage(30, 5, 35), {
        timestamp: '2026-04-20T12:00:00.000Z',
      });
      const second = await loadTokenUsageDailyByModel(
        '2026-04-01',
        completedMonths,
      );
      expect(second.get('2026-04-20')?.get('other')?.totalTokens).toBe(35);
      expect(second.get('2026-04-20')?.has('past')).toBe(false);
    } finally {
      process.env['QWEN_RUNTIME_DIR'] = firstHome;
      Storage.setRuntimeBaseDir(firstHome);
      await rm(secondHome, { recursive: true, force: true });
    }
  });

  // 【補足】当月（追記され続ける）はキャッシュ対象外で、毎回読み直して最新の追記を反映すること（キャッシュは空のまま）。
  it('always re-reads the current month after a real append', async () => {
    const config = fakeConfig();
    await recordUsage(config, 'current', 'p1', usage(20, 4, 24));
    const readStream = vi.spyOn(fs, 'createReadStream');
    const completedMonths = new Map();
    const sum = (
      daily: Awaited<ReturnType<typeof loadTokenUsageDailyByModel>>,
    ) => {
      let total = 0;
      for (const models of daily.values()) {
        for (const model of models.values()) total += model.totalTokens;
      }
      return total;
    };

    expect(
      sum(await loadTokenUsageDailyByModel('2026-05-01', completedMonths)),
    ).toBe(24);
    await recordUsage(config, 'current', 'p2', usage(80, 20, 100));
    expect(
      sum(await loadTokenUsageDailyByModel('2026-05-01', completedMonths)),
    ).toBe(124);
    expect(readStream).toHaveBeenCalledTimes(2);
    expect(completedMonths.size).toBe(0);
  });

  // 【補足】開始日より前の日（5/24）と前の月（4 月のファイル）は集計に含めないこと。
  it('skips days and months before the requested start', async () => {
    const config = fakeConfig();
    await recordUsage(config, 'model-a', 'p1', usage(1, 1, 2));
    await recordUsage(config, 'model-a', 'p2', usage(9, 9, 18), {
      timestamp: '2026-05-24T10:00:00.000Z',
    });
    await recordUsage(config, 'model-a', 'p3', usage(50, 50, 100), {
      timestamp: '2026-04-30T10:00:00.000Z',
    });

    const table = await loadTokenUsageDailyByModel('2026-05-25');

    expect([...table.keys()]).toEqual(['2026-05-25']);
    expect(table.get('2026-05-25')?.get('model-a')?.totalTokens).toBe(2);
  });

  // 【補足】usage ディレクトリ自体が無くてもエラーにせず空の Map を返すこと。
  it('returns an empty table when no ledger was ever written', async () => {
    await expect(loadTokenUsageDailyByModel('2026-05-01')).resolves.toEqual(
      new Map(),
    );
  });

  // 【補足】API 応答に実行 ID（execution_id）が無ければ、台帳にも実行 ID 証拠を作らないこと（undefined）。
  it('omits request execution identity when the response has none', async () => {
    const event = createEvent('model-a', 'p1', usage(4, 6, 10));
    await recordTokenUsageFromApiResponse(fakeConfig(), event);

    expect(
      getTokenUsageExecutionIds(
        await loadTokenUsageDailyByModel('2026-05-01'),
        localDateKey(Date.parse(event['event.timestamp'])),
        'model-a',
      ),
    ).toBeUndefined();
    expect(event.execution_id).toBeUndefined();
  });

  // 【補足】実行 ID 付きの行（ファイルを直接書き換えて executionId を付与）について、
  // 初回読み込み・キャッシュからの読み込み・別テーブルへのマージのいずれでも実行 ID 証拠が失われないこと。
  // `cache.values().next().value!` は Map の最初の値を取り出す書き方（! は undefined でないと断言する非 null アサーション）。
  it('preserves execution identity in snapshots and merged tables', async () => {
    const cache: TokenUsageCompletedMonthCache = new Map();
    await recordUsage(fakeConfig(), 'model-a', 'p1', usage(10, 0, 10), {
      timestamp: '2026-04-20T10:00:00.000Z',
    });
    const file = getTokenUsageFilePath('2026-04');
    const [line] = (await readFile(file, 'utf8')).trim().split('\n');
    const row = JSON.parse(line!) as Record<string, unknown>;
    row['executionId'] = 'completed-month-request';
    await writeFile(file, `${JSON.stringify(row)}\n`, 'utf8');

    const first = await loadTokenUsageDailyByModel('2026-04-01', cache);
    const fromCache = await loadTokenUsageDailyByModel('2026-04-01', cache);
    const merged: TokenUsageDailyByModel = new Map();
    mergeTokenUsageExecutionIds(merged, cache.values().next().value!);

    const requestDay = localDateKey(Date.parse('2026-04-20T10:00:00.000Z'));
    for (const table of [first, fromCache, merged]) {
      expect(getTokenUsageExecutionIds(table, requestDay, 'model-a')).toEqual(
        new Set(['completed-month-request']),
      );
    }
  });

  // 【補足】証拠の行数が上限 MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS（1 万件）を 1 件超えた場合の検証。
  // メモリを使いすぎないよう証拠は破棄して「不完全」扱いにするが、カウンタ（requests / totalTokens）は
  // 全件分を正しく保持すること。不完全な証拠はキャッシュ経由でもマージ先でも不完全のまま伝播し、
  // 呼び出し側（usage-dashboard-service.ts）は厳密な突き合わせをやめて保守的な処理に切り替える。
  it('bounds execution evidence while preserving all counters', async () => {
    const timestamp = '2026-05-25T10:00:00.000Z';
    const localDate = localDateKey(Date.parse(timestamp));
    const localMonth = localDate.slice(0, 7);
    const file = getTokenUsageFilePath(localMonth);
    await mkdir(path.dirname(file), { recursive: true });
    const count = MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS + 1;
    const rows = Array.from({ length: count }, (_, index) =>
      JSON.stringify({
        schemaVersion: 1,
        id: `budget-${index}`,
        executionId: `budget-${index}`,
        timestamp,
        localDate,
        localMonth,
        sessionId: 'session-1',
        model: 'model-a',
        authType: 'openai',
        source: 'main',
        inputTokens: 1,
        outputTokens: 0,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 1,
        apiDurationMs: 1,
      }),
    ).join('\n');
    await writeFile(file, `${rows}\n`, 'utf8');

    const cache: TokenUsageCompletedMonthCache = new Map();
    const table = await loadTokenUsageDailyByModel('2026-05-01', cache);
    expect(table.get(localDate)?.get('model-a')).toMatchObject({
      requests: count,
      totalTokens: count,
    });
    expect(isCompleteLedgerExecutionEvidence(table)).toBe(false);
    expect(
      getTokenUsageExecutionRecords(table, localDate, 'model-a'),
    ).toBeUndefined();
    expect(
      getTokenUsageExecutionIds(table, localDate, 'model-a'),
    ).toBeUndefined();
    expect(
      isCompleteLedgerExecutionEvidence(
        await loadTokenUsageDailyByModel('2026-05-01', cache),
      ),
    ).toBe(false);
    const merged: TokenUsageDailyByModel = new Map();
    mergeTokenUsageExecutionIds(merged, table);
    expect(isCompleteLedgerExecutionEvidence(merged)).toBe(false);

    // 【補足】ここからはダッシュボード側の挙動。同じ API 応答（budget-0）を含むセッション使用量記録
    // （UsageSummaryRecord）を台帳と一緒に集計する。証拠が不完全なので実行 ID での厳密な重複判定はできない。
    // 1. トランスクリプト（会話記録ファイル）が無い: 台帳がこのセッションを含むと確認できないため、
    //    セッション記録も別途加算され count + 1 になる（安全側＝取りこぼさない側に倒す）。
    // 2. 検証可能なトランスクリプトを作成: 旧来の互換判定（その日・そのセッションの台帳行がある）で
    //    台帳がセッションを含むとみなせるので、セッション記録は加算されず count になる。
    const record: UsageSummaryRecord = {
      version: 1,
      sessionId: 'session-1',
      timestamp: Date.parse(timestamp),
      startTime: Date.parse(timestamp) - 1_000,
      project: tempDir,
      durationMs: 1_000,
      totalLatencyMs: 1,
      models: {
        'model-a': {
          requests: 1,
          inputTokens: 1,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 1,
          totalLatencyMs: 1,
        },
      },
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      files: { linesAdded: 0, linesRemoved: 0 },
      runScoped: true,
      requestExecutionIds: ['budget-0'],
      successfulRequestExecutionIds: ['budget-0'],
    };
    setLedgerTranscriptScope(table, {
      root: tempDir,
      pathsBySessionId: new Map(),
    });
    expect(
      buildUsageDashboard([record], { range: 'all' }, table, [
        { records: [record], ledgerDaily: table },
      ]).summary,
    ).toMatchObject({ totalTokens: count + 1, requests: count + 1 });

    const transcript = new SessionService(record.project, {
      runtimeBaseDir: tempDir,
    }).getSessionTranscriptPath(record.sessionId);
    expect(fs.existsSync(transcript)).toBe(false);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({
        sessionId: record.sessionId,
        cwd: record.project,
        timestamp: new Date(record.startTime).toISOString(),
        type: 'user',
        message: { role: 'user', content: 'verified transcript' },
      })}\n`,
    );
    setLedgerTranscriptScope(table, {
      root: tempDir,
      pathsBySessionId: new Map([[record.sessionId, new Set([transcript])]]),
    });
    expect(fs.existsSync(transcript)).toBe(true);
    expect(
      buildUsageDashboard([record], { range: 'all' }, table, [
        { records: [record], ledgerDaily: table },
      ]).summary,
    ).toMatchObject({ totalTokens: count, requests: count });
  });

  // 【補足】実行 ID を持たない行も証拠の件数予算（上限 1 万件）に数えられることの検証。
  // 1. 実行 ID 付き 9,999 行 + ID 無し 1 行 = ちょうど上限 → 証拠は完全。ID 無しの行はセッション ID 集合
  //    （unidentified）として記録され、マージ先にも引き継がれる。
  // 2. ID 無し行をもう 1 行足して上限超過 → 証拠は不完全になるが、ID 無しセッションの集合は
  //    「このセッションは突き合わせできない」という拒否材料（veto）として、不完全でもマージ後も保持される。
  it('counts unidentified rows in the evidence budget and merged metadata', async () => {
    const timestamp = '2026-05-25T10:00:00.000Z';
    const localDate = localDateKey(Date.parse(timestamp));
    const localMonth = localDate.slice(0, 7);
    const file = getTokenUsageFilePath(localMonth);
    await mkdir(path.dirname(file), { recursive: true });
    const rows: Array<Partial<TokenUsageRecord>> = Array.from(
      { length: MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS - 1 },
      (_, index) => ({
        schemaVersion: 1,
        id: `unidentified-budget-${index}`,
        executionId: `unidentified-budget-${index}`,
        timestamp,
        localDate,
        localMonth,
        sessionId: 'unidentified-budget-session',
        model: 'model-a',
        authType: 'openai',
        source: 'main',
        inputTokens: 1,
        outputTokens: 0,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 1,
        apiDurationMs: 1,
      }),
    );
    const unidentified = structuredClone(rows.at(-1)!);
    delete unidentified.executionId;
    rows.push(unidentified);
    const writeRows = async () => {
      await writeFile(
        file,
        `${rows.map((record) => JSON.stringify(record)).join('\n')}\n`,
      );
    };
    await writeRows();
    const table = await loadTokenUsageDailyByModel('2026-05-01');
    expect(isCompleteLedgerExecutionEvidence(table)).toBe(true);
    expect(
      getTokenUsageExecutionRecords(table, localDate, 'model-a'),
    ).toHaveLength(MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS - 1);
    expect(
      getTokenUsageUnidentifiedSessionIds(table, localDate, 'model-a'),
    ).toEqual(new Set(['unidentified-budget-session']));

    const unidentifiedOnly: TokenUsageDailyByModel = new Map();
    mergeTokenUsageExecutionIds(unidentifiedOnly, table);
    expect(isCompleteLedgerExecutionEvidence(unidentifiedOnly)).toBe(true);
    expect(
      getTokenUsageUnidentifiedSessionIds(
        unidentifiedOnly,
        localDate,
        'model-a',
      ),
    ).toEqual(new Set(['unidentified-budget-session']));

    rows.push({ ...unidentified, id: 'unidentified-budget-overflow' });
    await writeRows();
    const overBudget = await loadTokenUsageDailyByModel('2026-05-01');
    expect(isCompleteLedgerExecutionEvidence(overBudget)).toBe(false);
    expect(
      getTokenUsageUnidentifiedSessionIds(overBudget, localDate, 'model-a'),
    ).toEqual(new Set(['unidentified-budget-session']));
    const mergedOverBudget: TokenUsageDailyByModel = new Map();
    mergeTokenUsageExecutionIds(mergedOverBudget, overBudget);
    expect(isCompleteLedgerExecutionEvidence(mergedOverBudget)).toBe(false);
    expect(
      getTokenUsageUnidentifiedSessionIds(
        mergedOverBudget,
        localDate,
        'model-a',
      ),
    ).toEqual(new Set(['unidentified-budget-session']));
  });

  // 【補足】境界値の検証。単一ルートでちょうど上限件数、2 つのルートで半分ずつ（合計ちょうど上限）を
  // マージした場合のどちらでも、証拠は「完全」のまま全行保持されること（上限「超過」で初めて破棄）。
  it('retains complete evidence exactly at the single-root and merged cap', async () => {
    const timestamp = '2026-05-25T10:00:00.000Z';
    const localDate = localDateKey(Date.parse(timestamp));
    const localMonth = localDate.slice(0, 7);
    const writeRows = async (root: string, prefix: string, count: number) => {
      await Storage.runWithResolvedRuntimeBaseDir(root, async () => {
        const file = getTokenUsageFilePath(localMonth);
        await mkdir(path.dirname(file), { recursive: true });
        const rows = Array.from({ length: count }, (_, index) =>
          JSON.stringify({
            schemaVersion: 1,
            id: `${prefix}-${index}`,
            executionId: `${prefix}-${index}`,
            timestamp,
            localDate,
            localMonth,
            sessionId: 'exact-budget-session',
            model: 'model-a',
            authType: 'openai',
            source: 'main',
            inputTokens: 1,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 1,
            apiDurationMs: 1,
          }),
        ).join('\n');
        await writeFile(file, `${rows}\n`, 'utf8');
      });
    };
    const singleRoot = path.join(tempDir, 'single-cap');
    await writeRows(
      singleRoot,
      'single-cap',
      MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS,
    );
    const single = await Storage.runWithResolvedRuntimeBaseDir(singleRoot, () =>
      loadTokenUsageDailyByModel('2026-05-01'),
    );
    expect(isCompleteLedgerExecutionEvidence(single)).toBe(true);
    expect(
      getTokenUsageExecutionRecords(single, localDate, 'model-a'),
    ).toHaveLength(MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS);

    const roots = ['half-cap-a', 'half-cap-b'].map((name) =>
      path.join(tempDir, name),
    );
    const merged: TokenUsageDailyByModel = new Map();
    let actualRequests = 0;
    let actualTokens = 0;
    for (const root of roots) {
      await writeRows(
        root,
        `exact-${root}`,
        MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS / 2,
      );
      const table = await Storage.runWithResolvedRuntimeBaseDir(root, () =>
        loadTokenUsageDailyByModel('2026-05-01'),
      );
      actualRequests += table.get(localDate)?.get('model-a')?.requests ?? 0;
      actualTokens += table.get(localDate)?.get('model-a')?.totalTokens ?? 0;
      mergeTokenUsageExecutionIds(merged, table);
    }
    expect(isCompleteLedgerExecutionEvidence(merged)).toBe(true);
    expect(
      getTokenUsageExecutionRecords(merged, localDate, 'model-a'),
    ).toHaveLength(MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS);
    expect({ requests: actualRequests, tokens: actualTokens }).toEqual({
      requests: MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS,
      tokens: MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS,
    });
  });

  // 【補足】各ルートは 6,000 件で単独なら上限内だが、マージすると 12,000 件で上限超過 → マージ先の証拠は破棄。
  // それでも各テーブルのカウンタと、loadUsageDashboardSources() 経由のダッシュボード集計は
  // 12,000 件を正しく数えること（証拠の上限は集計値に影響しない）。
  it('discards merged evidence above the combined budget but keeps counters', async () => {
    const sourceCount = 6_000;
    const timestamp = '2026-05-25T10:00:00.000Z';
    const localDate = localDateKey(Date.parse(timestamp));
    const localMonth = localDate.slice(0, 7);
    const roots = ['merge-budget-a', 'merge-budget-b'].map((name) =>
      path.join(tempDir, name),
    );
    for (const root of roots) {
      Storage.runWithResolvedRuntimeBaseDir(root, () => {
        const file = getTokenUsageFilePath(localMonth);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const rows = Array.from({ length: sourceCount }, (_, index) =>
          JSON.stringify({
            schemaVersion: 1,
            id: `row-${root}-${index}`,
            executionId: `execution-${root}-${index}`,
            timestamp,
            localDate,
            localMonth,
            sessionId: 'merge-session',
            model: 'model-a',
            authType: 'openai',
            source: 'main',
            inputTokens: 1,
            outputTokens: 0,
            cachedTokens: 0,
            thoughtsTokens: 0,
            totalTokens: 1,
            apiDurationMs: 1,
          }),
        ).join('\n');
        fs.writeFileSync(file, `${rows}\n`);
      });
    }
    const tables: TokenUsageDailyByModel[] = [];
    for (const root of roots) {
      tables.push(
        await Storage.runWithResolvedRuntimeBaseDir(root, () =>
          loadTokenUsageDailyByModel('2026-05-01'),
        ),
      );
    }
    for (const table of tables) {
      expect(isCompleteLedgerExecutionEvidence(table)).toBe(true);
      expect(
        getTokenUsageExecutionRecords(table, localDate, 'model-a'),
      ).toHaveLength(sourceCount);
    }
    const merged: TokenUsageDailyByModel = new Map();
    for (const table of tables) mergeTokenUsageExecutionIds(merged, table);
    expect(isCompleteLedgerExecutionEvidence(merged)).toBe(false);
    expect(
      getTokenUsageExecutionRecords(merged, localDate, 'model-a'),
    ).toBeUndefined();
    expect(
      tables.reduce(
        (sum, table) =>
          sum + (table.get(localDate)?.get('model-a')?.requests ?? 0),
        0,
      ),
    ).toBe(12_000);
    expect(
      tables.reduce(
        (sum, table) =>
          sum + (table.get(localDate)?.get('model-a')?.totalTokens ?? 0),
        0,
      ),
    ).toBe(12_000);
    const sources = await loadUsageDashboardSources(roots);
    expect(isCompleteLedgerExecutionEvidence(sources.ledgerDaily)).toBe(false);
    expect(
      buildUsageDashboard(
        sources.records,
        { range: 'today' },
        sources.ledgerDaily,
        sources.runtimeScopes,
      ).summary,
    ).toMatchObject({ requests: 12_000, totalTokens: 12_000 });
  });

  // 【補足】完了済みの月で、要求した開始日より前の行が証拠の予算を食い潰さないことの検証。
  // 4 月のファイルに上限 + 1 行（4/30 に 1 行、4/15 に 1 行、残りはすべて 4/1）を書く。
  // - 開始日 4/30 で直接読む / 4 月全体をキャッシュしてから 4/30 で読む、どちらでも証拠は完全で
  //   4/30 の実行 ID だけを持つ（4/1 の大量の行は期間外なので証拠に入らない）。
  // - そのため 4/30 のセッション記録と台帳行を実行 ID で突き合わせられ、二重計上せず 1 件になる。
  // - 4/15（キャッシュの「最新日」ではない日）でも同様に、期間内の行だけで証拠を作り直すこと。
  it('keeps execution evidence scoped to the requested completed-month day', async () => {
    const firstDay = new Date(2026, 3, 1, 12);
    const lastDay = new Date(2026, 3, 30, 12);
    vi.setSystemTime(new Date(2026, 4, 1, 12));
    const firstDayIso = firstDay.toISOString();
    const middleDayIso = new Date(2026, 3, 15, 12).toISOString();
    const lastDayIso = lastDay.toISOString();
    const localMonth = '2026-04';
    const file = getTokenUsageFilePath(localMonth);
    await mkdir(path.dirname(file), { recursive: true });
    const rows = Array.from(
      { length: MAX_LEDGER_EXECUTION_EVIDENCE_RECORDS + 1 },
      (_, index) => {
        const timestamp =
          index === 0 ? lastDayIso : index === 1 ? middleDayIso : firstDayIso;
        return JSON.stringify({
          schemaVersion: 1,
          id: `window-row-${index}`,
          executionId:
            index === 0
              ? 'window-only-response'
              : index === 1
                ? 'window-only-middle'
                : `old-${index}`,
          timestamp,
          localDate: localDateKey(Date.parse(timestamp)),
          localMonth,
          sessionId: 'session-1',
          model: 'model-a',
          authType: 'openai',
          source: 'main',
          inputTokens: 1,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 1,
          apiDurationMs: 1,
        });
      },
    ).join('\n');
    await writeFile(file, `${rows}\n`, 'utf8');
    const cache: TokenUsageCompletedMonthCache = new Map();
    const direct = await loadTokenUsageDailyByModel('2026-04-30');
    await loadTokenUsageDailyByModel('2026-04-01', cache);
    const cached = await loadTokenUsageDailyByModel('2026-04-30', cache);
    const record: UsageSummaryRecord = {
      version: 1,
      sessionId: 'session-1',
      timestamp: lastDay.getTime(),
      startTime: lastDay.getTime() - 1_000,
      project: tempDir,
      durationMs: 1_000,
      totalLatencyMs: 1,
      models: {
        'model-a': {
          requests: 1,
          inputTokens: 1,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 1,
          totalLatencyMs: 1,
        },
      },
      tools: { totalCalls: 0, totalSuccess: 0, totalFail: 0, byName: {} },
      files: { linesAdded: 0, linesRemoved: 0 },
      runScoped: true,
      requestExecutionIds: ['window-only-response'],
      successfulRequestExecutionIds: ['window-only-response'],
    };
    for (const table of [direct, cached]) {
      expect(isCompleteLedgerExecutionEvidence(table)).toBe(true);
      expect(getTokenUsageExecutionIds(table, '2026-04-30', 'model-a')).toEqual(
        new Set(['window-only-response']),
      );
      setLedgerTranscriptScope(table, {
        root: tempDir,
        pathsBySessionId: new Map(),
      });
      expect(
        buildUsageDashboard([record], { range: 'all' }, table, [
          { records: [record], ledgerDaily: table },
        ]).summary,
      ).toMatchObject({ totalTokens: 1, requests: 1 });
    }

    // 【補足】4/15 から読むと台帳には 4/15 と 4/30 の 2 行が入る。4/15 のセッション記録は
    // 実行 ID で台帳の 4/15 行と一致するため重複として差し引かれ、合計は台帳の 2 件のみになる。
    // structuredClone はオブジェクトの深いコピーを作る標準関数。
    const middleRecord = structuredClone(record);
    middleRecord.startTime = Date.parse(middleDayIso) - 1_000;
    middleRecord.timestamp = Date.parse(middleDayIso);
    middleRecord.requestExecutionIds = ['window-only-middle'];
    middleRecord.successfulRequestExecutionIds = ['window-only-middle'];
    for (const table of [
      await loadTokenUsageDailyByModel('2026-04-15'),
      await loadTokenUsageDailyByModel('2026-04-15', cache),
    ]) {
      expect(isCompleteLedgerExecutionEvidence(table)).toBe(true);
      expect(getTokenUsageExecutionIds(table, '2026-04-15', 'model-a')).toEqual(
        new Set(['window-only-middle']),
      );
      setLedgerTranscriptScope(table, {
        root: tempDir,
        pathsBySessionId: new Map(),
      });
      expect(
        getTokenUsageExecutionRecords(table, '2026-04-15', 'model-a'),
      ).toHaveLength(1);
      expect(
        buildUsageDashboard([middleRecord], { range: 'all' }, table, [
          { records: [middleRecord], ledgerDaily: table },
        ]).summary,
      ).toMatchObject({ totalTokens: 2, requests: 2 });
    }
  });

  // 【補足】テーブルを自分自身へマージ（destination === source）しても、反復中の配列に追加し続けて
  // 無限ループにならず、証拠の行は 1 回分だけ追加される（1 → 2）こと。カウンタは証拠のマージで変わらない。
  it('appends a table to itself only once', async () => {
    const event = createEvent('model-a', 'alias-request', usage(2, 0, 2));
    event.execution_id = 'alias-execution';
    await recordTokenUsageFromApiResponse(fakeConfig(), event);
    const table = await loadTokenUsageDailyByModel('2026-05-01');
    const day = localDateKey(Date.now());
    expect(table.get(day)?.get('model-a')?.totalTokens).toBe(2);
    mergeTokenUsageExecutionIds(table, table);
    expect(getTokenUsageExecutionRecords(table, day, 'model-a')?.length).toBe(
      2,
    );
    expect(table.get(day)?.get('model-a')?.totalTokens).toBe(2);
    expect(table.get(day)?.get('model-a')?.requests).toBe(1);
  });

  // 【補足】セッション使用量記録（usage_record.jsonl）と台帳の重複除去を、成功したリクエストの実行 ID
  // （successfulRequestExecutionIds）で判定するシナリオテスト。成功 1 件（100 トークン）＋失敗 1 件の実行を記録し、
  // 条件を変えながらダッシュボードの合計を確認する:
  // 1. 旧形式（成功 ID 一覧なし）の記録 → 実行 ID とトランスクリプトで一致を確認でき、100 トークン / 2 リクエスト。
  // 2. トランスクリプトを削除しても、成功 ID で台帳行と一致するので 100 / 2 のまま。
  // 3. 台帳の実行 ID を別物に書き換える → 一致しないので両方を数え 200 / 3（トランスクリプトの有無に関係なく）。
  // 4. 記録が台帳に無い成功 ID も主張する（部分一致）→ 実行全体を台帳で置き換えられないので 200 / 3。
  // 5. 双方に実行 ID が無い旧データでトランスクリプトも無い → 一致を証明できず 200 / 3。
  // 「証明できたときだけ台帳で置き換え、それ以外は二重計上の危険があっても取りこぼさない」方針の確認。
  it('uses successful request IDs to replace only the covered persisted run', async () => {
    const originalQwenHome = process.env['QWEN_HOME'];
    const config = fakeConfig();
    const sessionId = config.getSessionId();
    const project = path.join(tempDir, 'deleted-project');
    const startTime = new Date(2026, 4, 25, 12);
    const endTime = new Date(startTime.getTime() + 1_000);
    // This is a completed-run test; the read must follow it in every timezone.
    // これは完了済みの実行のテストなので、どのタイムゾーンでも読み込みは実行の後でなければならない。
    vi.setSystemTime(endTime);
    const transcript = new SessionService(project, {
      runtimeBaseDir: tempDir,
    }).getSessionTranscriptPath(sessionId);
    const usageRecordPath = path.join(tempDir, 'usage_record.jsonl');
    const event = createEvent('qwen-max', 'p1', usage(100, 0, 100), {
      timestamp: endTime.toISOString(),
    });
    event.execution_id = 'request-after-delete';
    const failure = {
      'event.name': 'qwen-code.api_error',
      'event.timestamp': endTime.toISOString(),
      execution_id: 'failure-after-delete',
      model: 'qwen-max',
      duration_ms: 25,
      error_message: 'failed',
    } as UiEvent;
    uiTelemetryService.reset();
    process.env['QWEN_HOME'] = tempDir;
    try {
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(
        transcript,
        `${JSON.stringify({
          sessionId,
          cwd: project,
          uuid: 'user-before-delete',
          parentUuid: null,
          timestamp: startTime.toISOString(),
          type: 'user',
          message: { role: 'user', content: 'temporary transcript' },
        })}\n`,
      );
      await recordTokenUsageFromApiResponse(config, event);
      uiTelemetryService.setSessionStartTime(
        new Date(startTime.getTime() - 1_000),
        sessionId,
      );
      uiTelemetryService.addEvent(
        { ...event, 'event.name': EVENT_API_RESPONSE } as UiEvent,
        sessionId,
      );
      uiTelemetryService.addEvent(failure, sessionId);
      persistSessionUsage({
        sessionId,
        startTime,
        endTime,
        project,
        metrics: uiTelemetryService.getLiveMetrics(),
      });
      const persistedRecord = JSON.parse(
        fs.readFileSync(usageRecordPath, 'utf8').trim(),
      ) as UsageSummaryRecord;
      expect(persistedRecord.requestExecutionIds).toEqual([
        'failure-after-delete',
        'request-after-delete',
      ]);
      expect(persistedRecord.successfulRequestExecutionIds).toEqual([
        'request-after-delete',
      ]);

      // 【補足】手順 1: 成功 ID 一覧を持たない旧形式の記録。
      const legacyRecord = { ...persistedRecord };
      delete legacyRecord.successfulRequestExecutionIds;
      fs.writeFileSync(usageRecordPath, `${JSON.stringify(legacyRecord)}\n`);
      const legacyIdentified = await loadUsageDashboardSources([tempDir]);
      expect(
        buildUsageDashboard(
          legacyIdentified.records,
          { range: 'all' },
          legacyIdentified.ledgerDaily,
          legacyIdentified.runtimeScopes,
        ).summary,
      ).toMatchObject({ totalTokens: 100, requests: 2 });

      // 【補足】手順 2: 新形式の記録に戻し、トランスクリプトを削除する。
      fs.writeFileSync(usageRecordPath, `${JSON.stringify(persistedRecord)}\n`);
      const transcriptContent = fs.readFileSync(transcript, 'utf8');
      fs.rmSync(transcript);
      const sources = await loadUsageDashboardSources([tempDir]);
      expect(fs.existsSync(transcript)).toBe(false);
      expect(
        buildUsageDashboard(
          sources.records,
          { range: 'all' },
          sources.ledgerDaily,
          sources.runtimeScopes,
        ).summary,
      ).toMatchObject({
        totalTokens: 100,
        requests: 2,
      });

      // 【補足】台帳の 1 行目を読み、change で書き換えて保存し直すヘルパー。
      const rewriteLedger = async (
        change: (row: Record<string, unknown>) => void,
      ) => {
        const ledgerPath = getTokenUsageFilePath('2026-05');
        const lines = (await readFile(ledgerPath, 'utf8')).trim().split('\n');
        const row = JSON.parse(lines[0]!) as Record<string, unknown>;
        change(row);
        await writeFile(ledgerPath, `${JSON.stringify(row)}\n`, 'utf8');
      };

      // 【補足】手順 3: 台帳の実行 ID を不一致にする（トランスクリプト無し → 有りの両方で確認）。
      await rewriteLedger((row) => {
        row['executionId'] = 'a-different-request';
      });
      const mismatched = await loadUsageDashboardSources([tempDir]);
      expect(
        buildUsageDashboard(
          mismatched.records,
          { range: 'all' },
          mismatched.ledgerDaily,
          mismatched.runtimeScopes,
        ).summary,
      ).toMatchObject({
        totalTokens: 200,
        requests: 3,
      });
      fs.writeFileSync(transcript, transcriptContent);
      expect(fs.existsSync(transcript)).toBe(true);
      const mismatchedWithTranscript = await loadUsageDashboardSources([
        tempDir,
      ]);
      expect(
        buildUsageDashboard(
          mismatchedWithTranscript.records,
          { range: 'all' },
          mismatchedWithTranscript.ledgerDaily,
          mismatchedWithTranscript.runtimeScopes,
        ).summary,
      ).toMatchObject({ totalTokens: 200, requests: 3 });

      // 【補足】手順 4: 台帳に存在しない成功 ID も含む記録（部分一致）。台帳の実行 ID は元に戻す。
      const partialRecord = structuredClone(persistedRecord);
      partialRecord.requestExecutionIds = [
        'request-after-delete',
        'unknown-second-request',
      ];
      partialRecord.successfulRequestExecutionIds!.push(
        'unknown-second-request',
      );
      Object.assign(partialRecord.models['qwen-max']!, {
        errors: 0,
        errorLatencyMs: 0,
        totalLatencyMs: 100,
      });
      partialRecord.totalLatencyMs = 100;
      fs.writeFileSync(usageRecordPath, `${JSON.stringify(partialRecord)}\n`);
      await rewriteLedger((row) => {
        row['executionId'] = 'request-after-delete';
      });
      fs.rmSync(transcript);
      expect(fs.existsSync(transcript)).toBe(false);
      const partial = await loadUsageDashboardSources([tempDir]);
      expect(
        buildUsageDashboard(
          partial.records,
          { range: 'all' },
          partial.ledgerDaily,
          partial.runtimeScopes,
        ).summary,
      ).toMatchObject({
        totalTokens: 200,
        requests: 3,
      });
      fs.writeFileSync(transcript, transcriptContent);
      expect(fs.existsSync(transcript)).toBe(true);
      const partialWithTranscript = await loadUsageDashboardSources([tempDir]);
      expect(
        buildUsageDashboard(
          partialWithTranscript.records,
          { range: 'all' },
          partialWithTranscript.ledgerDaily,
          partialWithTranscript.runtimeScopes,
        ).summary,
      ).toMatchObject({ totalTokens: 200, requests: 3 });

      // 【補足】手順 5: 記録・台帳の双方から実行 ID を消した旧データで、トランスクリプトも無い状態。
      fs.rmSync(transcript);
      delete persistedRecord.requestExecutionIds;
      delete persistedRecord.successfulRequestExecutionIds;
      fs.writeFileSync(usageRecordPath, `${JSON.stringify(persistedRecord)}\n`);
      await rewriteLedger((row) => {
        delete row['executionId'];
      });
      const legacy = await loadUsageDashboardSources([tempDir]);
      expect(
        buildUsageDashboard(
          legacy.records,
          { range: 'all' },
          legacy.ledgerDaily,
          legacy.runtimeScopes,
        ).summary,
      ).toMatchObject({
        totalTokens: 200,
        requests: 3,
      });
    } finally {
      if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalQwenHome;
      uiTelemetryService.reset();
    }
  });

  // 【補足】Qwen OAuth で合計が無い応答は、出力（20）に推論（5）が含まれる前提で合計 30 と正規化されること。
  // ライブ集計（UI テレメトリ）と台帳の正規化が一致しないと、同じ応答と判定できず二重計上になる。
  it('normalizes a missing Qwen OAuth total without double-billing reasoning', async () => {
    const startTime = new Date(2026, 4, 25, 10);
    const endTime = new Date(startTime.getTime() + 1_000);
    const response = createEvent(
      'model-a',
      'missing-oauth-total',
      {
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        thoughtsTokenCount: 5,
      },
      {
        authType: AuthType.QWEN_OAUTH,
        timestamp: startTime.toISOString(),
        durationMs: 1,
      },
    );
    response.execution_id = 'oauth-missing-total';
    const dashboard = await buildTranscriptlessRunDashboard(
      startTime,
      endTime,
      [response],
    );
    expect(dashboard.summary).toMatchObject({
      requests: 1,
      totalTokens: 30,
      inputTokens: 10,
      outputTokens: 20,
      thoughtsTokens: 5,
    });
  });

  // 【補足】入力・出力が 0 でキャッシュ分（100）だけの応答でも、ライブ集計と台帳の両方で
  // 入力 100 / 合計 100 と同じに正規化され、1 リクエストとして突き合わせられること。
  it('matches a cache-only response across live and ledger normalization', async () => {
    const startTime = new Date(2026, 4, 25, 10);
    const endTime = new Date(startTime.getTime() + 1_000);
    const response = createEvent(
      'model-a',
      'cache-only-total',
      {
        promptTokenCount: 0,
        candidatesTokenCount: 0,
        cachedContentTokenCount: 100,
        totalTokenCount: 100,
      },
      {
        authType: AuthType.USE_OPENAI,
        timestamp: startTime.toISOString(),
        durationMs: 1,
      },
    );
    response.execution_id = 'cache-only-response';
    const dashboard = await buildTranscriptlessRunDashboard(
      startTime,
      endTime,
      [response],
    );
    expect(dashboard.summary).toMatchObject({
      requests: 1,
      inputTokens: 100,
      cachedTokens: 100,
      totalTokens: 100,
    });
    expect(
      getTokenUsageExecutionRecords(
        await loadTokenUsageDailyByModel('2026-05-01'),
        localDateKey(startTime.getTime()),
        'model-a',
      ),
    ).toMatchObject([{ apiDurationMs: 1 }]);
  });

  // 【補足】上と同じだが合計（totalTokenCount）も 0 のケース。キャッシュ分から合計 100 を補うこと。
  it('matches a cache-only response without an explicit total', async () => {
    const startTime = new Date(2026, 4, 25, 10);
    const endTime = new Date(startTime.getTime() + 1_000);
    const response = createEvent(
      'model-a',
      'cache-only-without-total',
      {
        promptTokenCount: 0,
        candidatesTokenCount: 0,
        cachedContentTokenCount: 100,
        totalTokenCount: 0,
      },
      {
        authType: AuthType.USE_GEMINI,
        timestamp: startTime.toISOString(),
        durationMs: 1,
      },
    );
    response.execution_id = 'cache-only-without-total-response';
    const dashboard = await buildTranscriptlessRunDashboard(
      startTime,
      endTime,
      [response],
    );
    expect(dashboard.summary).toMatchObject({
      requests: 1,
      inputTokens: 100,
      cachedTokens: 100,
      totalTokens: 100,
    });
  });

  // 【補足】4 月のファイルと 5 月のファイルの両方に localDate が 5/1 の行がある（タイムゾーン差などで
  // 月の区分と日付がずれる）場合、2 つの完了済み月キャッシュの同じ日の値が上書きではなく加算されること
  // （初回・キャッシュ利用時の両方で 2 リクエスト / 350 トークン）。
  it('accumulates completed-month cache entries that share a local day', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 10, 12, 0, 0));
    try {
      const aprilFile = getTokenUsageFilePath('2026-04');
      const mayFile = getTokenUsageFilePath('2026-05');
      fs.mkdirSync(path.dirname(aprilFile), { recursive: true });
      const row = (
        id: string,
        localMonth: string,
        executionId: string,
        inputTokens: number,
        outputTokens: number,
      ) =>
        JSON.stringify({
          schemaVersion: 1,
          id,
          timestamp: '2026-05-01T00:01:00.000Z',
          localDate: '2026-05-01',
          localMonth,
          sessionId: 'cross-month-day',
          model: 'qwen-max',
          authType: 'openai',
          source: 'main',
          executionId,
          inputTokens,
          outputTokens,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: inputTokens + outputTokens,
          apiDurationMs: 10,
        });
      fs.writeFileSync(aprilFile, `${row('r1', '2026-04', 'e1', 100, 20)}\n`);
      fs.writeFileSync(mayFile, `${row('r2', '2026-05', 'e2', 200, 30)}\n`);
      const cache: TokenUsageCompletedMonthCache = new Map();
      const first = await loadTokenUsageDailyByModel('2026-04-01', cache);
      const second = await loadTokenUsageDailyByModel('2026-04-01', cache);
      for (const table of [first, second]) {
        expect(table.get('2026-05-01')?.get('qwen-max')).toMatchObject({
          requests: 2,
          inputTokens: 300,
          outputTokens: 50,
          totalTokens: 350,
        });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】1 回の実行で複数モデル（model-a / model-b）を使った場合も、モデルごとに実行 ID で突き合わせて二重計上しないこと。
  it('matches successful identities across every model in a run', async () => {
    const startTime = new Date(2026, 4, 25, 10);
    const endTime = new Date(startTime.getTime() + 1_000);
    const first = createEvent('model-a', 'a', usage(100, 0, 100), {
      timestamp: startTime.toISOString(),
    });
    first.execution_id = 'model-a-request';
    const second = createEvent('model-b', 'b', usage(200, 0, 200), {
      timestamp: endTime.toISOString(),
    });
    second.execution_id = 'model-b-request';

    const dashboard = await buildTranscriptlessRunDashboard(
      startTime,
      endTime,
      [first, second],
    );

    expect(dashboard.summary).toMatchObject({ totalTokens: 300, requests: 2 });
    expect(dashboard.models.map((model) => model.totalTokens).sort()).toEqual([
      100, 200,
    ]);
  });

  // 【補足】日付をまたぐ実行（5/24 23:59 〜 5/25 0:01）でも各日の行を突き合わせ、ヒートマップに日ごとに正しく振り分けること。
  it('matches successful identities across every local day in a run', async () => {
    const startTime = new Date(2026, 4, 24, 23, 59);
    const endTime = new Date(2026, 4, 25, 0, 1);
    const first = createEvent('model-a', 'a', usage(100, 0, 100), {
      timestamp: startTime.toISOString(),
    });
    first.execution_id = 'first-day-request';
    const second = createEvent('model-a', 'b', usage(200, 0, 200), {
      timestamp: endTime.toISOString(),
    });
    second.execution_id = 'second-day-request';

    const dashboard = await buildTranscriptlessRunDashboard(
      startTime,
      endTime,
      [first, second],
    );

    expect(dashboard.summary).toMatchObject({ totalTokens: 300, requests: 2 });
    expect(dashboard.heatmap['2026-05-24']?.tokens).toBe(100);
    expect(dashboard.heatmap['2026-05-25']?.tokens).toBe(200);
  });

  // 【補足】未来のスキーマ版・実行 ID が文字列でない・必須項目欠落・JSON でない行をすべて捨て、正しい 1 行だけを集計と証拠に使うこと。
  it('drops invalid and future-schema records while keeping valid ones', async () => {
    const config = fakeConfig();
    const event = createEvent('model-a', 'p1', usage(4, 6, 10));
    event.execution_id = 'valid-execution';
    await recordTokenUsageFromApiResponse(config, event);
    const file = getTokenUsageFilePath('2026-05');
    const valid = JSON.parse(
      (await readFile(file, 'utf-8')).trim().split('\n')[0]!,
    ) as Record<string, unknown>;
    await jsonl.writeLine(file, { ...valid, schemaVersion: 99, id: 'future' });
    await jsonl.writeLine(file, {
      ...valid,
      id: 'invalid-execution-id',
      executionId: 42,
    });
    // `undefined` drops the key on serialization, so the record fails validation.
    // 値が `undefined` のキーは JSON 化で消えるので、このレコードは検証で不合格になる。
    await jsonl.writeLine(file, {
      ...valid,
      id: 'missing-count',
      inputTokens: undefined,
    });
    const broken = await readFile(file, 'utf-8');
    await writeFile(file, `${broken}{not json}\n`, 'utf-8');

    const table = await loadTokenUsageDailyByModel('2026-05-01');

    // Only the one well-formed record survives.
    // 正しい形式のレコード 1 件だけが残る。
    expect(table.get('2026-05-25')?.get('model-a')).toMatchObject({
      requests: 1,
      totalTokens: 10,
    });
    expect(getTokenUsageExecutionIds(table, '2026-05-25', 'model-a')).toEqual(
      new Set(['valid-execution']),
    );
  });

  // 【補足】期間指定の形式チェック。日は YYYY-MM-DD で実在する日付のみ（2026-02-29 は不可、閏年の 2024-02-29 は可）、
  // 月は YYYY-MM で 01〜12 のみ。不正な値でファイルパスを組み立てないための入力検証。
  it('validates period values', async () => {
    const rejects = (period: 'day' | 'month', value: string, message: string) =>
      expect(queryTokenUsage({ period, value })).rejects.toThrow(message);
    await rejects('day', '2026-05', 'Expected YYYY-MM-DD');
    await rejects('day', '2026-02-29', 'Expected YYYY-MM-DD');
    await expect(
      queryTokenUsage({ period: 'day', value: '2024-02-29' }),
    ).resolves.toMatchObject({ value: '2024-02-29' });
    await rejects('month', '2026-05-25', 'Expected YYYY-MM');
    await rejects('month', '2026-13', 'Expected YYYY-MM');
    expect(() => getTokenUsageFilePath('2026-00')).toThrow('Expected YYYY-MM');
  });
});
