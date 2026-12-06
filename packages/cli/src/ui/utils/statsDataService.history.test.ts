/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SessionMetrics } from '@qwen-code/qwen-code-core';
import {
  localDateKey,
  loadUsageHistory,
  persistSessionUsage,
  _resetReplayCacheForTest,
} from '@qwen-code/qwen-code-core';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  loadStatsData,
  _resetStatsLedgerCacheForTest,
} from './statsDataService.js';
import { buildCurrentSessionRecord } from '../components/StatsDialog.js';

// 【補足】このファイルの役割: `/stats` 用の loadStatsData()（./statsDataService.ts）が、
// 「永続化されていないセッション」の利用量をトランスクリプト（セッションの JSONL 記録）から再構築し、
// 既存の利用履歴（usage_record.jsonl）やトークン台帳（usage/token-usage-YYYY-MM.jsonl）と
// 二重計上せずに合算できるかを、実ファイルを使って検証する結合テスト。
// 仕組み:
//   - 一時ディレクトリを作り、環境変数 QWEN_HOME / QWEN_RUNTIME_DIR をそこへ向けて本物の保存先を汚さない。
//   - セッション A は persistSessionUsage() で永続化（100 トークン）、セッション B はトランスクリプトだけ
//     （ui_telemetry に api_response 1 件・1000 トークン）を置く。
//   - core 側のキャッシュ（再生キャッシュ・台帳キャッシュ）はテスト間で毎回リセットする。
// 主な関連実装: packages/core/src/services/usageHistoryService.ts（loadUsageHistory / persistSessionUsage）、
// packages/cli/src/ui/components/StatsDialog.tsx（buildCurrentSessionRecord: 実行中セッションのサマリ生成）。

// 【補足】A: 永続化済みのセッション ID、B: トランスクリプトだけが残る（未永続化の）セッション ID。
// previous は書き換える前の環境変数を退避して afterEach で戻すための変数。
const A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
let previous: { qwenHome?: string; runtimeDir?: string };

// 【補足】指定トークン数・リクエスト 1 件・ツール呼び出し 2 件を持つ最小のセッションメトリクスを作るヘルパー。
// 必要なフィールドだけ埋めて `as unknown as SessionMetrics` で型を合わせている（テスト用の簡略化）。
const metrics = (tokens: number): SessionMetrics =>
  ({
    models: {
      'qwen-max': {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
        bySource: {},
        tokens: {
          prompt: tokens,
          candidates: 0,
          total: tokens,
          cached: 0,
          thoughts: 0,
        },
      },
    },
    tools: {
      totalCalls: 2,
      totalSuccess: 2,
      totalFail: 0,
      totalDurationMs: 0,
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
  }) as unknown as SessionMetrics;

// 【補足】セッションのトランスクリプト JSONL を作る。中身は 2 時間前に開始した
// ユーザー発話 → ui_telemetry（API 応答 1 件・入力 1000 トークン） → アシスタント応答 の 3 レコード。
// loadUsageHistory はこの ui_telemetry を再生（replay）して利用量を復元する。
// chatsDir を省略すると QWEN_HOME/projects/main/chats に置く。
function seedTranscript(
  home: string,
  chatsDir?: string,
  sessionId = B,
  cwd = home,
): void {
  const started = Date.now() - 7_200_000;
  const time = (offset: number) => new Date(started + offset).toISOString();
  const records = [
    {
      sessionId,
      cwd,
      uuid: 'b-user',
      timestamp: time(0),
      type: 'user',
      message: { role: 'user', content: 'historical request' },
    },
    {
      sessionId,
      cwd,
      uuid: 'b-telemetry',
      timestamp: time(1_000),
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.api_response',
          'event.timestamp': time(1_000),
          response_id: 'stored-b',
          model: 'qwen-max',
          duration_ms: 900,
          input_token_count: 1000,
          output_token_count: 0,
          cached_content_token_count: 0,
          thoughts_token_count: 0,
          total_token_count: 1000,
          prompt_id: 'stored-b',
        },
      },
    },
    {
      sessionId,
      cwd,
      uuid: 'b-assistant',
      timestamp: time(2_000),
      type: 'assistant',
      message: { role: 'model', content: 'historical answer' },
    },
  ];
  const dir = chatsDir ?? path.join(home, 'projects', 'main', 'chats');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${sessionId}.jsonl`),
    records.map((record) => JSON.stringify(record)).join('\n') + '\n',
  );
}

describe('stats cross-session transcript reconstruction', () => {
  let home: string;

  beforeEach(() => {
    previous = {
      qwenHome: process.env['QWEN_HOME'],
      runtimeDir: process.env['QWEN_RUNTIME_DIR'],
    };
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-stats-history-'));
    process.env['QWEN_HOME'] = home;
    process.env['QWEN_RUNTIME_DIR'] = home;
    _resetReplayCacheForTest();
    _resetStatsLedgerCacheForTest();
    persistSessionUsage({
      sessionId: A,
      project: home,
      startTime: new Date(Date.now() - 60_000),
      endTime: new Date(),
      metrics: metrics(100),
    });
    seedTranscript(home);
  });

  afterEach(() => {
    _resetReplayCacheForTest();
    _resetStatsLedgerCacheForTest();
    if (previous.qwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previous.qwenHome;
    if (previous.runtimeDir === undefined)
      delete process.env['QWEN_RUNTIME_DIR'];
    else process.env['QWEN_RUNTIME_DIR'] = previous.runtimeDir;
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 【補足】永続化済み A（100）と、トランスクリプトから復元した B（1000）が合算されること（計 1100 トークン・2 セッション）。
  it('restores a non-persisted session alongside existing usage', () => {
    const pending = async () => {
      const data = await loadStatsData('all', undefined, B);
      return {
        tokens: data.report.models['qwen-max']?.totalTokens,
        requests: data.report.totalRequests,
        sessions: data.report.sessionCount,
        tools: data.report.tools.totalCalls,
      };
    };
    return expect(pending()).resolves.toEqual({
      tokens: 1100,
      requests: 2,
      sessions: 2,
      tools: 2,
    });
  });

  // 【補足】履歴レコードから runScoped を消して「古い形式の累積レコード」にしても、B の復元結果と正しく合算されることを確認。
  it('preserves a non-persisted session beside cumulative history', async () => {
    const history = path.join(home, 'usage_record.jsonl');
    const record = JSON.parse(fs.readFileSync(history, 'utf8'));
    Reflect.deleteProperty(record, 'runScoped');
    fs.writeFileSync(history, `${JSON.stringify(record)}\n`);

    const data = await loadStatsData('all', undefined, B, home);

    expect(data.report.models['qwen-max']?.totalTokens).toBe(1100);
    expect(data.report.sessionCount).toBe(2);
    expect(data.report.totalRequests).toBe(2);
  });

  // 【補足】同じセッション ID のトランスクリプトが 2 つのプロジェクト（/project/a, /project/b）にある場合でも
  // 別々に復元（1000 + 1000）し、さらにトランスクリプトと結び付かない台帳行（100）も加えて計 2100 になることを確認。
  // vi.useFakeTimers({ toFake: ['Date'] }) は Date だけを偽装し、setTimeout 等は本物のままにする。
  it('keeps same-root project transcripts distinct from an unjoined ledger', async () => {
    const isolatedHome = path.join(home, 'same-root-projects');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 5, 5, 12));
    const originalHome = process.env['HOME'];
    process.env['HOME'] = isolatedHome;
    process.env['QWEN_HOME'] = isolatedHome;
    process.env['QWEN_RUNTIME_DIR'] = isolatedHome;
    const sessionId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    for (const project of ['/project/a', '/project/b']) {
      const pathForSession = new SessionService(project, {
        runtimeBaseDir: isolatedHome,
      }).getSessionTranscriptPath(sessionId);
      seedTranscript(
        isolatedHome,
        path.dirname(pathForSession),
        sessionId,
        project,
      );
    }
    const localDate = localDateKey(Date.now());
    const ledgerFile = path.join(
      isolatedHome,
      'usage',
      `token-usage-${localDate.slice(0, 7)}.jsonl`,
    );
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    fs.writeFileSync(
      ledgerFile,
      JSON.stringify({
        schemaVersion: 1,
        id: 'unjoined-runtime-request',
        timestamp: new Date(Date.now() - 1000).toISOString(),
        localDate,
        localMonth: localDate.slice(0, 7),
        sessionId,
        model: 'qwen-max',
        authType: 'openai',
        source: 'main',
        inputTokens: 100,
        outputTokens: 0,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 100,
        apiDurationMs: 10,
      }) + '\n',
    );

    try {
      const data = await loadStatsData('today', undefined, sessionId);

      expect(data.report.models['qwen-max']?.totalTokens).toBe(2100);
      expect(data.report.totalRequests).toBe(3);
      expect(data.report.sessionCount).toBe(1);
    } finally {
      vi.useRealTimers();
      if (originalHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = originalHome;
    }
  });

  // 【補足】永続化済みレコード（transcriptRebuild として記録済み）がある「高速経路」でも、
  // 各プロジェクトのレコードの所有関係が保たれ、未結合の台帳行も加えて計 350（100 + 200 + 50）になることを確認。
  it('keeps transcript ownership on the persisted fast path', async () => {
    const isolatedHome = path.join(home, 'persisted-transcript-scope');
    const originalHome = process.env['HOME'];
    process.env['HOME'] = isolatedHome;
    process.env['QWEN_HOME'] = isolatedHome;
    process.env['QWEN_RUNTIME_DIR'] = isolatedHome;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 5, 5, 12));
    const sessionId = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
    const history = path.join(isolatedHome, 'usage_record.jsonl');
    try {
      const projects = ['/project/a', '/project/b'];
      for (const [index, project] of projects.entries()) {
        const transcript = new SessionService(project, {
          runtimeBaseDir: isolatedHome,
        }).getSessionTranscriptPath(sessionId);
        seedTranscript(
          isolatedHome,
          path.dirname(transcript),
          sessionId,
          project,
        );
        persistSessionUsage({
          sessionId,
          project,
          startTime: new Date(Date.now() - 7_200_000),
          endTime: new Date(Date.now() - 7_200_000 + 2_000),
          metrics: metrics((index + 1) * 100),
        });
      }
      const records = fs
        .readFileSync(history, 'utf8')
        .trim()
        .split('\n')
        .map((line) => ({
          ...JSON.parse(line),
          runScoped: false,
          transcriptRebuild: true,
        }));
      fs.writeFileSync(
        history,
        `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
      );
      const localDate = localDateKey(Date.now());
      const ledgerFile = path.join(
        isolatedHome,
        'usage',
        `token-usage-${localDate.slice(0, 7)}.jsonl`,
      );
      fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
      fs.writeFileSync(
        ledgerFile,
        JSON.stringify({
          schemaVersion: 1,
          id: 'unjoined-ledger',
          timestamp: new Date().toISOString(),
          localDate,
          localMonth: localDate.slice(0, 7),
          sessionId,
          model: 'qwen-max',
          authType: 'openai',
          source: 'main',
          inputTokens: 50,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          totalTokens: 50,
          apiDurationMs: 10,
        }) + '\n',
      );

      const data = await loadStatsData(
        'all',
        undefined,
        sessionId,
        projects[0],
      );
      expect(data.report.models['qwen-max']?.totalTokens).toBe(350);
      expect(data.report.totalRequests).toBe(3);
      expect(data.report.sessionCount).toBe(1);
    } finally {
      vi.useRealTimers();
      if (originalHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = originalHome;
    }
  });

  // 【補足】実行中のセッション（currentSession）にトランスクリプトがまだ無くても、requestExecutionIds で
  // 台帳行と結び付けて二重計上しない（100 トークン・1 リクエスト）ことを確認。
  // buildCurrentSessionRecord(...)! の `!` は「null でない」とコンパイラに伝える非 null アサーション。
  it('keeps the active session joined to its ledger without a transcript', async () => {
    const isolatedHome = path.join(home, 'active-missing-transcript');
    const originalHome = process.env['HOME'];
    process.env['HOME'] = isolatedHome;
    process.env['QWEN_HOME'] = isolatedHome;
    process.env['QWEN_RUNTIME_DIR'] = isolatedHome;
    fs.mkdirSync(isolatedHome, { recursive: true });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 5, 5, 12));
    const sessionId = B;
    const executionId = 'active-no-transcript-response';
    const current = buildCurrentSessionRecord(
      sessionId,
      new Date(Date.now() - 1_000),
      isolatedHome,
      metrics(100),
    )!;
    current.requestExecutionIds = [executionId];
    expect(current.successfulRequestExecutionIds).toBeUndefined();
    const transcript = new SessionService(isolatedHome, {
      runtimeBaseDir: isolatedHome,
    }).getSessionTranscriptPath(sessionId);
    expect(fs.existsSync(transcript)).toBe(false);
    const localDate = localDateKey(Date.now());
    const ledgerFile = path.join(
      isolatedHome,
      'usage',
      `token-usage-${localDate.slice(0, 7)}.jsonl`,
    );
    fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
    fs.writeFileSync(
      ledgerFile,
      JSON.stringify({
        schemaVersion: 1,
        id: 'active-missing-transcript-row',
        executionId,
        timestamp: new Date().toISOString(),
        localDate,
        localMonth: localDate.slice(0, 7),
        sessionId,
        model: 'qwen-max',
        authType: 'openai',
        source: 'main',
        inputTokens: 100,
        outputTokens: 0,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 100,
        apiDurationMs: 10,
      }) + '\n',
    );

    try {
      const data = await loadStatsData(
        'today',
        current,
        sessionId,
        isolatedHome,
      );
      expect(data.report.models['qwen-max']?.totalTokens).toBe(100);
      expect(data.report.totalRequests).toBe(1);
      expect(data.report.sessionCount).toBe(1);
      expect(data.report.tools.totalCalls).toBe(2);
    } finally {
      vi.useRealTimers();
      if (originalHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = originalHome;
    }
  });

  // 【補足】同じセッション ID でもプロジェクト A の履歴（1000）とプロジェクト B で実行中の分（100）は別物として
  // 合算されること、loadUsageHistory を B のルートで呼んでも A の履歴が返ることを確認。
  it('keeps another project history beside the active session ledger', async () => {
    const isolatedHome = path.join(home, 'active-project-isolation');
    const previousHome = process.env['HOME'];
    const previousQwenHome = process.env['QWEN_HOME'];
    const previousRuntime = process.env['QWEN_RUNTIME_DIR'];
    process.env['HOME'] = isolatedHome;
    process.env['QWEN_HOME'] = isolatedHome;
    process.env['QWEN_RUNTIME_DIR'] = isolatedHome;
    fs.mkdirSync(isolatedHome, { recursive: true });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 5, 5, 12));
    const projectA = '/runtime/history-a';
    const projectB = '/runtime/history-b';
    const sessionId = B;
    persistSessionUsage({
      sessionId,
      project: projectA,
      startTime: new Date(Date.now() - 7_200_000),
      endTime: new Date(Date.now() - 3_600_000),
      metrics: metrics(1000),
    });
    const usagePath = path.join(isolatedHome, 'usage_record.jsonl');
    const authoritative = JSON.parse(
      fs.readFileSync(usagePath, 'utf8').trim().split('\n').at(-1)!,
    );
    authoritative.transcriptRebuild = true;
    delete authoritative.runScoped;
    fs.writeFileSync(usagePath, `${JSON.stringify(authoritative)}\n`);
    seedTranscript(
      isolatedHome,
      path.dirname(
        new SessionService(projectA, {
          runtimeBaseDir: isolatedHome,
        }).getSessionTranscriptPath(sessionId),
      ),
      sessionId,
      projectA,
    );
    const current = buildCurrentSessionRecord(
      sessionId,
      new Date(Date.now() - 1_000),
      projectB,
      metrics(100),
    )!;
    const executionId = 'project-b-active-response';
    current.requestExecutionIds = [executionId];
    delete current.successfulRequestExecutionIds;
    const ledgerPath = path.join(
      isolatedHome,
      'usage',
      `token-usage-${localDateKey(Date.now()).slice(0, 7)}.jsonl`,
    );
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({
        schemaVersion: 1,
        id: 'project-b-ledger',
        executionId,
        timestamp: new Date().toISOString(),
        localDate: localDateKey(Date.now()),
        localMonth: localDateKey(Date.now()).slice(0, 7),
        sessionId,
        model: 'qwen-max',
        authType: 'openai',
        source: 'main',
        inputTokens: 100,
        outputTokens: 0,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 100,
        apiDurationMs: 10,
      }) + '\n',
    );
    try {
      const loaded = await loadUsageHistory(sessionId, {
        persistRebuild: false,
        projectRoot: projectB,
        readAt: Date.now(),
      });
      expect(loaded.map((record) => record.project)).toEqual([projectA]);
      const data = await loadStatsData('today', current, sessionId, projectB);
      expect(data.report.models['qwen-max']?.totalTokens).toBe(1100);
      expect(data.report.totalRequests).toBe(2);
      expect(data.report.sessionCount).toBe(1);
    } finally {
      vi.useRealTimers();
      if (previousHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = previousHome;
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      if (previousRuntime === undefined) delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = previousRuntime;
    }
  });

  // 【補足】実行中の run（5 トークン）だけを足し、過去のトークン数を書き換えない（1105）こと。
  // また /stats を開いただけでは usage_record.jsonl に新しいレコードが書き込まれない（A のみ）ことも確認。
  it('adds only the current run without rewriting historical tokens', async () => {
    const live = buildCurrentSessionRecord(
      B,
      new Date(Date.now() - 1_000),
      home,
      metrics(5),
    );
    const data = await loadStatsData('all', live, B);

    expect(data.report.models['qwen-max']?.totalTokens).toBe(1105);
    expect(data.report.totalRequests).toBe(3);
    expect(data.report.sessionCount).toBe(2);
    expect(live?.runScoped).toBe(true);

    const records = fs
      .readFileSync(path.join(home, 'usage_record.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(records.map((record) => record.sessionId)).toEqual([A]);
  });

  // 【補足】前期間比（delta）の計算でも実行中セッションの ID を使って台帳行を正しく振り分けることを確認。
  // 2026-06-16 を「今日」とし、'week' 範囲で直前の同じ長さの期間と比べる。期待値 -50 はトークン数の変化率（%）。
  it('uses the active session identity in the completed-window delta', async () => {
    const isolatedHome = path.join(home, 'active-delta-proof');
    const previousHome = process.env['HOME'];
    const previousQwenHome = process.env['QWEN_HOME'];
    const previousRuntime = process.env['QWEN_RUNTIME_DIR'];
    process.env['HOME'] = isolatedHome;
    process.env['QWEN_HOME'] = isolatedHome;
    process.env['QWEN_RUNTIME_DIR'] = isolatedHome;
    fs.mkdirSync(isolatedHome, { recursive: true });
    const dayAt = (offset: number) => new Date(2026, 5, 1 + offset, 12);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(dayAt(15));
    const sessionId = B;
    const project = '/delta/current-project';
    const current = buildCurrentSessionRecord(
      sessionId,
      dayAt(5),
      project,
      metrics(200),
    )!;
    current.timestamp = dayAt(13).getTime();
    current.models['qwen-max']!.requests = 2;
    current.requestExecutionIds = [
      'active-previous-response',
      'active-current-response',
    ];
    delete current.successfulRequestExecutionIds;
    persistSessionUsage({
      sessionId: 'earlier-delta-session',
      project: '/delta/old-project',
      startTime: dayAt(3),
      endTime: dayAt(4),
      metrics: metrics(100),
    });
    const usagePath = path.join(isolatedHome, 'usage_record.jsonl');
    const oldSnapshot = JSON.parse(fs.readFileSync(usagePath, 'utf8').trim());
    delete oldSnapshot.runScoped;
    fs.writeFileSync(usagePath, `${JSON.stringify(oldSnapshot)}\n`);
    const rows = [
      {
        offset: 4,
        id: 'earlier-delta-response',
        sessionId: 'earlier-delta-session',
      },
      { offset: 7, id: 'active-previous-response', sessionId },
      { offset: 13, id: 'active-current-response', sessionId },
    ].map(({ offset, id, sessionId: owner }) => {
      const date = dayAt(offset);
      return JSON.stringify({
        schemaVersion: 1,
        id,
        executionId: id,
        timestamp: date.toISOString(),
        localDate: localDateKey(date.getTime()),
        localMonth: localDateKey(date.getTime()).slice(0, 7),
        sessionId: owner,
        model: 'qwen-max',
        authType: 'openai',
        source: 'main',
        inputTokens: 100,
        outputTokens: 0,
        cachedTokens: 0,
        thoughtsTokens: 0,
        totalTokens: 100,
        apiDurationMs: 10,
      });
    });
    const ledger = path.join(
      isolatedHome,
      'usage',
      'token-usage-2026-06.jsonl',
    );
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    fs.writeFileSync(ledger, `${rows.join('\n')}\n`);
    expect(
      fs.existsSync(
        new SessionService(project, {
          runtimeBaseDir: isolatedHome,
        }).getSessionTranscriptPath(sessionId),
      ),
    ).toBe(false);
    try {
      const data = await loadStatsData('week', current, sessionId, project);
      expect(data.delta?.tokens).toBe(-50);
    } finally {
      vi.useRealTimers();
      if (previousHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = previousHome;
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
      if (previousRuntime === undefined) delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = previousRuntime;
    }
  });

  // 【補足】既知のプロジェクトのトランスクリプトは直接パスで開き、projects ディレクトリ全体を列挙（readdirSync）しないこと、
  // 2 回目の呼び出しではキャッシュにより再オープンしない（open は合計 2 回）ことを spy で確認する性能テスト。
  it('keeps multiple verified project directories out of the discovery path', async () => {
    const otherSession = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
    const otherRoot = path.join(home, 'second-project');
    persistSessionUsage({
      sessionId: otherSession,
      project: otherRoot,
      startTime: new Date(Date.now() - 60_000),
      endTime: new Date(),
      metrics: metrics(100),
    });
    const files = [
      { sessionId: A, project: home },
      { sessionId: otherSession, project: otherRoot },
    ].map(({ sessionId, project }) => {
      const filePath = new SessionService(project, {
        runtimeBaseDir: home,
      }).getSessionTranscriptPath(sessionId);
      seedTranscript(home, path.dirname(filePath), sessionId, project);
      return filePath;
    });
    const directorySpy = vi.spyOn(fs, 'readdirSync');
    const openSpy = vi.spyOn(fs.promises, 'open');
    const selectedPaths = new Set(files);
    try {
      for (let i = 0; i < 2; i++) {
        const data = await loadStatsData('all', undefined, A, home);
        expect(data.report.models['qwen-max']?.totalTokens).toBe(2200);
      }
      expect(
        openSpy.mock.calls.filter(([openedPath]) =>
          selectedPaths.has(String(openedPath)),
        ),
      ).toHaveLength(2);
      expect(directorySpy).not.toHaveBeenCalledWith(
        path.join(home, 'projects'),
      );
    } finally {
      directorySpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  // 【補足】projectRoot（ワークスペースのルート）が渡されれば、ディレクトリ列挙を一切せずに結果を出せること、
  // 2 回呼んでも結果が同じで、履歴ファイルに書き込みが発生しないことを確認。
  it('uses a supplied workspace root without enumerating projects', async () => {
    const live = buildCurrentSessionRecord(
      B,
      new Date(Date.now() - 1_000),
      home,
      metrics(5),
    );
    const sourcePath = new SessionService(home, {
      runtimeBaseDir: home,
    }).getSessionTranscriptPath(B);
    seedTranscript(home, path.dirname(sourcePath));
    expect(fs.existsSync(sourcePath)).toBe(true);
    const missingA = path.join(path.dirname(sourcePath), `${A}.jsonl`);
    expect(fs.existsSync(missingA)).toBe(false);
    const directorySpy = vi.spyOn(fs, 'readdirSync');
    try {
      const first = await loadStatsData('all', live, B, home);
      const second = await loadStatsData('all', live, B, home);
      for (const data of [first, second]) {
        expect(data.report.models['qwen-max']?.totalTokens).toBe(1105);
        expect(data.report.sessionCount).toBe(2);
      }
      expect(directorySpy).not.toHaveBeenCalled();
    } finally {
      directorySpy.mockRestore();
    }
    expect(
      fs
        .readFileSync(path.join(home, 'usage_record.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { sessionId: string }),
    ).toEqual([expect.objectContaining({ sessionId: A })]);
  });
});
