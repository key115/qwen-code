/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QwenSessionUpdateHandler } from './qwenSessionUpdateHandler.js';
import type { SessionNotification } from '@agentclientprotocol/sdk';
import type { ApprovalModeValue } from '../types/approvalModeValueTypes.js';
import type { QwenAgentCallbacks } from '../types/chatTypes.js';

// 【補足】このファイルの役割: QwenSessionUpdateHandler（qwenSessionUpdateHandler.ts）のユニットテスト。
// CLI は ACP の session/update 通知で、応答テキストの断片（agent_message_chunk）、ツール呼び出し
// （tool_call / tool_call_update）、計画（plan）、承認モード変更（current_mode_update）、
// 使えるスラッシュコマンド一覧（available_commands_update）などを逐次送ってくる。
// QwenSessionUpdateHandler はこれを sessionUpdate の種類ごとに振り分け、チャット画面用の
// コールバック（QwenAgentCallbacks: onStreamChunk, onToolCall, onPlan など）を呼ぶ。
// qwenAgentManager.ts が生成して通知を渡している。
// ここではコールバックをすべて vi.fn() にして、「どの通知でどのコールバックが、どんな引数で
// 呼ばれるか（呼ばれないか）」を検証する。

describe('QwenSessionUpdateHandler', () => {
  let handler: QwenSessionUpdateHandler;
  let mockCallbacks: QwenAgentCallbacks;

  // 【補足】毎回、全コールバックを新しいモック関数にしてハンドラーを作り直す。
  beforeEach(() => {
    mockCallbacks = {
      onStreamChunk: vi.fn(),
      onThoughtChunk: vi.fn(),
      onToolCall: vi.fn(),
      onPlan: vi.fn(),
      onMessage: vi.fn(),
      onModeChanged: vi.fn(),
      onModelChanged: vi.fn(),
      onUsageUpdate: vi.fn(),
      onAvailableCommands: vi.fn(),
    };
    handler = new QwenSessionUpdateHandler(mockCallbacks);
  });

  // 【補足】実行ライフサイクル（executionLifecycle: 応答の開始・終了などを示す内部メタデータ）だけを
  // 運ぶ空テキストのチャンクは、UI に何も反映しないことを確認する。これを処理すると
  // 空のトークン使用量更新や空メッセージが表示されてしまう。将来の版（v: 99）の未知フェーズも同様に無視する。
  it.each(['started', 'ended', 'unknown'])(
    'ignores lifecycle-only %s metadata without empty usage updates',
    (phase) => {
      handler.handleSessionUpdate({
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            executionLifecycle: { v: phase === 'unknown' ? 99 : 1, phase },
          },
        },
      } as unknown as SessionNotification);
      expect(mockCallbacks.onUsageUpdate).not.toHaveBeenCalled();
      expect(mockCallbacks.onStreamChunk).not.toHaveBeenCalled();
      expect(mockCallbacks.onMessage).not.toHaveBeenCalled();
    },
  );

  // 【補足】ツールのライフサイクル（toolLifecycle）メタデータだけを持つ tool_call_update も、
  // どのコールバックも呼ばないことを確認する（Object.values で全コールバックを一括チェック）。
  // 状態やタイトルを持たない更新を onToolCall に流すと、ツール表示が空の内容で上書きされかねない。
  it.each(['started', 'ended', 'unknown'])(
    'ignores metadata-only tool lifecycle %s without callbacks',
    (phase) => {
      handler.handleSessionUpdate({
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call',
          _meta: {
            toolLifecycle: {
              v: phase === 'unknown' ? 99 : 1,
              phase,
              kind: 'tool',
            },
          },
        },
      } as unknown as SessionNotification);
      for (const callback of Object.values(mockCallbacks)) {
        expect(callback).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】上の「無視する」テストとの対比。通常のテキストはストリームに流し、
  // 所要時間（durationMs）だけのメタデータは、0 であっても使用量更新として通知する
  // （0 を「値なし」と誤判定しないことの確認）。
  it('preserves normal text and duration-only usage metadata', () => {
    handler.handleSessionUpdate({
      sessionId: 'test-session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'answer' },
        _meta: { durationMs: 0 },
      },
    } as SessionNotification);
    expect(mockCallbacks.onStreamChunk).toHaveBeenCalledWith('answer');
    expect(mockCallbacks.onUsageUpdate).toHaveBeenCalledWith({
      usage: undefined,
      durationMs: 0,
    });
  });

  // 【補足】Stop フック（エージェントの停止時に実行されるユーザー定義フック）が停止理由を返した場合、
  // その理由（stopReason）はアシスタントの応答ストリームに混ぜず、独立したメッセージ（onMessage）として
  // source: 'stop_hook_notice' 付きで表示することを確認する。
  // qwenDiscreteMessage: true は「ストリームの断片ではなく単独のメッセージとして扱え」という印。
  it('delivers a Stop hook reason separately from the assistant stream', () => {
    handler.handleSessionUpdate({
      sessionId: 'test-session',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          source: 'stop_hook_notice',
          qwenDiscreteMessage: true,
          stopReason: 'Build is red.',
        },
      },
    });

    expect(mockCallbacks.onMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'Build is red.',
        source: 'stop_hook_notice',
        sessionId: 'test-session',
      }),
    );
    expect(mockCallbacks.onStreamChunk).not.toHaveBeenCalled();
  });

  // 【補足】承認モード（default / auto-edit / yolo など、ツール実行時に確認を求めるかどうか）の
  // 変更通知が onModeChanged に渡ることを確認する。UI のモード表示の更新に使われる。
  describe('current_mode_update handling', () => {
    it('calls onModeChanged callback with mode id', () => {
      const modeUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId: 'auto-edit' as ApprovalModeValue,
        },
      } as SessionNotification;

      handler.handleSessionUpdate(modeUpdate);

      expect(mockCallbacks.onModeChanged).toHaveBeenCalledWith('auto-edit');
    });
  });

  // 【補足】アシスタント応答の断片（agent_message_chunk）の処理。通常はストリーミング表示用に
  // onStreamChunk へ流すが、メタデータによっては単独メッセージ化や使用量更新も行う。
  describe('agent_message_chunk handling', () => {
    it('calls onStreamChunk callback with text content', () => {
      const messageUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Hello, world!',
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      expect(mockCallbacks.onStreamChunk).toHaveBeenCalledWith('Hello, world!');
    });

    // 【補足】バックグラウンドエージェントの完了通知は、進行中の応答ストリームに連結されると
    // 文章が混ざってしまう。そのため onStreamChunk ではなく onMessage で独立した
    // アシスタントメッセージ（timestamp・source・sessionId 付き）として渡すことを確認する。
    it('routes background notification chunks as discrete assistant messages', () => {
      const messageUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Background agent "worker" completed.',
          },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            timestamp: 1234,
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      expect(mockCallbacks.onMessage).toHaveBeenCalledWith({
        role: 'assistant',
        content: 'Background agent "worker" completed.',
        timestamp: 1234,
        source: 'background_notification',
        sessionId: 'test-session',
      });
      expect(mockCallbacks.onStreamChunk).not.toHaveBeenCalled();
    });

    // 【補足】単独メッセージには通知元のセッション ID を付ける。ユーザーが別の会話に切り替えた後で
    // 通知が届いても、受け取り側が正しい会話に表示できるようにするため。
    it('forwards the originating sessionId on discrete messages so the receiver can attribute notifications to the owning conversation', () => {
      const messageUpdate: SessionNotification = {
        sessionId: 'session-A',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Task done.' },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            timestamp: 5000,
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      expect(mockCallbacks.onMessage).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-A' }),
      );
    });

    it('omits sessionId on the emitted message when the notification has no sessionId', () => {
      const messageUpdate: SessionNotification = {
        // Cast: SessionNotification.sessionId is required by the SDK type but
        // we want to verify defensive handling if a malformed update arrives.
        // （キャストしている理由: SDK の型では SessionNotification.sessionId は必須だが、
        //   不正な形の通知が届いた場合の防御的な処理を検証したいため。）
        // 【補足】この場合は sessionId: undefined を付けるのではなく、プロパティ自体を持たないことを確認する。
        sessionId: undefined as unknown as string,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'No session id.' },
          _meta: {
            source: 'background_notification',
            qwenDiscreteMessage: true,
            timestamp: 7000,
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      const onMessage = vi.mocked(mockCallbacks.onMessage!);
      const call = onMessage.mock.calls[0]?.[0];
      expect(call).toBeDefined();
      expect(call).not.toHaveProperty('sessionId');
    });

    // 【補足】トークン使用量の正規化。旧来の名前（promptTokens / completionTokens）で届いた値を、
    // SDK の名前（inputTokens / outputTokens）と旧名の両方のフィールドに詰めて onUsageUpdate へ渡す。
    // UI 側がどちらの名前を参照しても値が取れるようにするため（コンテキスト使用量の表示などに使う）。
    it('emits usage metadata when present', () => {
      const messageUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Response',
          },
          _meta: {
            usage: {
              promptTokens: 100,
              completionTokens: 50,
              totalTokens: 150,
            },
            durationMs: 1234,
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      expect(mockCallbacks.onUsageUpdate).toHaveBeenCalledWith({
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          thoughtTokens: undefined,
          totalTokens: 150,
          cachedReadTokens: undefined,
          cachedWriteTokens: undefined,
          promptTokens: 100,
          completionTokens: 50,
          thoughtsTokens: undefined,
          cachedTokens: undefined,
        },
        durationMs: 1234,
      });
    });

    // 【補足】逆方向の確認。SDK の名前（inputTokens / thoughtTokens / cachedReadTokens など）で
    // 届いた値も、旧名（promptTokens / thoughtsTokens / cachedTokens など）へ写される。
    // `as never` は SDK の usage 型定義と合わないテストデータを型チェックに通すためのキャスト。
    it('maps SDK usage field names to both SDK and legacy fields', () => {
      const messageUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Response',
          },
          _meta: {
            usage: {
              inputTokens: 200,
              outputTokens: 80,
              thoughtTokens: 30,
              totalTokens: 310,
              cachedReadTokens: 10,
            } as never,
            durationMs: 500,
          },
        },
      };

      handler.handleSessionUpdate(messageUpdate);

      expect(mockCallbacks.onUsageUpdate).toHaveBeenCalledWith({
        usage: {
          inputTokens: 200,
          outputTokens: 80,
          thoughtTokens: 30,
          totalTokens: 310,
          cachedReadTokens: 10,
          cachedWriteTokens: undefined,
          promptTokens: 200,
          completionTokens: 80,
          thoughtsTokens: 30,
          cachedTokens: 10,
        },
        durationMs: 500,
      });
    });
  });

  // 【補足】ツール呼び出し通知の処理。tool_call（新規）と tool_call_update（状態更新）は
  // どちらも onToolCall に、ID・種類・タイトル・状態・入出力などをまとめたオブジェクトで渡される。
  // 存在しないフィールドは undefined のまま渡る（toHaveBeenCalledWith は完全一致で比較）。
  describe('tool_call handling', () => {
    it('calls onToolCall callback with tool call data', () => {
      const toolCallUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-123',
          kind: 'read',
          title: 'Read file',
          status: 'pending',
          rawInput: { path: '/test/file.ts' },
        },
      };

      handler.handleSessionUpdate(toolCallUpdate);

      expect(mockCallbacks.onToolCall).toHaveBeenCalledWith({
        toolCallId: 'call-123',
        kind: 'read',
        title: 'Read file',
        status: 'pending',
        rawInput: { path: '/test/file.ts' },
        content: undefined,
        locations: undefined,
      });
    });

    // 【補足】サブエージェント（Explore など）を起動するツールでは、rawOutput に実行状況
    // （type: 'task_execution'、子ツール呼び出しの一覧など）が構造化データで入る。
    // UI がサブエージェントの進捗を表示できるよう、rawOutput を加工せずに転送することを確認する。
    it('forwards rawOutput for structured agent execution updates', () => {
      const rawOutput = {
        type: 'task_execution',
        subagentName: 'Explore',
        taskDescription: 'Explore auth logic',
        taskPrompt: 'Inspect auth flow implementation',
        status: 'running',
        toolCalls: [
          {
            callId: 'child-1',
            name: 'read',
            status: 'executing',
          },
        ],
      };

      const toolCallUpdate = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call-agent',
          kind: 'other',
          title: 'Launch agent',
          status: 'in_progress',
          rawOutput,
        },
      } as SessionNotification;

      handler.handleSessionUpdate(toolCallUpdate);

      expect(mockCallbacks.onToolCall).toHaveBeenCalledWith({
        toolCallId: 'call-agent',
        kind: 'other',
        title: 'Launch agent',
        status: 'in_progress',
        rawInput: undefined,
        rawOutput,
        content: undefined,
        locations: undefined,
      });
    });
  });

  // 【補足】エージェントの作業計画（TODO リストのような plan 通知）の処理。
  describe('plan handling', () => {
    it('calls onPlan callback with plan entries', () => {
      const planUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: 'Step 1', priority: 'high', status: 'pending' },
            { content: 'Step 2', priority: 'medium', status: 'pending' },
          ],
        },
      };

      handler.handleSessionUpdate(planUpdate);

      expect(mockCallbacks.onPlan).toHaveBeenCalledWith([
        { content: 'Step 1', priority: 'high', status: 'pending' },
        { content: 'Step 2', priority: 'medium', status: 'pending' },
      ]);
    });

    // 【補足】onPlan が未登録の利用者でも計画が見えるよう、テキスト化してストリームに流す（フォールバック）。
    // `handlerWithStream['callbacks']` はブラケット記法で private フィールドを参照している
    // （TypeScript はブラケット記法での private アクセスを許可する）。
    it('falls back to stream chunk when onPlan is not set', () => {
      const handlerWithStream = new QwenSessionUpdateHandler({
        onStreamChunk: vi.fn(),
      });

      const planUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'plan',
          entries: [{ content: 'Task 1', priority: 'high', status: 'pending' }],
        },
      };

      handlerWithStream.handleSessionUpdate(planUpdate);

      expect(handlerWithStream['callbacks'].onStreamChunk).toHaveBeenCalled();
    });
  });

  // 【補足】CLI が使えるスラッシュコマンドの一覧（/compress, /init など）を通知してきたとき、
  // onAvailableCommands に渡すことを確認する。チャット入力欄の「/」補完候補に使われる。
  describe('available_commands_update handling', () => {
    it('calls onAvailableCommands callback with commands', () => {
      const commandsUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            {
              name: 'compress',
              description: 'Compress the context',
              input: null,
            },
            {
              name: 'init',
              description: 'Initialize the project',
              input: null,
            },
            {
              name: 'summary',
              description: 'Generate project summary',
              input: null,
            },
          ],
        },
      } as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(mockCallbacks.onAvailableCommands).toHaveBeenCalledWith([
        { name: 'compress', description: 'Compress the context', input: null },
        { name: 'init', description: 'Initialize the project', input: null },
        {
          name: 'summary',
          description: 'Generate project summary',
          input: null,
        },
      ]);
    });

    // 【補足】引数の入力ヒント（input.hint）付きのコマンドも、そのまま渡すことを確認する。
    it('handles commands with input hint', () => {
      const commandsUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            {
              name: 'search',
              description: 'Search for files',
              input: { hint: 'Enter search query' },
            },
          ],
        },
      } as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(mockCallbacks.onAvailableCommands).toHaveBeenCalledWith([
        {
          name: 'search',
          description: 'Search for files',
          input: { hint: 'Enter search query' },
        },
      ]);
    });

    it('does not call callback when onAvailableCommands is not set', () => {
      const handlerWithoutCallback = new QwenSessionUpdateHandler({});

      const commandsUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'compress', description: 'Compress', input: null },
          ],
        },
      } as SessionNotification;

      // Should not throw
      // （例外を投げないこと。コールバックは任意項目なので、未登録なら何もしない）
      expect(() =>
        handlerWithoutCallback.handleSessionUpdate(commandsUpdate),
      ).not.toThrow();
    });

    // 【補足】空の一覧も「コマンドなし」として通知する（前の一覧を UI からクリアするため）。
    it('handles empty commands list', () => {
      const commandsUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
        },
      } as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(mockCallbacks.onAvailableCommands).toHaveBeenCalledWith([]);
    });
  });

  // 【補足】利用可能なスキル（Skills: 再利用可能な手順書パッケージ）の一覧は、専用の通知ではなく
  // available_commands_update の _meta.availableSkills に相乗りして届く。
  describe('available skills handling', () => {
    it('reads available skills from available_commands_update metadata', () => {
      mockCallbacks.onAvailableSkills = vi.fn();

      const commandsUpdate = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
          _meta: {
            availableSkills: ['code-review-expert', 'verification-pack'],
          },
        },
      } as unknown as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(mockCallbacks.onAvailableSkills).toHaveBeenCalledWith([
        'code-review-expert',
        'verification-pack',
      ]);
    });

    // 【補足】メタデータが無ければ空配列を渡し、以前のスキル一覧が UI に残らないようにする。
    it('clears available skills when metadata is absent', () => {
      mockCallbacks.onAvailableSkills = vi.fn();

      const commandsUpdate = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [],
        },
      } as unknown as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(mockCallbacks.onAvailableSkills).toHaveBeenCalledWith([]);
    });
  });

  // 【補足】updateCallbacks() でコールバック一式を差し替えた後は、新しいコールバックだけが呼ばれ、
  // 古いものは呼ばれないことを確認する。【推測】Webview の作り直しなどで通知先が変わる場面を想定している。
  describe('updateCallbacks', () => {
    it('updates mode callback and uses new one', () => {
      const newOnModeChanged = vi.fn();
      handler.updateCallbacks({
        ...mockCallbacks,
        onModeChanged: newOnModeChanged,
      });

      const modeUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId: 'yolo' as ApprovalModeValue,
        },
      } as SessionNotification;

      handler.handleSessionUpdate(modeUpdate);

      expect(newOnModeChanged).toHaveBeenCalled();
      expect(mockCallbacks.onModeChanged).not.toHaveBeenCalled();
    });

    it('updates onAvailableCommands callback', () => {
      const newOnAvailableCommands = vi.fn();
      handler.updateCallbacks({
        ...mockCallbacks,
        onAvailableCommands: newOnAvailableCommands,
      });

      const commandsUpdate: SessionNotification = {
        sessionId: 'test-session',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'test', description: 'Test command', input: null },
          ],
        },
      } as SessionNotification;

      handler.handleSessionUpdate(commandsUpdate);

      expect(newOnAvailableCommands).toHaveBeenCalled();
      expect(mockCallbacks.onAvailableCommands).not.toHaveBeenCalled();
    });
  });
});
