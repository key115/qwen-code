/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../config/config.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { subagentIdentityContext } from '../utils/subagentNameContext.js';
import { startRequestLifecycle } from './request-lifecycle.js';
import { runWithChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';

// 【補足】このファイルの役割: request-lifecycle.ts の startRequestLifecycle() の単体テスト。
// startRequestLifecycle() は loggingContentGenerator.ts が LLM API リクエストごとに呼び、
// 「開始（started）」「終了（ended）」イベントを 2 つの宛先へ発行する:
//   (1) ChatRecordingService.recordUiTelemetryEvent() — セッション履歴 JSONL への記録
//   (2) Config.notifyRequestLifecycle() — ACP セッション等のライブ購読者への通知
// 主な検証観点:
// - 内部用プロンプトや記録抑止中のリクエストはどちらにも出さない
// - 終了は 1 回だけ、時計の巻き戻りでも durationMs が負にならない
// - セッション切替（rotation）後に遅れて終わったリクエストも「開始時のセッション」に記録される
// - 記録と通知の片方が例外を投げても、もう片方は届く

// 【補足】Config の必要最小限だけを持つ偽オブジェクトを作るヘルパー。
// `as unknown as Config` は「構造的に足りないが Config として扱う」ための二段キャスト
// （TypeScript は直接の無理なキャストを拒否するため unknown を経由する）。
// recordUiTelemetryEvent（記録）と notifyRequestLifecycle（通知）を vi.fn() にして呼び出しを観察する。
function fixture() {
  const recordUiTelemetryEvent = vi.fn();
  const notifyRequestLifecycle = vi.fn();
  const config = {
    getSessionId: () => 'owner',
    getChatRecordingService: () => ({ recordUiTelemetryEvent }),
    notifyRequestLifecycle,
  } as unknown as Config;
  return { config, recordUiTelemetryEvent, notifyRequestLifecycle };
}

describe('request lifecycle persistence', () => {
  // 【補足】it.each は配列の各要素でテストを繰り返す（JUnit の @ParameterizedTest に相当）。
  // これらはプロンプト候補生成・フォーク・投機実行・side-query といった内部用リクエストの
  // promptId で、ユーザーに見せる履歴や進捗通知に混ざらないことを確認する。
  it.each([
    'prompt_suggestion',
    'forked_query',
    'speculation',
    'side-query:review',
  ])('does not record or notify internal request %s', (promptId) => {
    const f = fixture();
    const request = startRequestLifecycle(
      f.config,
      'execution',
      promptId,
      'model',
    );
    request.finish('success');
    expect(f.recordUiTelemetryEvent).not.toHaveBeenCalled();
    expect(f.notifyRequestLifecycle).not.toHaveBeenCalled();
  });

  // 【補足】「記録抑止」状態は開始時点で判定・保持される。抑止コンテキスト
  // （AsyncLocalStorage ベース）の外で finish() しても、終了イベントだけが漏れないことを確認する。
  it('retains hidden visibility after leaving the suppression context', () => {
    const f = fixture();
    const request = runWithChatRecordingSuppressed(() =>
      startRequestLifecycle(f.config, 'execution', 'user-prompt', 'model'),
    );
    request.finish('error');
    expect(f.recordUiTelemetryEvent).not.toHaveBeenCalled();
    expect(f.notifyRequestLifecycle).not.toHaveBeenCalled();
  });

  // 【補足】ChatRecordingService が無い（記録無効）場合でも、ライブ通知は
  // started と ended の 2 回届くことを確認する。
  it('delivers visible requests without a recorder', () => {
    const f = fixture();
    vi.spyOn(f.config, 'getChatRecordingService').mockReturnValue(undefined);
    startRequestLifecycle(f.config, 'execution', 'user-prompt', 'model').finish(
      'success',
    );
    expect(f.notifyRequestLifecycle).toHaveBeenCalledTimes(2);
  });

  // 【補足】Date.now() をモックして開始 1000ms → 終了 500ms と時計が巻き戻った状況を作る。
  // 終了時刻は開始時刻にクランプされ、durationMs が 0（負にならない）であることを確認する。
  // mock.calls[1][0] は「2 回目の呼び出しの第 1 引数」＝ ended イベント。
  it('clamps the terminal clock to the start when wall time moves backwards', () => {
    const f = fixture();
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValueOnce(1000)
      .mockReturnValueOnce(500);
    try {
      startRequestLifecycle(
        f.config,
        'execution',
        'user-prompt',
        'model',
      ).finish('success');
      expect(f.notifyRequestLifecycle.mock.calls[1][0]).toMatchObject({
        startedAt: 1000,
        endedAt: 1000,
        durationMs: 0,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['cancelled', 'error'] as const)(
    'keeps late %s terminals in the original session after rotation',
    // 【補足】本物の Config と ChatRecordingService を使う結合寄りのテスト。手順:
    // 1. 一時ディレクトリに QWEN_HOME 等を向け、session-a の Config を作る
    // 2. サブエージェント 'child' のコンテキストで old-execution を開始する
    // 3. startNewSession('session-b') でセッションを切り替える（記録サービスも差し替わる）
    // 4. 切替後に old-execution を cancelled/error で終了し、続けて new-execution を実行する
    // 5. JSONL ファイルを読み、old は session-a.jsonl に、new は session-b.jsonl に
    //    記録されていること、ライブ通知もそれぞれ正しい sessionId で届くことを確認する
    // 開始時に recorder と sessionId を捕捉しておく実装でないと、遅れた終了イベントが
    // 新しいセッションに紛れ込んでしまう。
    async (outcome) => {
      const root = await mkdtemp(join(tmpdir(), 'qwen-lifecycle-rotation-'));
      const workspace = join(root, 'workspace');
      await mkdir(workspace);
      vi.stubEnv('QWEN_HOME', join(root, 'home'));
      vi.stubEnv('QWEN_RUNTIME_DIR', join(root, 'runtime'));
      vi.stubEnv('QWEN_SESSION_ID', '');
      // 【補足】書き込みリース（sessionWriterLease）やテレメトリは本テストに無関係なので無効化する。
      const config = new Config({
        sessionId: 'session-a',
        cwd: workspace,
        targetDir: workspace,
        debugMode: false,
        model: 'test-model',
        chatRecording: true,
        sessionWriterLeaseEnabled: false,
        usageStatisticsEnabled: false,
        telemetry: { enabled: false },
      });
      const original = config.getChatRecordingService()!;
      const live = vi.fn();
      const unsubscribe = config.onRequestLifecycle(live);
      try {
        const request = subagentIdentityContext.run(
          { id: 'child', type: 'agent' },
          () =>
            startRequestLifecycle(
              config,
              'old-execution',
              'old-prompt',
              'model',
            ),
        );
        config.startNewSession('session-b');
        const current = config.getChatRecordingService()!;
        expect(current).not.toBe(original);
        request.finish(outcome);
        startRequestLifecycle(
          config,
          'new-execution',
          'new-prompt',
          'model',
        ).finish('success');
        await original.flush();
        await current.flush();
        // 【補足】書き込みはバッファされるため flush() 後にファイルを読む。
        // JSONL（1 行 1 JSON）をパースし、UI テレメトリのシステムレコードだけに絞り込む。
        const readEvents = async (session: string) => {
          const contents = await readFile(
            join(config.storage.getProjectDir(), 'chats', `${session}.jsonl`),
            'utf8',
          );
          return contents
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as ChatRecord)
            .filter(
              (record) =>
                record.type === 'system' && record.subtype === 'ui_telemetry',
            );
        };
        const a = await readEvents('session-a');
        const b = await readEvents('session-b');
        expect(a).toHaveLength(2);
        expect(a).toMatchObject([
          {
            sessionId: 'session-a',
            systemPayload: {
              uiEvent: {
                executionId: 'old-execution',
                sessionId: 'session-a',
                subagentId: 'child',
                phase: 'started',
              },
            },
          },
          {
            sessionId: 'session-a',
            systemPayload: {
              uiEvent: {
                executionId: 'old-execution',
                sessionId: 'session-a',
                subagentId: 'child',
                phase: 'ended',
                outcome,
              },
            },
          },
        ]);
        expect(b).toHaveLength(2);
        for (const record of b) {
          expect(record).toMatchObject({
            sessionId: 'session-b',
            systemPayload: {
              uiEvent: { executionId: 'new-execution', sessionId: 'session-b' },
            },
          });
        }
        expect(live.mock.calls.map(([event]) => event)).toMatchObject([
          {
            executionId: 'old-execution',
            sessionId: 'session-a',
            phase: 'started',
          },
          {
            executionId: 'old-execution',
            sessionId: 'session-a',
            phase: 'ended',
            outcome,
          },
          {
            executionId: 'new-execution',
            sessionId: 'session-b',
            phase: 'started',
          },
          {
            executionId: 'new-execution',
            sessionId: 'session-b',
            phase: 'ended',
            outcome: 'success',
          },
        ]);
      } finally {
        // 【補足】購読解除・記録サービスのクローズ・環境変数の復元・一時ディレクトリ削除で後始末する。
        unsubscribe();
        await original.close();
        await config.getChatRecordingService()?.close();
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  // 【補足】サブエージェント ID は開始時に捕捉され、コンテキスト外で finish() しても保持されること、
  // finish() の 2 回目は無視されること（interrupted が採用され reason: 'consumer_closed' が付く）、
  // 記録内容が通知イベント + 'event.name' であることをまとめて確認する。
  it('retains the start owner after leaving subagent context and ends once', () => {
    const f = fixture();
    const request = subagentIdentityContext.run(
      { id: 'child', type: 'agent' },
      () => startRequestLifecycle(f.config, 'execution', 'prompt', 'model'),
    );
    request.finish('interrupted');
    request.finish('success');
    expect(f.recordUiTelemetryEvent).toHaveBeenCalledTimes(2);
    const events = f.notifyRequestLifecycle.mock.calls.map(([event]) => event);
    expect(events).toEqual([
      expect.objectContaining({
        phase: 'started',
        subagentId: 'child',
        sessionId: 'owner',
      }),
      expect.objectContaining({
        phase: 'ended',
        subagentId: 'child',
        outcome: 'interrupted',
        reason: 'consumer_closed',
      }),
    ]);
    expect(events[1].endedAt - events[0].startedAt).toBe(events[1].durationMs);
    expect(f.recordUiTelemetryEvent.mock.calls.map(([event]) => event)).toEqual(
      events.map((event) => ({ ...event, 'event.name': 'request_lifecycle' })),
    );
  });

  // 【補足】記録（ディスク書き込み）が例外を投げても finish() は例外を外へ出さず、
  // ライブ通知は届くこと。テレメトリの失敗で本来の LLM 処理を壊さないための保証。
  it('continues live delivery when recording fails', () => {
    const f = fixture();
    f.recordUiTelemetryEvent.mockImplementation(() => {
      throw new Error('disk unavailable');
    });
    const request = startRequestLifecycle(
      f.config,
      'execution',
      'prompt',
      'model',
    );
    expect(() => request.finish('error')).not.toThrow();
    expect(f.notifyRequestLifecycle).toHaveBeenCalledTimes(2);
  });

  // 【補足】逆に、ライブ購読者が例外を投げても記録は行われることを確認する。
  it('preserves recording when a live listener fails', () => {
    const f = fixture();
    f.notifyRequestLifecycle.mockImplementation(() => {
      throw new Error('listener failed');
    });
    const request = startRequestLifecycle(
      f.config,
      'execution',
      'prompt',
      'model',
    );
    expect(() => request.finish('success')).not.toThrow();
    expect(f.recordUiTelemetryEvent).toHaveBeenCalledTimes(2);
  });
});
