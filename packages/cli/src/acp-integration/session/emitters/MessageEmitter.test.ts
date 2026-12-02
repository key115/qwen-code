/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MessageEmitter（./MessageEmitter.ts）の単体テスト。
// MessageEmitter はユーザー発話・エージェント応答・思考（thought）・ゴール（goal）状態・
// Stop フックのループ通知・スラッシュコマンド出力・トークン使用量（usage）を、ACP
// （Agent Client Protocol）の `sessionUpdate` フレームに変換して ctx.sendUpdate() へ渡す。
// ここでは sendUpdate をモック（vi.fn）に差し替え、「どの形のフレームが何回送られたか」を
// 完全一致で検証する。実運用での主な利用元は Session.ts / SubAgentTracker.ts。
// 【補足】`_meta` は ACP 標準フィールドに無い Qwen 独自情報を運ぶ拡張領域。キーの過不足は
// クライアント（Web UI・IDE 連携・デーモン）の表示に直結するため、多くのテストが toEqual 相当の
// 完全一致（toHaveBeenCalledWith のオブジェクトリテラル）で余計なキーが無いことも確認している。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageEmitter } from './MessageEmitter.js';
import type { SessionContext } from '../types.js';
import {
  apiActivityTracker,
  type Config,
  type GoalSnapshotV2,
} from '@qwen-code/qwen-code-core';

describe('MessageEmitter', () => {
  let mockContext: SessionContext;
  let sendUpdateSpy: ReturnType<typeof vi.fn>;
  let emitter: MessageEmitter;

  beforeEach(() => {
    // emitUsageMetadata drains the process-global API-activity tracker onto a
    // live frame's `_meta`; zero it so a nonzero count from another test can't
    // inject apiErrors/apiRetries keys into these exact-`_meta` assertions.
    //
    // 日本語
    // emitUsageMetadata はプロセス全体で共有される API アクティビティ追跡器（apiActivityTracker）の
    // 値を取り出して（drain）ライブフレームの `_meta` に載せる。ここで 0 に戻しておかないと、
    // 他のテストで溜まったカウントが apiErrors/apiRetries キーとして混入し、`_meta` の完全一致
    // アサーションが壊れてしまう。
    apiActivityTracker.drain();
    sendUpdateSpy = vi.fn().mockResolvedValue(undefined);
    // 【補足】SessionContext の最小限のモック。config は getContentGeneratorConfig() だけを持ち、
    // コンテキストウィンドウ長 128,000 トークンを返す（usage_update の size に使われる）。
    // `as unknown as Config` は TypeScript の二段キャストで、型の互換性チェックを意図的に回避する
    // （Java の強制キャストに近いが、実行時の検査は一切行われない）。
    mockContext = {
      sessionId: 'test-session-id',
      config: {
        getContentGeneratorConfig: vi.fn().mockReturnValue({
          contextWindowSize: 128_000,
        }),
      } as unknown as Config,
      sendUpdate: sendUpdateSpy,
    };
    emitter = new MessageEmitter(mockContext);
  });

  // 【補足】emitUserMessage: ユーザー発話を `user_message_chunk` として送ることを検証する。
  // 空文字・複数行もそのまま送られること、タイムスタンプや送信元（source: 'cron' 等）を
  // 渡したときだけ `_meta` が付くことを確認する（何も無ければ `_meta` キー自体が付かない）。
  describe('emitUserMessage', () => {
    it('should send user_message_chunk update with text content', async () => {
      await emitter.emitUserMessage('Hello, world!');

      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);
      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'Hello, world!' },
      });
    });

    it('should handle empty text', async () => {
      await emitter.emitUserMessage('');

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: '' },
      });
    });

    it('should handle multiline text', async () => {
      const multilineText = 'Line 1\nLine 2\nLine 3';
      await emitter.emitUserMessage(multilineText);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: multilineText },
      });
    });

    it('should include source metadata when provided', async () => {
      await emitter.emitUserMessage('scheduled prompt', 1_700_000_000_000, {
        source: 'cron',
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'scheduled prompt' },
        _meta: {
          timestamp: 1_700_000_000_000,
          source: 'cron',
        },
      });
    });
  });

  // 【補足】emitAgentMessage: モデル（エージェント）の応答本文を `agent_message_chunk` で送る。
  // サブエージェント由来の出力では parentToolCallId / subagentType を `_meta` に載せ、クライアントが
  // どの親ツール呼び出し（Agent ツール）の配下に表示すべきか判断できるようにする。
  describe('emitAgentMessage', () => {
    it('should send agent_message_chunk update with text content', async () => {
      await emitter.emitAgentMessage('I can help you with that.');

      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);
      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'I can help you with that.' },
      });
    });

    it('should include subagent parent metadata when provided', async () => {
      await emitter.emitAgentMessage('Subagent progress', undefined, {
        parentToolCallId: 'agent-parent-1',
        subagentType: 'general-purpose',
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Subagent progress' },
        _meta: {
          parentToolCallId: 'agent-parent-1',
          subagentType: 'general-purpose',
        },
      });
    });
  });

  // 【補足】emitSlashCommandOutput: `/compress` や `/export` などスラッシュコマンドの出力を
  // `_meta.source = 'slash_command'` 付きの agent_message_chunk として送ることを検証する。
  // 追加で、コマンドが書き出したファイル（成果物 artifacts）の受け渡しキー名と、
  // 任意の構造化ペイロードが source を上書きできないこと（なりすまし防止）も確認する。
  describe('emitSlashCommandOutput', () => {
    it('should identify slash-command output in metadata', async () => {
      await emitter.emitSlashCommandOutput('Compressing context...');

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Compressing context...' },
        _meta: { source: 'slash_command' },
      });
    });

    it('should carry the files the command wrote beside the message', async () => {
      const artifacts = [
        {
          kind: 'file' as const,
          storage: 'workspace' as const,
          title: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
          workspacePath: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
          mimeType: 'text/markdown; charset=utf-8',
          sizeBytes: 42,
        },
      ];

      await emitter.emitSlashCommandOutput(
        'Session exported to markdown: qwen-code-export-2026-01-01T00-00-00-000Z.md',
        undefined,
        artifacts,
      );

      // Not `artifacts`: the bridge strips that key from published frames and
      // only ingests it on tool-call frames, so the payload must ride its own.
      //
      // 日本語
      // キー名は `artifacts` ではない: ブリッジ（acp-bridge）は公開するフレームからそのキーを取り除き、
      // ツール呼び出しフレームでのみ取り込むため、このペイロードは専用のキー（sessionArtifacts）で運ぶ必要がある。
      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'Session exported to markdown: qwen-code-export-2026-01-01T00-00-00-000Z.md',
        },
        _meta: { source: 'slash_command', sessionArtifacts: artifacts },
      });
    });

    // 【補足】空配列の成果物はキーごと省略されること、timestamp に 0 を渡しても
    // （falsy だが有効な値として）`_meta.timestamp: 0` が残ることを同時に確認している。
    it('should omit the artifact key when the command wrote nothing', async () => {
      await emitter.emitSlashCommandOutput('No active session found.', 0, []);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'No active session found.' },
        _meta: { source: 'slash_command', timestamp: 0 },
      });
    });

    it('should carry structured payloads without letting them displace its own keys', async () => {
      await emitter.emitSlashCommandOutput(
        'Compressing context...',
        undefined,
        undefined,
        {
          contextCompression: { phase: 'progress' },
          // A payload must never be able to re-label the frame.
          // ペイロードがフレームの種別ラベル（source）を書き換えられてはならない。
          source: 'spoofed',
        },
      );

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Compressing context...' },
        _meta: {
          contextCompression: { phase: 'progress' },
          source: 'slash_command',
        },
      });
    });
  });

  // 【補足】emitGoalStatus: ゴール（/goal で設定する長期目標）の状態カードを、本文が空の
  // agent_message_chunk の `_meta.goalStatus` に載せて送ることを検証する。
  // `'set' as const` はリテラル型を固定する TypeScript の構文（string ではなく 'set' 型になる）。
  describe('emitGoalStatus', () => {
    it('should send a goal status update in metadata', async () => {
      const status = {
        kind: 'set' as const,
        condition: 'ship goal support',
        setAt: 1234,
      };

      await emitter.emitGoalStatus(status);

      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);
      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          goalStatus: status,
        },
      });
    });
  });

  describe('emitStopHookLoop', () => {
    it('sends loop metadata and no legacy goal projection', async () => {
      // Exact equality, not `objectContaining`: the three assertions that
      // observe this payload through the real emitter in `Session.test.ts` all
      // match on a subset, so re-attaching the first-generation `goal`
      // sub-object -- a partial revert, or a badly resolved merge -- would put
      // a second, stale Goal projection back on the ACP wire beside
      // `_meta.goalState` and leave the whole suite green. A surplus key fails
      // this assertion.
      //
      // 日本語
      // `objectContaining` ではなく完全一致で比較する: `Session.test.ts` で本物のエミッター経由で
      // このペイロードを観測している 3 つのアサーションはどれも部分一致なので、第 1 世代の `goal`
      // サブオブジェクトを再び付けてしまう（部分的な巻き戻しや、マージ解決の誤り）と、ACP の通信路上で
      // `_meta.goalState` の横に古い 2 つ目のゴール投影が復活しても、スイート全体はグリーンのままになる。
      // 余分なキーがあればこのアサーションが失敗する。
      // 【補足】emitStopHookLoop(iterationCount, reasons, stopHookCount): Stop フックが
      // エージェントの停止を阻止してループが継続した回数と理由を `_meta.stopHookLoop` で通知する。
      await emitter.emitStopHookLoop(2, ['first reason', 'second reason'], 3);

      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);
      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          stopHookLoop: {
            iterationCount: 2,
            reasons: ['first reason', 'second reason'],
            stopHookCount: 3,
          },
        },
      });
    });
  });

  // 【補足】emitGoalState: 第 2 世代のゴール状態スナップショット（GoalSnapshotV2）を送る。
  // 1 つ目のテストは、変更原因（cause: 'create'）付きのとき、正規の `_meta.goalState` に加えて
  // 履歴リプレイが使う旧形式の投影 `goalStatus`（kind: 'set' 等）も併送されることを確認する。
  // 2 つ目は、原因を渡さない「現状報告」スナップショットでは旧形式カードを作らない（原因を捏造しない）ことを確認する。
  describe('emitGoalState', () => {
    it('sends canonical state with the legacy projection used by replay', async () => {
      const snapshot: GoalSnapshotV2 = {
        v: 2,
        activity: 'idle',
        goal: {
          goalId: 'goal-1',
          revision: 1,
          objective: 'ship ACP Goal support',
          status: 'active',
          evidenceCursor: { recordId: 'cursor-1' },
          turnCount: 0,
          activeTimeMs: 0,
          tokensUsed: 0,
          createdAt: 1234,
          updatedAt: 1234,
        },
      };

      await emitter.emitGoalState(snapshot, 'create');

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          goalState: snapshot,
          goalStatus: {
            kind: 'set',
            condition: 'ship ACP Goal support',
            iterations: 0,
            setAt: 1234,
            durationMs: 0,
          },
        },
      });
    });

    it('emits an authoritative status snapshot without inventing a cause', async () => {
      const snapshot: GoalSnapshotV2 = {
        v: 2,
        activity: 'idle',
        goal: null,
      };

      await emitter.emitGoalState(snapshot);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: { goalState: snapshot },
      });
    });
  });

  // 【補足】emitAgentThought: モデルの思考（reasoning / thinking）テキストを
  // `agent_thought_chunk` として送る。クライアントは通常の応答と区別して折りたたみ表示などに使う。
  describe('emitAgentThought', () => {
    it('should send agent_thought_chunk update with text content', async () => {
      await emitter.emitAgentThought('Let me think about this...');

      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);
      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Let me think about this...' },
      });
    });

    it('should include subagent parent metadata when provided', async () => {
      await emitter.emitAgentThought('Subagent thought', undefined, {
        parentToolCallId: 'agent-parent-1',
        subagentType: 'general-purpose',
      });

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Subagent thought' },
        _meta: {
          parentToolCallId: 'agent-parent-1',
          subagentType: 'general-purpose',
        },
      });
    });
  });

  // 【補足】emitMessage: role と isThought から適切な送出メソッドへ振り分ける統一入口のテスト。
  // 履歴リプレイ（history-replayer.ts）などがこの入口を使う。
  describe('emitMessage', () => {
    it('should emit user message when role is user', async () => {
      await emitter.emitMessage('User input', 'user');

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'User input' },
      });
    });

    it('should emit agent message when role is assistant and isThought is false', async () => {
      await emitter.emitMessage('Agent response', 'assistant', false);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Agent response' },
      });
    });

    it('should emit agent message when role is assistant and isThought is not provided', async () => {
      await emitter.emitMessage('Agent response', 'assistant');

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Agent response' },
      });
    });

    // 【補足】【注意: 実装との差異】テスト名は emitMessage(..., 'assistant', true) の検証を示すが、
    // 実際には emitAgentThought を直接呼んでおり、emitMessage の振り分けは検証していない。
    it('should emit agent thought when role is assistant and isThought is true', async () => {
      await emitter.emitAgentThought('Thinking...');

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Thinking...' },
      });
    });

    it('should ignore isThought when role is user', async () => {
      // Even if isThought is true, user messages should still be user_message_chunk
      // isThought が true でも、ユーザーメッセージは user_message_chunk のままであるべき
      await emitter.emitMessage('User input', 'user', true);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'User input' },
      });
    });
  });

  // 【補足】連続送出で順序が保たれること（await で 1 件ずつ送るので呼び出し順 = 送信順）を確認する。
  describe('multiple emissions', () => {
    it('should handle multiple sequential emissions', async () => {
      await emitter.emitUserMessage('First');
      await emitter.emitAgentMessage('Second');
      await emitter.emitAgentThought('Third');

      expect(sendUpdateSpy).toHaveBeenCalledTimes(3);
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(1, {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'First' },
      });
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(2, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Second' },
      });
      expect(sendUpdateSpy).toHaveBeenNthCalledWith(3, {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Third' },
      });
    });
  });

  // 【補足】emitUsageMetadata: トークン使用量の送出。最も分岐が多いメソッドなので検証項目も多い。
  // 引数は (usageMetadata, text = '', durationMs?, subagentMeta?)。durationMs の有無で
  // 「ライブのモデル呼び出し」と「履歴リプレイ」を区別する、という設計がテストの前提になっている。
  //   - Qwen 独自の `_meta.usage` フレームは常に送る
  //   - ACP 標準の `usage_update`（used/size）はライブかつメインセッションのときだけ送る
  //   - apiActivityTracker の API エラー/リトライ数はライブのときだけ取り出して載せる
  //   - ctx.cumulativeUsage があれば有限値だけを累積する（PlanEmitter のタスク別統計に使われる）
  describe('emitUsageMetadata', () => {
    // 【補足】usage_update の used は「現在のコンテキスト占有量」なので、2 回目は 100+120 の合計ではなく
    // 最新の promptTokenCount（120）になることを検証する。size は config の contextWindowSize。
    it('emits standard usage updates with the latest context occupancy, not a cumulative sum', async () => {
      await emitter.emitUsageMetadata(
        { promptTokenCount: 100, totalTokenCount: 175 },
        '',
        20,
      );
      await emitter.emitUsageMetadata(
        { promptTokenCount: 120, totalTokenCount: 210 },
        '',
        30,
      );

      const usageUpdates = sendUpdateSpy.mock.calls
        .map(([update]) => update)
        .filter((update) => update.sessionUpdate === 'usage_update');
      expect(usageUpdates).toEqual([
        { sessionUpdate: 'usage_update', used: 100, size: 128_000 },
        { sessionUpdate: 'usage_update', used: 120, size: 128_000 },
      ]);

      // Keep emitting the existing Qwen extension for current consumers.
      // 既存の利用者のため、従来の Qwen 独自拡張（`_meta.usage`）も引き続き送っていること。
      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          _meta: expect.objectContaining({
            usage: expect.objectContaining({ inputTokens: 120 }),
          }),
        }),
      );
    });

    // 【補足】1 回目は durationMs 無し（＝リプレイ扱い）、2 回目はサブエージェント由来。
    // どちらも usage_update を出してはならず、送られるのは `_meta.usage` フレーム 2 件だけ。
    // サブエージェントは別のコンテキストウィンドウを持つので、親の占有率表示を上書きしてはいけない。
    it('does not replace main-session context usage with replay or subagent usage', async () => {
      await emitter.emitUsageMetadata({ promptTokenCount: 90 });
      await emitter.emitUsageMetadata({ promptTokenCount: 40 }, '', 10, {
        parentToolCallId: 'agent-parent-1',
        subagentType: 'general-purpose',
      });

      expect(
        sendUpdateSpy.mock.calls
          .map(([update]) => update)
          .filter((update) => update.sessionUpdate === 'usage_update'),
      ).toEqual([]);
      expect(sendUpdateSpy).toHaveBeenCalledTimes(2);
    });

    // 【補足】プロバイダーが promptTokenCount を返さない場合、`??` で totalTokenCount に代替する。
    it('falls back to total tokens when a live provider omits prompt tokens', async () => {
      await emitter.emitUsageMetadata({ totalTokenCount: 75 }, '', 10);

      expect(sendUpdateSpy).toHaveBeenLastCalledWith({
        sessionUpdate: 'usage_update',
        used: 75,
        size: 128_000,
      });
    });

    // 【補足】コンテキストウィンドウ長が取得できない（設定が undefined）ときは usage_update を諦めるが、
    // `_meta.usage` フレームだけは従来どおり送る（送信回数 1 回）ことを確認する。
    it('keeps private usage metadata when the context window is unresolved', async () => {
      const ctx: SessionContext = {
        ...mockContext,
        config: {
          getContentGeneratorConfig: () => undefined,
        } as unknown as Config,
      };

      await new MessageEmitter(ctx).emitUsageMetadata(
        { promptTokenCount: 75 },
        '',
        10,
      );

      expect(sendUpdateSpy).toHaveBeenCalledTimes(1);
      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionUpdate: 'agent_message_chunk',
          _meta: expect.objectContaining({ usage: expect.any(Object) }),
        }),
      );
    });

    // 【補足】Gemini 形式の usageMetadata のフィールド名（promptTokenCount 等）が、ACP 側の
    // `_meta.usage`（inputTokens / outputTokens / thoughtTokens / cachedReadTokens 等）へ
    // 正しく名前変換されることを検証する。
    it('should emit agent_message_chunk with _meta.usage containing token counts', async () => {
      const usageMetadata = {
        promptTokenCount: 100,
        candidatesTokenCount: 50,
        thoughtsTokenCount: 25,
        totalTokenCount: 175,
        cachedContentTokenCount: 10,
      };

      await emitter.emitUsageMetadata(usageMetadata);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            totalTokens: 175,
            thoughtTokens: 25,
            cachedReadTokens: 10,
          },
        },
      });
    });

    it('should include durationMs in _meta when provided', async () => {
      const usageMetadata = {
        promptTokenCount: 10,
        candidatesTokenCount: 5,
        thoughtsTokenCount: 2,
        totalTokenCount: 17,
        cachedContentTokenCount: 1,
      };

      await emitter.emitUsageMetadata(usageMetadata, 'done', 1234);

      expect(sendUpdateSpy).toHaveBeenCalledWith({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'done' },
        _meta: {
          usage: {
            inputTokens: 10,
            outputTokens: 5,
            totalTokens: 17,
            thoughtTokens: 2,
            cachedReadTokens: 1,
          },
          durationMs: 1234,
        },
      });
    });

    // 【補足】API エラー 2 回・リトライ 1 回を記録した状態でライブフレームを送ると、
    // `_meta.apiErrors/apiRetries` として刻印され、カウンターは 0 に戻る（drain）ことを検証する。
    // デーモンのメトリクス集計がこの値を使うため、二重計上・取りこぼしを防ぐ意味がある。
    it('drains model API errors/retries onto a live frame and stamps them', async () => {
      apiActivityTracker.recordError();
      apiActivityTracker.recordError();
      apiActivityTracker.recordRetry();

      // Live round (durationMs present) → the counts are drained and stamped.
      // ライブのラウンド（durationMs あり）→ カウントが取り出され、フレームに刻印される。
      await emitter.emitUsageMetadata({ totalTokenCount: 1 }, '', 500);
      expect(sendUpdateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          _meta: expect.objectContaining({ apiErrors: 2, apiRetries: 1 }),
        }),
      );

      // A second live round with nothing pending carries neither key (the first
      // emit drained the tracker to zero).
      // 保留分が無い状態での 2 回目のライブラウンドでは、どちらのキーも付かない
      // （1 回目の送出で追跡器が 0 まで取り出されているため）。
      await emitter.emitUsageMetadata({ totalTokenCount: 1 }, '', 500);
      const privateUsageUpdates = sendUpdateSpy.mock.calls
        .map(([update]) => update)
        .filter(
          (update) =>
            update.sessionUpdate === 'agent_message_chunk' &&
            update._meta?.usage,
        );
      const secondMeta = privateUsageUpdates.at(-1)?._meta;
      expect(secondMeta).not.toHaveProperty('apiErrors');
      expect(secondMeta).not.toHaveProperty('apiRetries');
    });

    it('does not drain the tracker on a replay frame (no durationMs)', async () => {
      apiActivityTracker.recordError();

      // Replay path omits durationMs → must not consume the pending count nor
      // stamp it onto a frame the daemon ignores for replay.
      //
      // 日本語
      // リプレイ経路では durationMs が省略される → 保留中のカウントを消費してはならず、
      // デーモンがリプレイでは無視するフレームに刻印してもならない。
      await emitter.emitUsageMetadata({ totalTokenCount: 1 });
      const replayMeta = sendUpdateSpy.mock.lastCall?.[0]._meta;
      expect(replayMeta).not.toHaveProperty('apiErrors');
      // The count survived for the next live frame to report.
      // カウントは次のライブフレームで報告されるよう残っている（peek は取り出さずに覗くだけ）。
      expect(apiActivityTracker.peek().errors).toBe(1);
    });

    // 【補足】ctx.cumulativeUsage（セッション累計の使用量。PlanEmitter が TODO タスク別の統計を
    // スナップショットするのに使う）に、2 回分のトークン数と API 時間（800+200ms）が加算されることを検証する。
    it('accumulates token counts and API time into the context cumulative usage', async () => {
      const cumulativeUsage = {
        promptTokens: 0,
        cachedTokens: 0,
        candidateTokens: 0,
        apiTimeMs: 0,
      };
      const ctx: SessionContext = {
        sessionId: 'test-session-id',
        config: mockContext.config,
        sendUpdate: sendUpdateSpy,
        cumulativeUsage,
      };
      const e = new MessageEmitter(ctx);
      await e.emitUsageMetadata(
        {
          promptTokenCount: 100,
          candidatesTokenCount: 50,
          cachedContentTokenCount: 10,
        },
        '',
        800,
      );
      await e.emitUsageMetadata(
        {
          promptTokenCount: 30,
          candidatesTokenCount: 20,
          cachedContentTokenCount: 5,
        },
        '',
        200,
      );

      expect(cumulativeUsage).toEqual({
        promptTokens: 130,
        cachedTokens: 15,
        candidateTokens: 70,
        apiTimeMs: 1000,
      });
    });

    // 【補足】リプレイ（durationMs 無し）でもトークン数は累積するが、API 時間は進めない。
    // config を空オブジェクトにしているのは、usage_update 経路に到達しない（早期 return する）ことの裏付けでもある。
    it('accumulates tokens but not API time when no duration is provided (replay)', async () => {
      const cumulativeUsage = {
        promptTokens: 0,
        cachedTokens: 0,
        candidateTokens: 0,
        apiTimeMs: 0,
      };
      const ctx: SessionContext = {
        sessionId: 'test-session-id',
        config: {} as Config,
        sendUpdate: sendUpdateSpy,
        cumulativeUsage,
      };
      await new MessageEmitter(ctx).emitUsageMetadata({
        promptTokenCount: 100,
        candidatesTokenCount: 50,
        cachedContentTokenCount: 10,
      });

      expect(cumulativeUsage).toEqual({
        promptTokens: 100,
        cachedTokens: 10,
        candidateTokens: 50,
        apiTimeMs: 0,
      });
    });

    it('skips non-finite usage and durations so they do not poison the accumulator', async () => {
      const cumulativeUsage = {
        promptTokens: 5,
        cachedTokens: 1,
        candidateTokens: 2,
        apiTimeMs: 100,
      };
      const ctx: SessionContext = {
        sessionId: 'test-session-id',
        config: {} as Config,
        sendUpdate: sendUpdateSpy,
        cumulativeUsage,
      };
      // NaN survives `?? 0` (NaN ?? 0 === NaN); a non-finite duration or token
      // would otherwise make every later snapshot NaN forever.
      //
      // 日本語
      // NaN は `?? 0` をすり抜ける（NaN ?? 0 === NaN）。有限でない所要時間やトークン数を足すと、
      // 以後のスナップショットが永久に NaN になってしまう。
      await new MessageEmitter(ctx).emitUsageMetadata(
        {
          promptTokenCount: Number.NaN,
          candidatesTokenCount: 10,
          cachedContentTokenCount: Number.POSITIVE_INFINITY,
        },
        '',
        Number.NaN,
      );

      expect(cumulativeUsage).toEqual({
        promptTokens: 5, // NaN skipped （NaN は加算されない）
        cachedTokens: 1, // Infinity skipped （Infinity は加算されない）
        candidateTokens: 12, // 2 + 10 （有限値なので加算される）
        apiTimeMs: 100, // NaN duration skipped （NaN の所要時間は加算されない）
      });
    });
  });
});
