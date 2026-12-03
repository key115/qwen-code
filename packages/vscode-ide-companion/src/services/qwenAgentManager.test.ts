/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractSessionListItems,
  QwenAgentManager,
} from './qwenAgentManager.js';
import type {
  ModelInfo,
  RequestPermissionRequest,
} from '@agentclientprotocol/sdk';
import type { AskUserQuestionRequest } from '../types/acpTypes.js';

// 【補足】このファイルの役割: QwenAgentManager（qwenAgentManager.ts）のユニットテスト。
// QwenAgentManager は VS Code 拡張のチャット画面とエージェント（qwen CLI）を仲介する窓口クラスで、
// WebViewProvider.ts や webview/handlers/* から使われる。
// 本物の CLI プロセスは起動せず、private フィールドの connection を
// `manager as unknown as { connection: ... }` でテスト用オブジェクトに差し替えて検証する。
// （TypeScript の private はコンパイル時のチェックだけなので、キャストすれば実行時には触れる。
//  Java のリフレクションで private フィールドを書き換えるのに近い。）
// 検証対象は、セッション一覧応答の解釈、権限確認のフォールバック、プロンプト送信、
// モデル切り替え、新規セッション作成の競合、JSONL 履歴の変換、通知の転送、ページングなど。

// 【補足】vscode のダイアログ API をモック化する（Node.js 上では 'vscode' モジュールが存在しないため）。
vi.mock('vscode', () => ({
  window: {
    showInformationMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showErrorMessage: vi.fn(),
  },
}));

// 【補足】ACP の session/list 応答からセッション配列を取り出す関数の検証。
// 新形式（sessions フィールド）と旧形式（items フィールド）の両方に対応し、
// 想定外の形（null、文字列、配列でない値）でも例外を投げずに空配列を返すことを確認する。
// CLI のバージョン差で応答形式が変わっても、セッション一覧画面が壊れないようにするため。
describe('extractSessionListItems', () => {
  it('returns sessions array from the "sessions" field', () => {
    const items = extractSessionListItems({
      sessions: [{ sessionId: 'session-1' }],
    });
    expect(items).toEqual([{ sessionId: 'session-1' }]);
  });

  it('returns items array from the legacy "items" field', () => {
    const items = extractSessionListItems({
      items: [{ sessionId: 'session-2' }],
    });
    expect(items).toEqual([{ sessionId: 'session-2' }]);
  });

  it('prefers "sessions" over "items" when both are present', () => {
    const items = extractSessionListItems({
      sessions: [{ sessionId: 'from-sessions' }],
      items: [{ sessionId: 'from-items' }],
    });
    expect(items).toEqual([{ sessionId: 'from-sessions' }]);
  });

  it('returns empty array for null/undefined input', () => {
    expect(extractSessionListItems(null)).toEqual([]);
    expect(extractSessionListItems(undefined)).toEqual([]);
  });

  it('returns empty array for non-object input', () => {
    expect(extractSessionListItems('string')).toEqual([]);
    expect(extractSessionListItems(42)).toEqual([]);
  });

  it('returns empty array when neither field is an array', () => {
    expect(extractSessionListItems({ sessions: 'not-array' })).toEqual([]);
    expect(extractSessionListItems({ items: 123 })).toEqual([]);
    expect(extractSessionListItems({})).toEqual([]);
  });
});

// 【補足】エージェントがツール実行の許可（onPermissionRequest）やユーザーへの質問
// （onAskUserQuestion）を求めてきたとき、UI 側のコールバックがまだ登録されていなければ
// 'cancel' を返すことを確認する。返事をしないままだとエージェントが永久に待ち続け、
// 勝手に「許可」すると危険なコマンドが実行されかねないため、安全側の「キャンセル」にしている。
// （既定値は acpConnection.ts 側で `() => Promise.resolve({ optionId: 'cancel' })` と定義されている。）
describe('QwenAgentManager input fallbacks', () => {
  it('cancels when no input callbacks are registered', async () => {
    const manager = new QwenAgentManager();
    const connection = (
      manager as unknown as {
        connection: {
          onPermissionRequest: (
            request: RequestPermissionRequest,
          ) => Promise<{ optionId: string }>;
          onAskUserQuestion: (
            request: AskUserQuestionRequest,
          ) => Promise<{ optionId: string }>;
        };
      }
    ).connection;

    await expect(
      connection.onPermissionRequest({
        sessionId: 'session-1',
        options: [
          {
            optionId: 'proceed_once',
            name: 'Allow once',
            kind: 'allow_once',
          },
          {
            optionId: 'reject_once',
            name: 'Reject',
            kind: 'reject_once',
          },
        ],
        toolCall: {
          toolCallId: 'tool-call-1',
          title: 'Run command',
          kind: 'execute',
          status: 'pending',
        },
      }),
    ).resolves.toEqual({ optionId: 'cancel' });

    await expect(
      connection.onAskUserQuestion({
        sessionId: 'session-1',
        questions: [],
      }),
    ).resolves.toEqual({ optionId: 'cancel' });
  });
});

// 【補足】sendMessage() が、展開済みのコンテンツブロック（添付ファイルの中身など）とは別に、
// 入力欄にユーザーが実際に書いた文（options.submittedPrompt）を改変せず connection.sendPrompt() へ
// 渡すことを確認する（acpConnection.ts で `_meta['qwen.submittedPrompt']` として CLI へ送られる）。
// 【推測】両者を混同すると、添付内容中のキーワード（例: 'ultracode'）がユーザー自身の
// 宣言（composer declaration）と誤認されるおそれがあるため、別々に運んでいる。
describe('QwenAgentManager.sendMessage', () => {
  it('carries the composer declaration independently of expanded blocks', async () => {
    const manager = new QwenAgentManager();
    const sendPrompt = vi.fn().mockResolvedValue({});
    (
      manager as unknown as { connection: { sendPrompt: typeof sendPrompt } }
    ).connection = { sendPrompt };
    const blocks = [{ type: 'text' as const, text: 'attachment ultracode' }];
    const options = { submittedPrompt: 'inspect the file' };

    await manager.sendMessage(blocks, options);

    expect(sendPrompt).toHaveBeenCalledWith(blocks, options);
  });
});

// 【補足】UI でモデルを選んだとき、CLI の応答（setModel）には modelId しか無いが、
// onModelChanged リスナーには利用可能モデル一覧（baselineAvailableModels）から引いた
// 完全な情報（表示名・コンテキスト上限 contextLimit など）が渡ることを確認する。
// contextLimit はコンテキスト使用率の表示などに使われるため、欠けると UI 表示が不正確になる。
describe('QwenAgentManager.setModelFromUi', () => {
  it('emits the selected model metadata from the available models list', async () => {
    const manager = new QwenAgentManager();
    const onModelChanged = vi.fn();
    manager.onModelChanged(onModelChanged);

    const selectedModel: ModelInfo = {
      modelId: 'qwen3-coder-plus',
      name: 'Qwen3 Coder Plus',
      _meta: {
        contextLimit: 262144,
      },
    };

    (
      manager as unknown as {
        baselineAvailableModels: ModelInfo[];
      }
    ).baselineAvailableModels = [
      {
        modelId: 'qwen3-coder-base',
        name: 'Qwen3 Coder Base',
        _meta: {
          contextLimit: 131072,
        },
      },
      selectedModel,
    ];

    (
      manager as unknown as {
        connection: {
          setModel: (modelId: string) => Promise<{ modelId: string }>;
        };
      }
    ).connection = {
      setModel: vi.fn().mockResolvedValue({ modelId: selectedModel.modelId }),
    };

    await manager.setModelFromUi(selectedModel.modelId);

    expect(onModelChanged).toHaveBeenCalledWith(selectedModel);
  });
});

// 【補足】新規セッション作成の検証。createNewSession() は通常、既存のセッションや
// 作成中のセッション（sessionCreateInFlight）を再利用して二重作成を防ぐが、
// forceNew: true（「新しいチャット」ボタンなど）のときは必ず別のセッションを作る必要がある。
// `as never` は第 2 引数の型チェックを回避するためのテスト用キャスト。
describe('QwenAgentManager.createNewSession', () => {
  // 【補足】既に session-1 が有効でも、forceNew なら newSession() を呼んで session-2 を返す。
  it('creates a fresh ACP session when explicitly requested even if one is already active', async () => {
    const manager = new QwenAgentManager();
    const connection = {
      currentSessionId: 'session-1',
      newSession: vi.fn().mockImplementation(async () => {
        connection.currentSessionId = 'session-2';
        return { sessionId: 'session-2' };
      }),
      authenticate: vi.fn(),
    };

    (
      manager as unknown as {
        connection: typeof connection;
      }
    ).connection = connection;

    const newSessionId = await manager.createNewSession('/workspace', {
      forceNew: true,
    } as never);

    expect(connection.newSession).toHaveBeenCalledWith('/workspace');
    expect(newSessionId).toBe('session-2');
  });

  // 【補足】起動直後の初期セッション作成（bootstrap）がまだ完了していない最中に forceNew が来たケース。
  // 手順:
  //   1. 手動で resolve できる Promise を作り、作成中のセッション（sessionCreateInFlight）として仕込む
  //   2. forceNew で createNewSession() を呼ぶ → 作成中の処理を待つので、まだ newSession() は呼ばれない
  //   3. bootstrap を 'session-1' で完了させる
  //   4. その後で newSession() が 1 回だけ呼ばれ、session-1 とは別の session-2 が返る
  // 作成中の Promise をそのまま返してしまうと、「新しいチャット」が古いセッションを指すバグになる。
  it('creates a distinct fresh session after an in-flight bootstrap when forceNew is requested', async () => {
    const manager = new QwenAgentManager();
    const connection = {
      currentSessionId: null as string | null,
      newSession: vi.fn().mockImplementation(async () => {
        connection.currentSessionId = 'session-2';
        return { sessionId: 'session-2' };
      }),
      authenticate: vi.fn(),
    };

    let resolveBootstrap: ((value: string | null) => void) | undefined;
    const bootstrapSession = new Promise<string | null>((resolve) => {
      resolveBootstrap = (value) => {
        connection.currentSessionId = value;
        resolve(value);
      };
    });

    (
      manager as unknown as {
        connection: typeof connection;
        sessionCreateInFlight: Promise<string | null> | null;
      }
    ).connection = connection;
    (
      manager as unknown as {
        sessionCreateInFlight: Promise<string | null> | null;
      }
    ).sessionCreateInFlight = bootstrapSession;

    const newSessionPromise = manager.createNewSession('/workspace', {
      forceNew: true,
    } as never);

    expect(connection.newSession).not.toHaveBeenCalled();

    resolveBootstrap?.('session-1');

    await expect(newSessionPromise).resolves.toBe('session-2');
    expect(connection.newSession).toHaveBeenCalledTimes(1);
    expect(connection.newSession).toHaveBeenCalledWith('/workspace');
  });
});

// 【補足】getSessionMessages() は、ディスク上の会話履歴 JSONL を読んでチャット画面用の
// ChatMessage 配列へ変換する（ACP 経由で履歴を取れない場合などのフォールバック経路）。
// 各テストでは一時ファイルに JSONL を書き、getSessionList() を spyOn でそのファイルを返すようにする。
describe('QwenAgentManager.getSessionMessages', () => {
  // 【補足】it.each で 3 種類のライフサイクル系テレメトリ（request/tool/hook の開始・終了イベント）を
  // それぞれ検証する。これらは内部計測用で量も多いため履歴表示からは除外し、
  // 通常のメッセージとその他のテレメトリ（"System Event: other_event"）は残すことを確認する。
  // phase 'unknown' / v: 99 のような将来の版のイベントも除外対象になる。
  it.each(['request_lifecycle', 'tool_lifecycle', 'hook_lifecycle'])(
    'omits %s telemetry from JSONL chat history while retaining messages and other telemetry',
    async (eventName) => {
      const tempDir = mkdtempSync(join(tmpdir(), 'qwen-agent-manager-'));
      const filePath = join(tempDir, 'session.jsonl');
      const timestamp = '2026-10-10T00:00:00.000Z';
      const rows = [
        {
          type: 'user',
          message: { role: 'user', parts: [{ text: 'question' }] },
        },
        ...['started', 'ended', 'unknown'].map((phase) => ({
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: {
            uiEvent: {
              'event.name': eventName,
              v: phase === 'unknown' ? 99 : 1,
              phase,
            },
          },
        })),
        {
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'answer' }] },
        },
        {
          type: 'system',
          subtype: 'ui_telemetry',
          systemPayload: { uiEvent: { 'event.name': 'other_event' } },
        },
      ];
      writeFileSync(
        filePath,
        rows.map((row) => JSON.stringify({ ...row, timestamp })).join('\n') +
          '\n',
      );
      try {
        const manager = new QwenAgentManager();
        vi.spyOn(manager, 'getSessionList').mockResolvedValue([
          { id: 'session-1', sessionId: 'session-1', filePath },
        ]);
        const messages = await manager.getSessionMessages('session-1');
        expect(messages.map((message) => message.content)).toEqual([
          'question',
          'answer',
          'System Event: other_event',
        ]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  // 【補足】ユーザーメッセージは表示用テキスト（systemPayload.displayText = 入力した生の文字列）で
  // 表示され、UserPromptSubmit フックが注入したコンテキストは混ざらないことを確認する。
  // qwenSessionReader.test.ts / qwenTranscriptText.test.ts と同じ規則をこの経路でも保証する。
  it('projects UserPromptSubmit provenance while mapping JSONL history', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'qwen-agent-manager-'));
    const filePath = join(tempDir, 'session.jsonl');
    const timestamp = '2026-03-22T16:48:35.000Z';
    const taggedContext =
      '<qwen:user-prompt-submit-context>\nhook-only context\n</qwen:user-prompt-submit-context>';
    writeFileSync(
      filePath,
      `${JSON.stringify({
        sessionId: 'session-1',
        uuid: 'user-1',
        timestamp,
        type: 'user',
        message: {
          role: 'user',
          parts: [{ text: 'expanded model prompt' }, { text: taggedContext }],
        },
        systemPayload: {
          displayText: 'raw @file prompt',
          hookContext: 'hook-only context',
        },
      })}\n`,
    );

    try {
      const manager = new QwenAgentManager();
      vi.spyOn(manager, 'getSessionList').mockResolvedValue([
        {
          id: 'session-1',
          sessionId: 'session-1',
          filePath,
        },
      ]);

      const messages = await manager.getSessionMessages('session-1');

      expect(messages).toEqual([
        {
          role: 'user',
          content: 'raw @file prompt',
          timestamp: new Date(timestamp).getTime(),
        },
      ]);
      expect(messages[0]?.content).not.toContain('hook-only context');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】Code Mode（モデルが書いたコードの中から複数のツールを呼ぶ仕組み）では、
  // 外側の呼び出し（exec-1）の結果に加えて、内部の呼び出し結果（exec-1:code:1 など、
  // subtype: code_mode_tool_result）も記録される。内部の結果にはモデルが出した呼び出しが
  // 対応しないので表示から除外し、外側の結果だけを 1 行表示することを確認する。
  it('renders the outer tool result once and skips internal Code Mode results', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'qwen-agent-manager-'));
    const filePath = join(tempDir, 'session.jsonl');
    const timestamp = '2026-03-22T16:48:35.000Z';
    const rows = [
      {
        type: 'tool_result',
        subtype: 'code_mode_tool_result',
        toolCallResult: { callId: 'exec-1:code:1', status: 'success' },
      },
      {
        type: 'tool_result',
        subtype: 'code_mode_tool_result',
        toolCallResult: { callId: 'exec-1:code:2', status: 'success' },
      },
      {
        type: 'tool_result',
        toolCallResult: { callId: 'exec-1', status: 'success' },
      },
    ].map((row) => ({ sessionId: 'session-1', timestamp, ...row }));
    writeFileSync(
      filePath,
      `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`,
    );

    try {
      const manager = new QwenAgentManager();
      vi.spyOn(manager, 'getSessionList').mockResolvedValue([
        {
          id: 'session-1',
          sessionId: 'session-1',
          filePath,
        },
      ]);

      const messages = await manager.getSessionMessages('session-1');

      expect(messages).toEqual([
        {
          role: 'assistant',
          content: 'Tool Result (exec-1): success',
          timestamp: new Date(timestamp).getTime(),
        },
      ]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

// 【補足】CLI からの session/update 通知（ストリーミング中の応答チャンクなど）を、
// onTranscriptUpdate リスナーへ加工せずそのまま転送することの検証。
// このリスナーは WebShell のタイムライン表示が使うもので、生の通知が必要になる。
describe('QwenAgentManager session-update transcript forwarding', () => {
  // 【補足】manager の内部で connection に登録された onSessionUpdate ハンドラーを直接呼び出し、
  // CLI から通知が届いた状況を再現するヘルパー。
  function fireSessionUpdate(
    manager: QwenAgentManager,
    notification: Record<string, unknown>,
  ): void {
    const connection = (
      manager as unknown as {
        connection: { onSessionUpdate?: (data: never) => void };
      }
    ).connection;
    connection.onSessionUpdate?.(notification as never);
  }

  it('forwards live session updates verbatim to onTranscriptUpdate', () => {
    const manager = new QwenAgentManager();
    const onTranscriptUpdate = vi.fn();
    manager.onTranscriptUpdate(onTranscriptUpdate);

    const notification = {
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'live chunk' },
      },
    };
    fireSessionUpdate(manager, notification);

    expect(onTranscriptUpdate).toHaveBeenCalledWith(notification);
  });

  // 【補足】過去セッションの復元中（rehydratingSessionId が設定されている間）は、CLI が履歴を
  // 通知として再生してくる。その場合も、生の通知が onTranscriptUpdate に届くことを確認する。
  it('forwards rehydrating session updates verbatim to onTranscriptUpdate', () => {
    const manager = new QwenAgentManager();
    const onTranscriptUpdate = vi.fn();
    manager.onTranscriptUpdate(onTranscriptUpdate);
    (
      manager as unknown as { rehydratingSessionId: string | null }
    ).rehydratingSessionId = 'session-1';

    const notification = {
      sessionId: 'session-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'rehydrated chunk' },
      },
    };
    fireSessionUpdate(manager, notification);

    // Rehydration additionally maps chunks onto discrete onMessage calls,
    // but the raw notification must still reach the transcript feed
    // unchanged so the WebShell timeline sees history replay frames.
    //
    // 日本語
    // 復元（rehydration）中は、チャンクを個別の onMessage 呼び出しに変換する処理も追加で行われる。
    // しかし生の通知もそのまま transcript フィードへ届けなければならない。
    // そうしないと WebShell のタイムラインが履歴再生のフレームを受け取れない。
    expect(onTranscriptUpdate).toHaveBeenCalledWith(notification);
  });
});

// 【補足】セッション一覧のページング（カーソル方式）の検証。デーモンが返すカーソルは
// "<更新時刻ミリ秒>|<ファイル名>" のような複合文字列になり得る。これを Number() で変換すると
// NaN になり「次のページなし」と誤判定されるため、文字列のまま保持して hasMore=true とし、
// 次の要求でそのまま listSessions() に渡せることを確認する。
describe('QwenAgentManager.getSessionListPaged', () => {
  it('keeps a composite nextCursor so page 2 stays reachable', async () => {
    const manager = new QwenAgentManager();
    const listSessions = vi.fn().mockResolvedValue({
      items: [{ sessionId: 'session-1' }],
      nextCursor: '1700000000000|session-1.jsonl',
    });
    (
      manager as unknown as {
        connection: { listSessions: typeof listSessions };
      }
    ).connection = { listSessions };

    const page = await manager.getSessionListPaged({ size: 1 });

    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe('1700000000000|session-1.jsonl');

    await manager.getSessionListPaged({ size: 1, cursor: page.nextCursor });

    expect(listSessions).toHaveBeenLastCalledWith({
      size: 1,
      cursor: '1700000000000|session-1.jsonl',
    });
  });
});
