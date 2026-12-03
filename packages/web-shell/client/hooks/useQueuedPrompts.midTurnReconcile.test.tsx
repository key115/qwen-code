// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useQueuedPrompts()（./useQueuedPrompts.ts）のうち、デーモン（daemon）が
// `session_mid_turn_message_query` 等を広告している場合の「照合（reconciliation）」挙動を検証する巨大なテスト群。
// エージェントのターン実行中に入力されたメッセージは「途中挿入（mid-turn message）」としてデーモンへ送られ、
// 拒否・ターン終了・再接続・他クライアントの操作・削除の競合などが起きても、
// (a) メッセージが二重に表示/送信されない、(b) 黙って消えない、(c) ユーザーが取り消したものは実行されない、
// ことを確かめる。実際のデーモンは使わず、vi.hoisted() で作った sdkMock と vi.mock() で SDK を差し替える。
// テスト中に頻出する用語（実装 useQueuedPrompts.ts の変数名・コメントと対応）:
// - 受理（admission）: enqueueMidTurnMessage / submitPrompt の POST をデーモンが受け付けること。
//   onAdmissionStarted は「リクエストが送出された」ことだけを意味し、受理の保証ではない。
// - アイドル時フォールバック（idle fallback）/ 再送信（resubmission）: 途中挿入が reason 'session_idle'
//   （もうターンが終わっている）で拒否されたとき、通常のプロンプトとして submitPrompt で送り直すこと。
// - スナップショット（snapshot）: getPendingPrompts / getMidTurnMessages の応答。デーモンが保持する
//   キューの状態（queued / running など）。確認用スナップショット（confirmation snapshot）は再送信直後の確認 GET。
// - 紐付け（bind）: ローカルのキュー行とデーモンのプロンプト ID（serverPromptId）を対応付けること。未紐付け = unbound。
// - エコー（echo）: 送ったメッセージを store.appendLocalUserMessage でトランスクリプト（会話表示）へ追記すること。
// - started イベント: デーモンが pending_prompt_started 等のイベントでプロンプト開始を通知すること
//   （テストでは sdkMock.publishPendingEvents で発火させる）。turn_complete / turn_error 等は決着（settle）。
// - 保留（park）: どの行のものか確定できない開始イベントを記録しておき、後で送信処理本体や決着時に消費すること。
// - 退避ペイロード（stash）: 送信処理本体（submit body）がデーモンの ID をキーに保持する本文・画像等。
// - クリア（clear）/ 遅延クリア（deferred clear）: ユーザーがキュー行を取り消すこと。確証が得られるまで
//   removePendingPrompt（DELETE）を保留するのが遅延クリア。
// - 実体化（materialize）: スナップショットにだけ存在するプロンプトからローカル行を生成すること。
//   要約のみ（summary-only）行は画像等を再現できず、編集できない行。
// - 双子（twin）: 本文・画像が完全に同じ別メッセージ。表示上区別できないため誤紐付けの原因になる。
// - 送信中（in-flight / flight）: 応答待ちのリクエスト。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useQueuedPrompts,
  type UseQueuedPromptsResult,
} from './useQueuedPrompts';
import type { DaemonStreamingState } from '@qwen-code/web-shell/daemon-react-sdk';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { getTranslator } from '../i18n';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】vi.hoisted() はこのコードを import より前（vi.mock の工場関数より前）に実行させる。
// vi.mock() の工場関数はモジュール読み込み時に動くため、そこから参照する値はこの方法で用意する必要がある。
// sdkMock は各テストが挙動を差し替える「偽のデーモン」:
// - actions: useQueuedPrompts に sessionActions として渡す SDK アクション（POST/GET/DELETE に相当）。
// - injectedBatches / consumeInjected: useDaemonMidTurnInjected()（途中挿入が注入されたバッチ）の偽物。
// - pendingEvents / publishPendingEvents: 保留プロンプトのイベント（started / completed 等）を発行し購読者へ通知する。
// - ownerVersion: セッション所有者ガードの世代番号。テストで増やすと「所有者が変わった」状態を再現できる。
const sdkMock = vi.hoisted(() => {
  const pendingEventListeners = new Set<() => void>();
  const mock = {
    actions: {
      uploadAttachment: vi.fn(),
      removeAttachment: vi.fn(),
      enqueueMidTurnMessage: vi.fn(),
      getMidTurnMessages: vi.fn(),
      submitPrompt: vi.fn(),
      removePendingPrompt: vi.fn(),
      getPendingPrompts: vi.fn(),
      removeMidTurnMessage: vi.fn(),
      sendMidTurnMessagesNow: vi.fn(),
    },
    injectedBatches: [] as Array<{
      sessionId: string;
      messages: readonly string[];
      messageIds?: readonly string[];
      originatorClientId?: string;
    }>,
    consumeInjected: vi.fn(),
    pendingEvents: [] as Array<Record<string, unknown>>,
    ownerVersion: 0,
    pendingEventListeners,
    publishPendingEvents: (events: Array<Record<string, unknown>>) => {
      mock.pendingEvents = events;
      for (const listener of [...pendingEventListeners]) listener();
    },
  };
  return mock;
});

// 【補足】daemon-react-sdk の本物を読み込み（vi.importActual）、フックとイベント購読 API だけを sdkMock に
// 差し替える。Java でいうと、本物のクラスを部分的にスタブ化する spy に近い。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/web-shell/daemon-react-sdk')
  >('@qwen-code/web-shell/daemon-react-sdk');
  // useSyncExternalStore needs reference-stable snapshots; a fresh [] per
  // call loops the store into "Maximum update depth exceeded". The mutable
  // sdkMock arrays are only swapped wholesale, so their identity is stable
  // between publishes.
  //
  // 日本語
  // useSyncExternalStore（外部ストアを購読する React フック）は、参照が安定したスナップショットを必要とする。
  // 呼び出しごとに新しい [] を返すと、ストアが無限ループして "Maximum update depth exceeded" になる。
  // sdkMock の可変配列は丸ごと差し替えるだけなので、publish の間は同一性（identity）が保たれる。
  return {
    ...actual,
    useDaemonMidTurnInjected: () => ({
      batches: sdkMock.injectedBatches,
      consume: sdkMock.consumeInjected,
    }),
    // 【補足】capture() は呼んだ時点の ownerVersion を記録し、isCurrent() で「まだ同じ所有者か」を返す。
    // 実装側は非同期処理の後でこれを確認し、セッション切り替え後の古い結果を捨てる。
    useDaemonSessionOwnerGuard: () => ({
      capture: () => {
        const version = sdkMock.ownerVersion;
        return { isCurrent: () => sdkMock.ownerVersion === version };
      },
    }),
    subscribePendingPromptEvents: (listener: () => void) => {
      sdkMock.pendingEventListeners.add(listener);
      return () => {
        sdkMock.pendingEventListeners.delete(listener);
      };
    },
    getPendingPromptEvents: () => sdkMock.pendingEvents,
    subscribePendingPromptVersion: () => () => {},
    getPendingPromptVersion: () => 0,
    // 【補足】処理済みイベントを取り除いた新しい配列で丸ごと差し替える（上記の同一性の約束を守るため）。
    consumePendingPromptEvents: (handled: readonly unknown[]) => {
      if (handled.length === 0) return;
      const handledSet = new Set(handled);
      const next = sdkMock.pendingEvents.filter(
        (event) => !handledSet.has(event),
      );
      if (next.length === sdkMock.pendingEvents.length) return;
      sdkMock.publishPendingEvents(next);
    },
  };
});

// 【補足】テスト共通の定数。CLIENT_ID は「このブラウザ（自クライアント）」の ID で、スナップショットの
// originatorClientId と比べて自分が送ったプロンプトかを判定するのに使われる。
// denySetup は '/auth' だけを拒否する送信ポリシー（getPromptDispatchError）の例。
const CLIENT_ID = 'client-self';
const denySetup = (text: string) =>
  text.trim() === '/auth' ? 'Model setup disabled' : undefined;

// 【補足】外から resolve できる Promise を作るヘルパー。デーモンの応答を「保留」しておき、
// テストの好きなタイミングで解決させて競合（race）を再現するために使う。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// 【補足】createHarness().render() に渡すオプション。省略時の既定値は TestComponent 内の `??` で決まる
// （接続中・応答中・全機能対応・セッション 'session-a'）。
interface HarnessOptions {
  getPromptDispatchError?: (text: string) => string | undefined;
  connected?: boolean;
  writeBlocked?: boolean;
  sessionId?: string;
  workspaceCwd?: string;
  clientId?: string;
  canMutateMidTurn?: boolean;
  canQueryMidTurn?: boolean;
  canQueryPendingPrompts?: boolean;
  canInjectMidTurnMedia?: boolean;
  streamingState?: DaemonStreamingState;
  sessionHasActivePrompt?: boolean;
  holdQueuedPromptsLocally?: boolean;
}

// 【補足】useQueuedPrompts を実際の React（react-dom/client の createRoot）で描画するテスト用ハーネス。
// @testing-library を使わず、TestComponent が毎回の描画でフックの戻り値を latest に保存する。
// 戻り値: render（props を変えて再描画）、dispose（アンマウント）、result（最新のフック戻り値）、
// 各種モック（editor = 入力欄、store = トランスクリプト、reportError = エラー通知）。
function createHarness(language?: 'en' | 'zh-CN') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  let latest: UseQueuedPromptsResult | undefined;

  // Stable identities: inline objects would change every render, rebuilding
  // the hook's callbacks and re-firing its effects on each commit.
  //
  // 日本語
  // 安定した同一性: インラインのオブジェクトにすると描画のたびに変わり、フックのコールバックが作り直され、
  // コミットのたびに effect が再実行されてしまう。
  const stableStore = {
    appendLocalUserMessage: vi.fn(),
    dispatch: vi.fn(),
  };
  const stableEditor = {
    getText: vi.fn(() => ''),
    setText: vi.fn(),
    restoreImages: vi.fn(),
    restoreFiles: vi.fn(),
    restoreInputAnnotations: vi.fn(),
    focus: vi.fn(),
  };
  const stableEditorRef = { current: stableEditor } as never;
  const stableT = (
    language ? getTranslator(language) : (key: string) => key
  ) as never;
  const stableReportError = vi.fn();
  const stableWorkspaceFileActions = {
    stat: vi.fn(async () => ({
      type: 'file',
      sizeBytes: 5,
      modifiedMs: 1,
    })),
    readFileBytes: vi.fn(async (path: string) => ({
      kind: 'file_bytes',
      path,
      offset: 0,
      sizeBytes: 5,
      returnedBytes: 5,
      truncated: false,
      contentBase64: btoa('hello'),
    })),
  };

  function TestComponent(opts: HarnessOptions) {
    latest = useQueuedPrompts({
      connected: opts.connected ?? true,
      getPromptDispatchError: opts.getPromptDispatchError,
      writeBlocked: opts.writeBlocked ?? false,
      sessionId: opts.sessionId ?? 'session-a',
      workspaceCwd: opts.workspaceCwd ?? '/workspace',
      clientId: opts.clientId ?? CLIENT_ID,
      canMutateMidTurn: opts.canMutateMidTurn ?? true,
      canQueryMidTurn: opts.canQueryMidTurn ?? true,
      canQueryPendingPrompts: opts.canQueryPendingPrompts ?? true,
      canInjectMidTurnMedia: opts.canInjectMidTurnMedia ?? true,
      workspaceFileActions: stableWorkspaceFileActions as never,
      streamingState: opts.streamingState ?? 'responding',
      sessionHasActivePrompt: opts.sessionHasActivePrompt ?? false,
      holdQueuedPromptsLocally: opts.holdQueuedPromptsLocally ?? false,
      sessionActions: sdkMock.actions as never,
      store: stableStore as never,
      editorRef: stableEditorRef,
      reportError: stableReportError,
      t: stableT,
    });
    return null;
  }

  // 【補足】act() は React の更新を確定させるテスト用 API。描画後にマイクロタスクを 2 回進めて、
  // effect が起動した非同期処理（スナップショット取得など）の後続を反映させる。
  const render = async (opts: HarnessOptions) => {
    await act(async () => {
      root.render(<TestComponent {...opts} />);
    });
    // Flush the async reconciliation microtasks chained off the effects.
    // effect から連鎖する非同期の照合処理（マイクロタスク）を流し切る。
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
  };

  const dispose = async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  };

  return {
    render,
    dispose,
    result: () => {
      if (!latest) throw new Error('harness not rendered');
      return latest;
    },
    editor: stableEditor,
    store: stableStore,
    reportError: stableReportError,
    workspaceFileActions: stableWorkspaceFileActions,
  };
}

// 【補足】全テストを 1 つの describe にまとめている。各 it は createHarness() で描画し、finally で dispose() する。
describe('useQueuedPrompts mid-turn reconciliation (session_mid_turn_message_query)', () => {
  // 【補足】各テストの前にモックを既定の「成功する」挙動へ戻す:
  // 途中挿入は受理、添付アップロードは成功（name があればファイル resource、無ければ画像）、
  // スナップショットは空、submitPrompt は 'prompt-1' を返す、削除は removed: true。
  beforeEach(() => {
    vi.clearAllMocks();
    sdkMock.ownerVersion = 0;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { messageId?: string }) =>
        Promise.resolve({ accepted: true, messageId: opts?.messageId }),
    );
    sdkMock.actions.uploadAttachment.mockImplementation(
      async (attachment: { name?: string; mimeType?: string }) =>
        attachment.name
          ? {
              type: 'resource',
              attachmentId: attachment.name,
              mimeType: attachment.mimeType ?? 'application/octet-stream',
              size: 5,
            }
          : {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: attachment.mimeType ?? 'image/png',
              size: 3,
            },
    );
    sdkMock.actions.removeAttachment.mockResolvedValue(true);
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    sdkMock.actions.submitPrompt.mockResolvedValue({ promptId: 'prompt-1' });
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [],
    });
    sdkMock.actions.removeMidTurnMessage.mockResolvedValue({ removed: true });
    sdkMock.actions.removePendingPrompt.mockResolvedValue({ removed: true });
  });

  // 【補足】テスト間でイベント・注入バッチが残らないよう初期化する。
  afterEach(() => {
    vi.restoreAllMocks();
    sdkMock.injectedBatches = [];
    sdkMock.pendingEvents = [];
  });

  // 【補足】検証内容: Goal のローカル保留中に積んだ '/auth' コマンドが、アイドル後にポリシーで拒否されたとき、
  // 送信せずエラー報告して破棄し、入力欄の下書き（空 / 入力中）を上書き・復元しないこと。
  it.each(['', 'summarize the log'])(
    'discards a refused held command without changing draft %j',
    async (draft) => {
      const harness = createHarness();
      try {
        await harness.render({ holdQueuedPromptsLocally: true });
        harness.editor.getText.mockReturnValue(draft);
        act(() =>
          harness
            .result()
            .enqueuePrompt(
              '/auth',
              [{ data: 'aGVsbG8=', media_type: 'image/png' }],
              [{ name: 'notes.txt', text: 'notes', media_type: 'text/plain' }],
            ),
        );
        await harness.render({
          streamingState: 'idle',
          getPromptDispatchError: denySetup,
        });
        expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
        expect(harness.reportError).toHaveBeenCalled();
        expect(harness.editor.setText).not.toHaveBeenCalled();
        expect(harness.editor.restoreImages).not.toHaveBeenCalled();
        expect(harness.editor.restoreFiles).not.toHaveBeenCalled();
        expect(harness.result().queuedPrompts).toEqual([]);
      } finally {
        await harness.dispose();
      }
    },
  );

  // 【補足】検証内容: ネイティブのプロンプトキュー（canQueryPendingPrompts）が無くても途中挿入は使えること
  // （enqueueMidTurnMessage だけが呼ばれ、submitPrompt / getPendingPrompts は呼ばれない）。
  it('keeps mid-turn injection independent of native queue support', async () => {
    const harness = createHarness();
    try {
      await harness.render({
        canQueryPendingPrompts: false,
        canQueryMidTurn: true,
        canMutateMidTurn: true,
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('steer the active turn');
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledOnce();
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(sdkMock.actions.getPendingPrompts).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ターン中に入力したメッセージは messageId 付きで途中挿入されるだけで、
  // 「今すぐ送る」（sendMidTurnMessagesNow）は勝手に呼ばれないこと。
  it('admits a message typed during a turn without asking to send it now', async () => {
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('steer later');
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
        'steer later',
        expect.objectContaining({ messageId: expect.any(String) }),
      );
      expect(sdkMock.actions.sendMidTurnMessagesNow).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 通常の送信が失敗したとき、入力中の下書きがあってもその横に本文・画像を復元すること。
  it('still restores ordinary failed submissions beside a live draft', async () => {
    const harness = createHarness();
    const image = { data: 'aGVsbG8=', media_type: 'image/png' };
    try {
      await harness.render({ holdQueuedPromptsLocally: true });
      harness.editor.getText.mockReturnValue('summarize the log');
      act(() => harness.result().enqueuePrompt('retry this', [image]));
      sdkMock.actions.submitPrompt.mockRejectedValueOnce(
        new Error('network failed'),
      );
      await harness.render({ streamingState: 'idle' });
      expect(harness.editor.setText).toHaveBeenCalledWith(
        'retry this\nsummarize the log',
      );
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([image]);
      expect(harness.reportError).toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 呼び出し側の任意の送信ポリシーが、保持された enqueue コールバック経由でも
  // （最新のポリシーで）確認されること。
  it('checks an arbitrary caller policy through a retained enqueue callback', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      const enqueue = harness.result().enqueuePrompt;
      await harness.render({
        streamingState: 'idle',
        getPromptDispatchError: (text) =>
          text === 'blocked prompt' ? 'Disabled by caller' : undefined,
      });
      await act(async () => {
        enqueue('blocked prompt');
      });
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 途中挿入しようとしたコマンドがポリシーで拒否されたとき、セッション変更の有無にかかわらず
  // 入力欄の下書きを変えずに破棄すること。
  it.each([false, true])(
    'discards a refused mid-turn command without changing the live draft (session changed=%s)',
    async (changeSession) => {
      const uploaded = deferred<{
        type: string;
        attachmentId: string;
        mimeType: string;
        size: number;
      }>();
      sdkMock.actions.uploadAttachment.mockReturnValueOnce(uploaded.promise);
      const removal = deferred<boolean>();
      sdkMock.actions.removeAttachment.mockReturnValueOnce(removal.promise);
      const harness = createHarness();
      try {
        await harness.render({});
        harness.editor.getText.mockReturnValue('summarize the log');
        const fileText = '@notes.txt';
        await act(async () => {
          harness
            .result()
            .enqueuePrompt(
              fileText + ' /auth',
              undefined,
              undefined,
              undefined,
              [
                {
                  type: 'reference',
                  start: 0,
                  end: fileText.length,
                  text: fileText,
                  reference: {
                    id: 'file:notes.txt',
                    kind: 'file',
                    value: 'notes.txt',
                  },
                },
              ],
            );
        });
        expect(sdkMock.actions.uploadAttachment).toHaveBeenCalledTimes(1);
        await harness.render({ getPromptDispatchError: denySetup });
        await act(async () => {
          uploaded.resolve({
            type: 'resource',
            attachmentId: 'notes.txt',
            mimeType: 'text/plain',
            size: 5,
          });
        });
        expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
        expect(sdkMock.actions.removeAttachment).toHaveBeenCalledWith(
          'notes.txt',
          expect.anything(),
        );
        if (changeSession) {
          await harness.render({
            sessionId: 'session-b',
            getPromptDispatchError: denySetup,
          });
        }
        await act(async () => {
          removal.resolve(true);
        });
        expect(harness.editor.setText).not.toHaveBeenCalled();
        expect(harness.editor.restoreFiles).not.toHaveBeenCalled();
        expect(harness.editor.restoreInputAnnotations).not.toHaveBeenCalled();
        expect(harness.result().queuedPrompts).toEqual([]);
        expect(harness.reportError).toHaveBeenCalled();
      } finally {
        await harness.dispose();
      }
    },
  );

  // 【補足】検証内容: @ で参照したファイルを読み込み・アップロードする前に、モデルの送信ポリシーを確認すること
  // （拒否されるなら無駄なアップロードをしない）。
  it('checks model policy before reading or uploading annotated files', async () => {
    const harness = createHarness();
    try {
      await harness.render({ getPromptDispatchError: denySetup });
      const fileText = '@notes.txt';
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(fileText + ' /auth', undefined, undefined, undefined, [
            {
              type: 'reference',
              start: 0,
              end: fileText.length,
              text: fileText,
              reference: {
                id: 'file:notes.txt',
                kind: 'file',
                value: 'notes.txt',
              },
            },
          ]);
        await Promise.resolve();
      });
      expect(harness.workspaceFileActions.readFileBytes).not.toHaveBeenCalled();
      expect(sdkMock.actions.uploadAttachment).not.toHaveBeenCalled();
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.removeAttachment).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 失敗時の後始末として行う添付削除（compensating delete）が失敗したら、
  // その失敗を報告すること（%s は各ケース名）。
  it.each(['en', 'zh-CN'] as const)(
    'reports a failed compensating attachment delete in %s',
    async (language) => {
      const uploaded = deferred<{
        type: string;
        attachmentId: string;
        mimeType: string;
        size: number;
      }>();
      sdkMock.actions.uploadAttachment.mockReturnValueOnce(uploaded.promise);
      const harness = createHarness(language);
      try {
        await harness.render({});
        const fileText = '@notes.txt';
        await act(async () => {
          harness
            .result()
            .enqueuePrompt(
              fileText + ' /auth',
              undefined,
              undefined,
              undefined,
              [
                {
                  type: 'reference',
                  start: 0,
                  end: fileText.length,
                  text: fileText,
                  reference: {
                    id: 'file:notes.txt',
                    kind: 'file',
                    value: 'notes.txt',
                  },
                },
              ],
            );
        });
        expect(sdkMock.actions.uploadAttachment).toHaveBeenCalledTimes(1);
        const cleanupFailure = new Error('cleanup failed');
        sdkMock.actions.removeAttachment.mockRejectedValue(cleanupFailure);
        await harness.render({ getPromptDispatchError: denySetup });
        await act(async () => {
          uploaded.resolve({
            type: 'resource',
            attachmentId: 'notes.txt',
            mimeType: 'text/plain',
            size: 5,
          });
        });
        expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
        const localized = getTranslator(language)(
          'queue.attachmentCleanupFailed',
        );
        const cleanupReport = harness.reportError.mock.calls.find(
          ([, fallback]) => fallback === localized,
        )!;
        expect(cleanupReport).toBeDefined();
        // Both App and ChatPane prefer an Error's message to their fallback.
        // App と ChatPane はどちらも、fallback 文言より Error の message を優先して表示する。
        expect(cleanupReport[0]).toBeInstanceOf(Error);
        expect(cleanupReport[0].message).toBe(localized);
        expect(cleanupReport[0].cause).toBe(cleanupFailure);
      } finally {
        await harness.dispose();
      }
    },
  );

  // 【補足】検証内容: デーモンが後始末の添付削除を拒否（removed: false）した場合も報告すること。
  it.each(['en', 'zh-CN'] as const)(
    'reports a compensating delete the daemon refused in %s',
    async (language) => {
      const uploaded = deferred<{
        type: string;
        attachmentId: string;
        mimeType: string;
        size: number;
      }>();
      sdkMock.actions.uploadAttachment.mockReturnValueOnce(uploaded.promise);
      const harness = createHarness(language);
      try {
        await harness.render({});
        const fileText = '@notes.txt';
        await act(async () => {
          harness
            .result()
            .enqueuePrompt(
              fileText + ' /auth',
              undefined,
              undefined,
              undefined,
              [
                {
                  type: 'reference',
                  start: 0,
                  end: fileText.length,
                  text: fileText,
                  reference: {
                    id: 'file:notes.txt',
                    kind: 'file',
                    value: 'notes.txt',
                  },
                },
              ],
            );
        });
        expect(sdkMock.actions.uploadAttachment).toHaveBeenCalledTimes(1);
        // The route answers 200 {removed:false} when the store refuses the
        // unlink, so the client resolves false instead of rejecting.
        //
        // 日本語
        // ストアがファイル削除（unlink）を拒否したとき、ルートは 200 {removed:false} を返すので、
        // クライアントは reject せず false で resolve する。
        sdkMock.actions.removeAttachment.mockResolvedValue(false);
        await harness.render({ getPromptDispatchError: denySetup });
        await act(async () => {
          uploaded.resolve({
            type: 'resource',
            attachmentId: 'notes.txt',
            mimeType: 'text/plain',
            size: 5,
          });
        });
        expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
        const localized = getTranslator(language)(
          'queue.attachmentCleanupFailed',
        );
        const cleanupReport = harness.reportError.mock.calls.find(
          ([, fallback]) => fallback === localized,
        )!;
        expect(cleanupReport).toBeDefined();
        // Both App and ChatPane prefer an Error's message to their fallback.
        // App と ChatPane はどちらも、fallback 文言より Error の message を優先して表示する。
        expect(cleanupReport[0]).toBeInstanceOf(Error);
        expect(cleanupReport[0].message).toBe(localized);
        expect(cleanupReport[0].cause).toBe('removeAttachment returned false');
      } finally {
        await harness.dispose();
      }
    },
  );

  // 【補足】検証内容: セッション切り替え後に古いセッションの後始末削除が失敗しても、
  // 今表示中のセッションのエラーとして報告しないこと。
  it('does not report a failed compensating delete after the session changed', async () => {
    const uploaded = deferred<{
      type: string;
      attachmentId: string;
      mimeType: string;
      size: number;
    }>();
    sdkMock.actions.uploadAttachment.mockReturnValueOnce(uploaded.promise);
    const harness = createHarness();
    try {
      await harness.render({});
      const fileText = '@notes.txt';
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(fileText + ' /auth', undefined, undefined, undefined, [
            {
              type: 'reference',
              start: 0,
              end: fileText.length,
              text: fileText,
              reference: {
                id: 'file:notes.txt',
                kind: 'file',
                value: 'notes.txt',
              },
            },
          ]);
      });
      expect(sdkMock.actions.uploadAttachment).toHaveBeenCalledTimes(1);
      sdkMock.actions.removeAttachment.mockRejectedValue(
        new Error('cleanup failed'),
      );
      // The user switches away before the upload settles: the compensating
      // delete still runs against the old session, but its failure belongs to
      // that session, not to the one on screen.
      //
      // 日本語
      // アップロードが終わる前にユーザーが別セッションへ切り替える。後始末の削除は古いセッションに対して
      // 実行されるが、その失敗は古いセッションの問題であり、画面上のセッションのものではない。
      await harness.render({ sessionId: 'session-b' });
      await act(async () => {
        uploaded.resolve({
          type: 'resource',
          attachmentId: 'notes.txt',
          mimeType: 'text/plain',
          size: 5,
        });
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.removeAttachment).toHaveBeenCalledWith(
        'notes.txt',
        expect.anything(),
      );
      expect(harness.reportError).not.toHaveBeenCalledWith(
        expect.anything(),
        'queue.attachmentCleanupFailed',
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ある行の操作中でも、無関係なキュー行のボタン等は有効なままであること。
  it.each(['/model', 'please explain /auth', '/authenticate'])(
    'keeps unrelated queued prompts enabled: %s',
    async (text) => {
      const harness = createHarness();
      try {
        await harness.render({
          streamingState: 'idle',
          getPromptDispatchError: denySetup,
        });
        await act(async () => {
          harness.result().enqueuePrompt(text);
        });
        expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
          text,
          expect.anything(),
        );
      } finally {
        await harness.dispose();
      }
    },
  );

  // 【補足】検証内容: 途中挿入より前に取得された古いスナップショットからは行を復元しないこと
  // （すでに注入済みのメッセージが再表示されるのを防ぐ）。
  it('does not restore a row from a snapshot older than its injection', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      let resolveSnapshot: ((value: unknown) => void) | undefined;
      sdkMock.actions.getMidTurnMessages.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSnapshot = resolve;
          }),
      );

      await act(async () => {
        harness.result().enqueuePrompt('already injected');
        await Promise.resolve();
      });
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      expect(messageId).toEqual(expect.any(String));

      sdkMock.injectedBatches = [
        {
          sessionId: 'session-a',
          messages: ['already injected'],
          messageIds: [messageId],
        },
      ];
      await harness.render({ streamingState: 'responding' });
      expect(sdkMock.actions.getMidTurnMessages).toHaveBeenCalledTimes(3);
      await act(async () => {
        resolveSnapshot?.({
          messages: [{ messageId, text: 'already injected' }],
          settledMessageIds: [],
          promotedMessageIds: [],
        });
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ページ再読み込みで失われたキュー行を、デーモンのスナップショットから復元すること。
  it('restores queued rows lost to a page refresh from the daemon snapshot', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [
        {
          messageId: 'm1',
          text: 'restored note',
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        sessionId: 'session-a',
        text: 'restored note',
        midTurnState: 'queued',
        midTurnMessageId: 'm1',
      });
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: クライアント ID が変わった後でも、開始されたプロンプトの行を除去し、二重にエコーしないこと。
  it('removes a started prompt after the client id changes without echoing it twice', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [{ messageId: 'm-other', text: 'queued elsewhere' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'm-other',
          text: 'queued elsewhere',
          state: 'running',
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            originatorClientId: 'client-before-reload',
            data: {
              sessionId: 'session-a',
              promptId: 'm-other',
              text: 'queued elsewhere',
            },
          },
        ]);
        await Promise.resolve();
      });

      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 他クライアント由来で開始されたプロンプトの行は、その後のリフレッシュが失敗しても除去されること。
  it('removes a cross-client started prompt when its refresh fails', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'm-other',
          text: 'queued elsewhere',
          state: 'queued',
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      expect(harness.result().queuedPrompts).toMatchObject([
        { serverPromptId: 'm-other', serverState: 'queued' },
      ]);
      sdkMock.actions.getPendingPrompts.mockRejectedValueOnce(
        new Error('pending refresh failed'),
      );

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            originatorClientId: 'client-before-reload',
            data: {
              sessionId: 'session-a',
              promptId: 'm-other',
              text: 'queued elsewhere',
            },
          },
        ]);
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 開始済みプロンプトを、それより古い途中挿入スナップショットから復元しないこと。
  it('does not restore a started prompt from an older mid-turn snapshot', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const snapshot = deferred<{
        messages: Array<{ messageId: string; text: string }>;
        settledMessageIds: string[];
        promotedMessageIds: string[];
      }>();
      sdkMock.actions.getMidTurnMessages.mockReturnValueOnce(snapshot.promise);
      await harness.render({ streamingState: 'idle' });

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            data: {
              sessionId: 'session-a',
              promptId: 'm-stale',
              text: 'already started',
            },
          },
        ]);
        await Promise.resolve();
      });
      await act(async () => {
        snapshot.resolve({
          messages: [{ messageId: 'm-stale', text: 'already started' }],
          settledMessageIds: [],
          promotedMessageIds: [],
        });
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 完了済みプロンプトを、それより古い保留プロンプト応答から復元しないこと。
  it('does not restore a completed prompt from an older pending response', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [{ messageId: 'm-complete', text: 'finish me' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const pending = deferred<{
        pendingPrompts: Array<{
          promptId: string;
          text: string;
          state: 'queued';
        }>;
      }>();
      sdkMock.actions.getPendingPrompts.mockReturnValueOnce(pending.promise);

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'm-complete',
              text: 'finish me',
            },
          },
        ]);
        await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: {
              sessionId: 'session-a',
              promptId: 'm-complete',
            },
          },
        ]);
      });
      await act(async () => {
        pending.resolve({
          pendingPrompts: [
            {
              promptId: 'm-complete',
              text: 'finish me',
              state: 'queued',
            },
          ],
        });
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: エラーで終わったプロンプトを、古い保留プロンプト応答から復元しないこと。
  it('does not restore an errored prompt from an older pending response', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [{ messageId: 'm-error', text: 'fail me' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const pending = deferred<{
        pendingPrompts: Array<{
          promptId: string;
          text: string;
          state: 'queued';
        }>;
      }>();
      sdkMock.actions.getPendingPrompts.mockReturnValueOnce(pending.promise);

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'm-error',
              text: 'fail me',
            },
          },
        ]);
        await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_error',
            data: {
              sessionId: 'session-a',
              promptId: 'm-error',
            },
          },
        ]);
      });
      await act(async () => {
        pending.resolve({
          pendingPrompts: [
            {
              promptId: 'm-error',
              text: 'fail me',
              state: 'queued',
            },
          ],
        });
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 決着済みのプロンプトを、古い途中挿入スナップショットから復元しないこと。
  it('does not restore a settled prompt from an older mid-turn snapshot', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const snapshot = deferred<{
        messages: Array<{ messageId: string; text: string }>;
        settledMessageIds: string[];
        promotedMessageIds: string[];
      }>();
      sdkMock.actions.getMidTurnMessages.mockReturnValueOnce(snapshot.promise);
      await harness.render({ streamingState: 'idle' });

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'm-settled',
              text: 'already settled',
            },
          },
        ]);
        await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: {
              sessionId: 'session-a',
              promptId: 'm-settled',
            },
          },
        ]);
      });
      await act(async () => {
        snapshot.resolve({
          messages: [{ messageId: 'm-settled', text: 'already settled' }],
          settledMessageIds: [],
          promotedMessageIds: [],
        });
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 削除操作がプロンプト開始との競合に負けた場合、行を消さずに表示し続けること。
  it('keeps a row visible when deletion loses a race with prompt start', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [{ messageId: 'm-removing', text: 'remove me' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const removal = deferred<{ removed: boolean }>();
    sdkMock.actions.removeMidTurnMessage.mockReturnValueOnce(removal.promise);
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'm-removing',
          text: 'remove me',
          state: 'running',
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const row = harness.result().queuedPrompts[0]!;
      await act(async () => {
        harness.result().removeQueuedPrompt(row.id);
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts[0]?.isRemoving).toBe(true);

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            originatorClientId: 'client-before-reload',
            data: {
              sessionId: 'session-a',
              promptId: 'm-removing',
              text: 'remove me',
            },
          },
        ]);
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toHaveLength(1);

      await act(async () => {
        removal.resolve({ removed: false });
        await Promise.resolve();
      });

      expect(harness.reportError).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 編集操作がプロンプト開始との競合に負けた場合も、行を表示し続けること。
  it('keeps a row visible when editing loses a race with prompt start', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [{ messageId: 'm-editing', text: 'edit me' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const removal = deferred<{ removed: boolean }>();
    sdkMock.actions.removeMidTurnMessage.mockReturnValueOnce(removal.promise);
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'm-editing',
          text: 'edit me',
          state: 'running',
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const row = harness.result().queuedPrompts[0]!;
      await act(async () => {
        void harness.result().editQueuedPrompt(row.id);
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts[0]?.isEditing).toBe(true);

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            originatorClientId: 'client-before-reload',
            data: {
              sessionId: 'session-a',
              promptId: 'm-editing',
              text: 'edit me',
            },
          },
        ]);
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toHaveLength(1);

      await act(async () => {
        removal.resolve({ removed: false });
        await Promise.resolve();
      });

      expect(harness.reportError).toHaveBeenCalledOnce();
      expect(harness.editor.setText).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 決着済みのサーバー行は、処理中の操作（削除など）が終わった後で取り除くこと。
  it('drops a settled server row after its pending action finishes', async () => {
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'p-settled-action',
          text: 'already started',
          state: 'queued',
        },
      ],
    });
    const removal = deferred<{ removed: boolean }>();
    sdkMock.actions.removePendingPrompt.mockReturnValueOnce(removal.promise);
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const row = harness.result().queuedPrompts[0]!;
      await act(async () => {
        harness.result().removeQueuedPrompt(row.id);
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts[0]?.isRemoving).toBe(true);

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: {
              sessionId: 'session-a',
              promptId: 'p-settled-action',
            },
          },
        ]);
      });
      expect(harness.result().queuedPrompts).toHaveLength(1);

      await act(async () => {
        removal.resolve({ removed: false });
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 削除に成功したサーバー行は取り除くこと。
  it('drops a server row after successful deletion', async () => {
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'p-delete-success',
          text: 'delete me',
          state: 'queued',
        },
      ],
    });
    const removal = deferred<{ removed: boolean }>();
    sdkMock.actions.removePendingPrompt.mockReturnValueOnce(removal.promise);
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [],
      });
      const row = harness.result().queuedPrompts[0]!;
      await act(async () => {
        harness.result().removeQueuedPrompt(row.id);
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts[0]?.isRemoving).toBe(true);

      await act(async () => {
        removal.resolve({ removed: true });
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 削除リクエストが送信中の間はサーバー行を残しておくこと（応答前に消すと失敗時に戻せない）。
  it('keeps a server row while deletion is in flight', async () => {
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'p-delete-race',
          text: 'delete me',
          state: 'queued',
        },
      ],
    });
    const removal = deferred<{ removed: boolean }>();
    sdkMock.actions.removePendingPrompt.mockReturnValueOnce(removal.promise);
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [],
      });
      const row = harness.result().queuedPrompts[0]!;
      await act(async () => {
        harness.result().removeQueuedPrompt(row.id);
        await Promise.resolve();
      });

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            originatorClientId: 'client-before-reload',
            data: {
              sessionId: 'session-a',
              promptId: 'p-other',
              text: 'other prompt',
            },
          },
        ]);
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toHaveLength(1);
      expect(harness.result().queuedPrompts[0]?.isRemoving).toBe(true);

      await act(async () => {
        removal.resolve({ removed: false });
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 終了イベントをまたいで届いた応答でも、無関係なプロンプトの行は残すこと。
  it('keeps unrelated prompts from a response that crosses a terminal event', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const pending = deferred<{
        pendingPrompts: Array<{
          promptId: string;
          text: string;
          state: 'queued' | 'running';
        }>;
      }>();
      sdkMock.actions.getPendingPrompts.mockReturnValueOnce(pending.promise);

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'm-complete',
              text: 'finish me',
            },
          },
        ]);
        await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: {
              sessionId: 'session-a',
              promptId: 'm-complete',
            },
          },
        ]);
      });
      await act(async () => {
        pending.resolve({
          pendingPrompts: [
            {
              promptId: 'm-complete',
              text: 'finish me',
              state: 'running',
            },
            {
              promptId: 'm-unrelated',
              text: 'keep me',
              state: 'queued',
            },
          ],
        });
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toMatchObject([
        {
          serverPromptId: 'm-unrelated',
          text: 'keep me',
          serverState: 'queued',
        },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: クライアント ID が変わった後も、セッション全体のデーモンキューを復元すること。
  it('restores the session-wide daemon queue after the client id changes', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [
        {
          messageId: 'm-other',
          text: 'someone else pushed this',
        },
        {
          messageId: 'm-anonymous',
          text: 'an anonymous caller pushed this',
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      expect(harness.result().queuedPrompts.map((row) => row.text)).toEqual([
        'someone else pushed this',
        'an anonymous caller pushed this',
      ]);
      await harness.render({ streamingState: 'idle' });
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 接続時のスナップショットを、ストリーミングの細かな状態（応答中・ツール待ち等）の
  // 変化をまたいで保持すること（同じ「アクティブ」中の遷移で捨てない）。
  it('keeps a connect snapshot across active streaming substates', async () => {
    let resolveSnapshot: ((value: unknown) => void) | undefined;
    sdkMock.actions.getMidTurnMessages.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'waiting' });
      await harness.render({ streamingState: 'responding' });
      resolveSnapshot?.({
        messages: [
          {
            messageId: 'm-active',
            text: 'survives substate change',
          },
        ],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts[0]).toMatchObject({
        midTurnMessageId: 'm-active',
        text: 'survives substate change',
      });
      expect(sdkMock.actions.getMidTurnMessages).toHaveBeenCalledTimes(1);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 他クライアントが削除したデーモン所有の行を除去すること。
  it('removes a daemon-owned row deleted by another client', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [{ messageId: 'm-deleted', text: 'delete me' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      expect(harness.result().queuedPrompts).toHaveLength(1);

      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await harness.render({ streamingState: 'responding', connected: false });
      await harness.render({ streamingState: 'responding', connected: true });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 「今すぐ送る」の時点でキューから既に消えていた行は、リフレッシュで状態を取り直すこと。
  it('refreshes a row that send-now finds already gone from the queue', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [{ messageId: 'm-sent', text: 'send me now' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const row = harness.result().queuedPrompts[0]!;
      expect(row).toMatchObject({
        midTurnState: 'queued',
        midTurnMessageId: 'm-sent',
      });

      // Delivered at a tool boundary before the click reached the daemon.
      // クリックがデーモンへ届く前に、ツールの区切り（tool boundary）で配送された。
      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: ['m-sent'],
        promotedMessageIds: [],
      });
      sdkMock.actions.sendMidTurnMessagesNow.mockResolvedValue({
        requested: false,
      });
      await act(async () => harness.result().sendQueuedPromptNow(row.id));

      expect(sdkMock.actions.sendMidTurnMessagesNow).toHaveBeenCalledTimes(1);
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 「今すぐ送る」リクエストが送信中の間、デーモンへは 1 回しか問い合わせないこと。
  it('asks the daemon once while a send-now request is out', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [{ messageId: 'm-urgent', text: 'urgent' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const answer = deferred<{ requested: boolean }>();
    sdkMock.actions.sendMidTurnMessagesNow
      .mockReturnValueOnce(answer.promise)
      .mockResolvedValue({ requested: true });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const row = harness.result().queuedPrompts[0]!;

      let first!: Promise<void>;
      act(() => {
        first = harness.result().sendQueuedPromptNow(row.id);
      });
      await act(async () => harness.result().sendQueuedPromptNow(row.id));
      expect(sdkMock.actions.sendMidTurnMessagesNow).toHaveBeenCalledTimes(1);

      answer.resolve({ requested: true });
      await act(async () => first);
      // A later click asks again: new input may be waiting by then.
      // 後のクリックでは改めて問い合わせる。その時には新しい入力が待っているかもしれないため。
      await act(async () => harness.result().sendQueuedPromptNow(row.id));
      expect(sdkMock.actions.sendMidTurnMessagesNow).toHaveBeenCalledTimes(2);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ID が既に注入済みの古いキュー行は、再送せずに刈り取る（prune）こと。
  it('prunes a stale queued row whose id was already injected (no resend)', async () => {
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { messageId?: string }) => {
        sdkMock.actions.getMidTurnMessages.mockResolvedValue({
          messages: [],
          settledMessageIds: [opts?.messageId],
          promotedMessageIds: [],
        });
        return Promise.resolve({ accepted: true, messageId: opts?.messageId });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('note', undefined, undefined, onComplete);
      });
      await harness.render({ streamingState: 'idle' });
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 昇格（promote）されたプロンプトの完了を待ってから、完了コールバックを呼ぶこと。
  it('waits for promoted prompt completion before settling its callback', async () => {
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { messageId?: string }) => {
        sdkMock.actions.getMidTurnMessages.mockResolvedValue({
          messages: [],
          settledMessageIds: [],
          promotedMessageIds: [opts?.messageId],
        });
        return Promise.resolve({ accepted: true, messageId: opts?.messageId });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('promote me', undefined, undefined, onComplete);
      });
      await harness.render({ streamingState: 'idle' });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(onComplete).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 照合に対応したデーモンでスナップショットが取れないとき、再送しないこと。
  it('does not resend when a capable daemon reconciliation is unavailable', async () => {
    // An unavailable snapshot is unknown state, not proof that the daemon
    // rejected the message. Resending here could duplicate a committed POST.
    //
    // 日本語
    // スナップショットが取れないのは「状態が不明」なだけで、デーモンがメッセージを拒否した証拠ではない。
    // ここで再送すると、既にコミット済みの POST を重複させかねない。
    sdkMock.actions.getMidTurnMessages.mockRejectedValue(
      new Error('reconciliation unavailable'),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('note');
      });
      expect(harness.result().queuedPrompts).toEqual([]);

      await harness.render({ streamingState: 'idle' });
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: query 機能が無いデーモンでも、受理済みのメッセージを再送信しないこと。
  it('does not resubmit an accepted message without query capability', async () => {
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        canQueryMidTurn: false,
      });
      await act(async () => {
        harness.result().enqueuePrompt('note');
      });
      await harness.render({
        streamingState: 'idle',
        canQueryMidTurn: false,
      });
      expect(sdkMock.actions.getMidTurnMessages).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 旧来の（legacy）受理がアイドル時に accepted になった場合も再送信しないこと。
  it('does not resubmit when a legacy admission is accepted at idle', async () => {
    let resolveAdmission:
      | ((value: { accepted: boolean; messageId?: string }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValue(
      new Promise((resolve) => {
        resolveAdmission = resolve;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        canQueryMidTurn: false,
      });
      await act(async () => {
        harness.result().enqueuePrompt('legacy late response');
      });
      await harness.render({
        streamingState: 'idle',
        canQueryMidTurn: false,
      });
      await act(async () => {
        resolveAdmission?.({ accepted: true, messageId: 'legacy-late' });
      });

      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ターン決着後に途中挿入が拒否されたら、通常のプロンプト送信へフォールバックすること。
  it('falls back when a query admission is rejected after the turn settles', async () => {
    let resolveAdmission:
      | ((value: { accepted: boolean; messageId?: string }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
        new Promise((resolve) => {
          opts?.onAdmissionStarted?.();
          resolveAdmission = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('query late response');
      });
      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        resolveAdmission?.({ accepted: false });
      });

      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
        'query late response',
        expect.objectContaining({ sessionId: 'session-a' }),
      );
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ライブ状態（sessionHasActivePrompt）はアクティブでも生のストリーミング状態が idle なら、
  // 拒否時にフォールバックすること。
  it('falls back when live state is active but raw streaming is idle', async () => {
    let resolveAdmission:
      | ((value: { accepted: boolean; messageId?: string }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
        new Promise((resolve) => {
          opts?.onAdmissionStarted?.();
          resolveAdmission = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'idle',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('live state race');
      });
      await act(async () => {
        resolveAdmission?.({ accepted: false });
      });

      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledOnce();
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
        'live state race',
        expect.objectContaining({ sessionId: 'session-a' }),
      );
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 理由なしで拒否され、デーモン自身が開始したメッセージを、クライアント側でエコーしないこと。
  it('does not echo a reasonless rejection the daemon starts itself', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        // No `reason`: an older daemon, or a rejection with another cause.
        // `reason` が無い: 古いデーモンか、別の理由による拒否。
        return Promise.resolve({ accepted: false });
      },
    );
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'prompt-1',
          text: 'reasonless fallback',
          queuedAt: Date.now(),
          state: 'running',
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'idle',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('reasonless fallback');
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });

      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // Only the daemon's started event may echo this message. The UI-idle
      // guess that triggered the fallback does not say the daemon started it,
      // so the row stays visible until the events settle it.
      //
      // 日本語
      // このメッセージをエコーしてよいのはデーモンの started イベントだけ。フォールバックの引き金になった
      // 「UI 上はアイドル」という推測は、デーモンが開始したことを意味しない。
      // そのため、イベントで決着がつくまで行は表示されたままになる。
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'reasonless fallback',
          serverPromptId: 'prompt-1',
          serverState: 'running',
        }),
      ]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ライブ状態での挿入がフォールバックするとき、ファイル注釈（@ 参照）を保持すること。
  it('preserves file annotations when a live-state insert falls back', async () => {
    const fileText = '@docs/notes.txt';
    const text = `${fileText} explain this`;
    const annotation = {
      type: 'reference' as const,
      start: 0,
      end: fileText.length,
      text: fileText,
      reference: {
        id: 'file:docs/notes.txt',
        kind: 'file' as const,
        value: 'docs/notes.txt',
      },
    };
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'idle',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(text, undefined, undefined, undefined, [annotation]);
        await Promise.resolve();
      });

      expect(sdkMock.actions.removeAttachment).toHaveBeenCalledWith(
        'notes.txt',
        { sessionId: 'session-a' },
      );
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
        text,
        expect.objectContaining({
          files: undefined,
          inputAnnotations: [annotation],
          sessionId: 'session-a',
        }),
      );
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: アイドル後に受理（accepted）応答が届いた場合、再送信しないこと。
  it('does not resubmit when an accepted response arrives after idle', async () => {
    let resolveAdmission:
      | ((value: { accepted: boolean; messageId?: string }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValue(
      new Promise((resolve) => {
        resolveAdmission = resolve;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('late response');
      });
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      await harness.render({ streamingState: 'idle' });
      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: [messageId],
      });
      await act(async () => {
        resolveAdmission?.({ accepted: true, messageId });
      });
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 受理されたか曖昧な場合は、再試行もフォールバックもせずに照合で解決すること。
  it('reconciles an ambiguous admission without retrying or falling back', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockRejectedValueOnce(
      new Error('response lost'),
    );
    sdkMock.actions.getMidTurnMessages.mockImplementation(async () => {
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      return {
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: [messageId],
      };
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('retry me');
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledTimes(1);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      // The accepted-but-lost admission must recover silently: restoring the
      // text or raising 'queue failed' would duplicate a committed message.
      //
      // 日本語
      // 受理されたのに応答が失われたケースは、何事もなく静かに回復しなければならない。
      // 本文を戻したり 'queue failed' を出したりすると、コミット済みのメッセージを重複させてしまう。
      expect(harness.reportError).not.toHaveBeenCalled();
      expect(harness.editor.setText).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: より新しい照合で復元された行を、古い処理が消さないこと。
  it('keeps a row restored by a newer reconcile', async () => {
    let rejectAdmission: ((error: Error) => void) | undefined;
    let resolveOldSnapshot: ((value: unknown) => void) | undefined;
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectAdmission = reject;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('committed', undefined, undefined, onComplete);
        await Promise.resolve();
      });
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      if (!messageId) throw new Error('missing stable message id');

      sdkMock.actions.getMidTurnMessages.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOldSnapshot = resolve;
          }),
      );
      await act(async () => {
        rejectAdmission?.(new Error('response lost'));
        await Promise.resolve();
      });
      expect(resolveOldSnapshot).toBeTypeOf('function');

      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [{ messageId, text: 'committed' }],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await harness.render({ streamingState: 'idle' });
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          midTurnMessageId: messageId,
          midTurnState: 'queued',
        }),
      ]);

      await act(async () => {
        resolveOldSnapshot?.({
          messages: [],
          settledMessageIds: [],
          promotedMessageIds: [],
        });
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toHaveLength(1);
      expect(harness.reportError).not.toHaveBeenCalled();

      sdkMock.injectedBatches = [
        {
          sessionId: 'session-a',
          messages: ['committed'],
          messageIds: [messageId],
        },
      ];
      await harness.render({ streamingState: 'responding' });
      expect(onComplete).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: UI が落ち着く前にサーバー側がアイドルになって途中挿入が拒否された場合、
  // 通常送信へフォールバックすること（画像の有無 media=%s の 2 通り）。
  it.each([false, true])(
    'falls back on server idle before the UI settles: media=%s',
    async (withMedia) => {
      let rejectAdmission: (() => void) | undefined;
      sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
        (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
          new Promise((resolve) => {
            opts?.onAdmissionStarted?.();
            rejectAdmission = () =>
              resolve({ accepted: false, reason: 'session_idle' });
          }),
      );
      const images = withMedia
        ? [{ data: 'aGVsbG8=', media_type: 'image/png' }]
        : undefined;
      sdkMock.actions.submitPrompt.mockImplementationOnce(() => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'follow-up after server idle',
              queuedAt: Date.now(),
              state: withMedia ? ('running' as const) : ('queued' as const),
              ...(withMedia
                ? {
                    content: [
                      {
                        type: 'image',
                        data: 'aGVsbG8=',
                        mimeType: 'image/png',
                      },
                    ],
                  }
                : {}),
            },
          ],
        });
        return Promise.resolve({ promptId: 'prompt-1' });
      });
      const harness = createHarness();
      try {
        await harness.render({
          streamingState: 'responding',
          sessionHasActivePrompt: true,
        });
        for (let i = 0; i < 3; i++) {
          await act(async () => {
            await Promise.resolve();
          });
        }
        sdkMock.actions.getPendingPrompts.mockClear();
        sdkMock.actions.removePendingPrompt.mockClear();
        await act(async () => {
          harness.result().enqueuePrompt('follow-up after server idle', images);
        });
        expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledOnce();
        await act(async () => {
          rejectAdmission?.();
          for (let i = 0; i < 4; i++) await Promise.resolve();
        });
        expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
        // A media fallback's confirmation runs while its row is still an
        // unbound attachment submission, which suppresses materializing
        // other queued prompts from that snapshot — so the `.finally`
        // refresh re-applies it once the row stops being one (here: echoed
        // and dropped).
        //
        // 日本語
        // メディア付きフォールバックの確認は、その行がまだ「未紐付けの添付送信」である間に走る。
        // その状態ではスナップショットから他のキュー済みプロンプトを実体化しないため、
        // 行がその状態でなくなった後（ここではエコーされて除去された後）に `.finally` のリフレッシュで再適用する。
        expect(sdkMock.actions.getPendingPrompts).toHaveBeenCalledTimes(
          withMedia ? 2 : 1,
        );
        expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
          'follow-up after server idle',
          expect.objectContaining({ sessionId: 'session-a', images }),
        );
        if (withMedia) {
          expect(sdkMock.actions.removeAttachment).toHaveBeenCalledWith(
            'media-1',
            { sessionId: 'session-a' },
          );
          expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
          expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
            'follow-up after server idle',
            [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
            { promptId: 'prompt-1' },
            undefined,
          );
          expect(harness.result().queuedPrompts).toEqual([]);
        } else {
          expect(sdkMock.actions.removeAttachment).not.toHaveBeenCalled();
          expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
          expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
          expect(harness.result().queuedPrompts).toEqual([
            expect.objectContaining({
              text: 'follow-up after server idle',
              serverPromptId: 'prompt-1',
              serverState: 'queued',
            }),
          ]);
        }
        expect(harness.reportError).not.toHaveBeenCalled();
        await harness.render({
          streamingState: 'idle',
          sessionHasActivePrompt: false,
        });
        for (let i = 0; i < 3; i++) {
          await act(async () => {
            await Promise.resolve();
          });
        }
        expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
        if (withMedia) {
          expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
          expect(harness.result().queuedPrompts).toEqual([]);
        } else {
          expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
          expect(harness.result().queuedPrompts).toEqual([
            expect.objectContaining({
              text: 'follow-up after server idle',
              serverPromptId: 'prompt-1',
              serverState: 'queued',
            }),
          ]);
        }
      } finally {
        await harness.dispose();
      }
    },
  );

  // 【補足】検証内容: デーモンがすぐ開始しない画像フォールバックは、キューに残しておくこと。
  it('keeps an image fallback queued when the daemon does not start it immediately', async () => {
    let rejectAdmission: (() => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
        new Promise((resolve) => {
          opts?.onAdmissionStarted?.();
          rejectAdmission = () =>
            resolve({ accepted: false, reason: 'session_idle' });
        }),
    );
    sdkMock.actions.submitPrompt.mockImplementationOnce(() => {
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            text: 'queued image fallback',
            queuedAt: Date.now(),
            state: 'queued' as const,
          },
        ],
      });
      return Promise.resolve({ promptId: 'prompt-1' });
    });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      sdkMock.actions.getPendingPrompts.mockClear();
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('queued image fallback', [
            { data: 'aGVsbG8=', media_type: 'image/png' },
          ]);
      });
      await act(async () => {
        rejectAdmission?.();
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'queued image fallback',
          images: [{ data: 'aGVsbG8=', media_type: 'image/png' }],
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: スナップショットに送信元（originator）が無くても、画像のみのフォールバックを
  // デーモンが返したプロンプト ID で紐付けること。
  it('binds an image-only idle fallback by the daemon prompt id when the snapshot carries no originator', async () => {
    let rejectAdmission: (() => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
        new Promise((resolve) => {
          opts?.onAdmissionStarted?.();
          rejectAdmission = () =>
            resolve({ accepted: false, reason: 'session_idle' });
        }),
    );
    sdkMock.actions.submitPrompt.mockImplementationOnce(() => {
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            // No originatorClientId: the matcher refuses an attachment row
            // it cannot attribute, so the sync binds nothing here — the
            // body's own daemon-returned id does the binding.
            //
            // 日本語
            // originatorClientId が無い: 帰属を判断できない添付行はマッチャーが拒否するので、同期では何も紐付かない。
            // 紐付けは、送信処理本体がデーモンから受け取った ID で行う。
            text: '[image]',
            content: [
              { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
            ],
            queuedAt: Date.now(),
            state: 'queued' as const,
          },
        ],
      });
      return Promise.resolve({ promptId: 'prompt-1' });
    });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
      });
      await act(async () => {
        rejectAdmission?.();
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: '',
          images: [{ data: 'aGVsbG8=', media_type: 'image/png' }],
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 画像のみのフォールバックを、他クライアントのプロンプトに誤って紐付けないこと。
  it("never binds an image-only idle fallback to another client's prompt", async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const followUp = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        content: Array<{ type: string; data: string; mimeType: string }>;
        queuedAt: number;
        state: 'queued';
        originatorClientId?: string;
      }>;
    }>();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        // The confirmation snapshot never arrives; the follow-up refresh
        // then lists another client's image-only prompt ahead of our own.
        // Both render as the same '[image]' placeholder, so only the
        // originator tells them apart.
        //
        // 日本語
        // 確認用スナップショットは届かない。続くリフレッシュでは、自分のものより前に他クライアントの
        // 画像のみプロンプトが並ぶ。どちらも同じ '[image]' プレースホルダーで表示されるので、
        // 区別できるのは送信元（originator）だけ。
        sdkMock.actions.getPendingPrompts.mockRejectedValueOnce(
          new Error('pending snapshot unavailable'),
        );
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => followUp.promise,
        );
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The failed confirmation leaves the row unbound rather than guessing.
      // 確認に失敗した行は、推測で紐付けず未紐付けのままにする。
      const unbound = harness.result().queuedPrompts;
      expect(unbound).toHaveLength(1);
      expect(unbound[0]).toEqual(
        expect.objectContaining({ text: '', serverState: 'submitting' }),
      );
      expect(unbound[0]?.serverPromptId).toBeUndefined();
      await act(async () => {
        followUp.resolve({
          pendingPrompts: [
            {
              promptId: 'prompt-other',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued',
              originatorClientId: 'client-other',
            },
            {
              promptId: 'prompt-1',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued',
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The row binds its own prompt, never the other client's, and nothing
      // may be deleted on the strength of a rendered placeholder. The
      // foreign prompt is materialized rather than suppressed: the daemon
      // holds it queued in this session, so the panel must show it.
      //
      // 日本語
      // 行は自分のプロンプトにだけ紐付き、他クライアントのものには決して紐付かない。また、表示上の
      // プレースホルダーを根拠に何かを削除してはならない。他クライアントのプロンプトは抑制せず実体化する:
      // デーモンはそれをこのセッションのキューに保持しているので、パネルに表示しなければならない。
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: '',
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
        expect.objectContaining({
          text: '[image]',
          serverPromptId: 'prompt-other',
          serverState: 'queued',
        }),
      ]);
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: どの行のものか曖昧な画像フォールバックを、開始されたプロンプト ID でエコーしないこと。
  it('does not echo an ambiguous image fallback under a started prompt id', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    // Neither resubmission resolves, so both rows stay unbound: the
    // '[image]' rendering cannot tell them apart, and the started event
    // carries no media to compare.
    //
    // 日本語
    // どちらの再送信も解決しないので、両方の行は未紐付けのまま。'[image]' 表示では区別できず、
    // started イベントは比較できるメディアを持たない。
    sdkMock.actions.submitPrompt.mockImplementation(
      () => new Promise<{ promptId: string }>(() => {}),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'QUFB', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'QkJC', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toHaveLength(2);
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-b',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-b',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // Either row could own the started prompt: ambiguity must degrade to
      // no echo, not the first row's images under the wrong id. Each body
      // echoes its own row once its admission resolves, and a body that
      // already returned without binding leaves the echo to the settle-time
      // consume.
      //
      // 日本語
      // 開始されたプロンプトはどちらの行のものでもあり得る。曖昧なら「エコーしない」に落とすべきで、
      // 最初の行の画像を間違った ID でエコーしてはいけない。各送信処理本体は受理が解決した時点で自分の行をエコーし、
      // 紐付けせずに戻った本体の分は、決着時の消費（settle-time consume）に任せる。
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      const echoRows = harness.result().queuedPrompts;
      expect(echoRows).toHaveLength(2);
      expect(echoRows.every((row) => row.serverState === 'submitting')).toBe(
        true,
      );
      expect(echoRows.every((row) => row.serverPromptId === undefined)).toBe(
        true,
      );
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ローカル保留から解放された行の明示的な挿入がアイドルで拒否された場合でも、
  // その後の解放時に確認スナップショットで正しく紐付けること。
  it('confirms a released held row whose explicit insert was refused at idle', async () => {
    let rejectInsert: (() => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return new Promise((resolve) => {
          rejectInsert = () =>
            resolve({ accepted: false, reason: 'session_idle' });
        });
      },
    );
    let resolveRelease: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRelease = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('held follow-up');
        await Promise.resolve();
      });
      const heldId = harness.result().queuedPrompts[0]?.id;
      expect(heldId).toEqual(expect.any(Number));
      // The user asks for it now, and the daemon has already gone idle.
      // ユーザーが「今すぐ」を求めたが、デーモンは既にアイドルになっている。
      let insertion!: Promise<void>;
      act(() => {
        insertion = harness.result().insertQueuedPrompt(heldId!);
      });
      await act(async () => {
        rejectInsert?.();
        await insertion;
      });
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      // A hold is still active, so the row goes back to being held. It has to
      // carry the provenance with it: the drain releases this row later, and
      // that submission is the one that must not guess from the mirror.
      //
      // 日本語
      // 保留（hold）はまだ有効なので、行は保留状態に戻る。その際「既に一度拒否された」という由来（provenance）を
      // 引き継がなければならない。後で排出（drain）がこの行を解放し、その送信こそが
      // アクティビティのミラー（クライアント側の状態の写し）から推測してはいけないものだからである。
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({ text: 'held follow-up' }),
      ]);
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            text: 'held follow-up',
            queuedAt: Date.now(),
            state: 'queued' as const,
            originatorClientId: CLIENT_ID,
          },
        ],
      });
      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      await act(async () => {
        resolveRelease?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The admission is admission-only and the snapshot says the daemon
      // queued it behind another turn, so echoing it as sent would drop the
      // queue row that is the user's only way to edit or cancel it.
      //
      // 日本語
      // この受理は「受理のみ」（admission-only）で、スナップショットではデーモンが別のターンの後ろにキューしている。
      // 送信済みとしてエコーすると、ユーザーが編集・取り消しできる唯一の手段であるキュー行が消えてしまう。
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'held follow-up',
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: デーモンがアイドルを理由に拒否した保留行を、解放後に確認スナップショットで紐付けること。
  it('confirms a released held row the daemon refused at idle', async () => {
    let rejectInsert: (() => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return new Promise((resolve) => {
          rejectInsert = () =>
            resolve({ accepted: false, reason: 'session_idle' });
        });
      },
    );
    let resolveRelease: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRelease = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('held follow-up');
        await Promise.resolve();
      });
      // A hold activates while the insert is in flight, so the idle refusal
      // lands on a client that must not submit yet: the row goes back to
      // held, carrying the provenance that the daemon already refused it once.
      //
      // 日本語
      // 挿入の送信中に保留が有効になったので、アイドルによる拒否は「まだ送信してはいけない」クライアントに届く。
      // 行は保留に戻り、デーモンが一度拒否したという由来を持ち越す。
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        rejectInsert?.();
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({ text: 'held follow-up' }),
      ]);
      // The hold lifts while the activity mirror reads idle. Another client's
      // prompt can occupy the daemon's FIFO before this POST without its
      // activity update having reached this browser, so the mirror is not
      // evidence that the released message started.
      //
      // 日本語
      // アクティビティのミラーがアイドルを示している間に保留が解除される。この POST より前に他クライアントの
      // プロンプトがデーモンの FIFO を占有していても、その活動の更新がこのブラウザに届いていない可能性がある。
      // したがってミラーは、解放したメッセージが開始された証拠にならない。
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            text: 'held follow-up',
            queuedAt: Date.now(),
            state: 'queued' as const,
            originatorClientId: CLIENT_ID,
          },
        ],
      });
      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      await act(async () => {
        resolveRelease?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The admission is admission-only: the daemon queued the message behind
      // the other client's turn. Echoing it as sent would drop the queue row
      // that is the user's only way to edit or cancel it, and the displayed
      // marker would stop every later snapshot from restoring that row.
      //
      // 日本語
      // この受理は受理のみ: デーモンは他クライアントのターンの後ろにメッセージをキューした。送信済みとしてエコーすると、
      // ユーザーが編集・取り消しできる唯一の手段であるキュー行が消え、さらに表示済みマーカーのせいで
      // 後続のどのスナップショットもその行を復元できなくなる。
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'held follow-up',
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
      ]);
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 記録されたクリアを、それより前に送出されたリクエスト（flight）の結果で消費しないこと。
  it('does not consume a recorded clear from a flight dispatched before it', async () => {
    let resolveStale: ((value: { pendingPrompts: [] }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    let resolveResubmit: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveResubmit = resolve;
        }),
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('cancel me');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // A refresh dispatched before the admission, parked: its snapshot
      // cannot list a prompt the daemon has not been asked about yet.
      //
      // 日本語
      // 受理より前に送出され、保留された（parked）リフレッシュ。デーモンにまだ問い合わせていない
      // プロンプトを、そのスナップショットが含むことはあり得ない。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveStale = resolve;
            }),
        );
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The user clears the row, then the connection drops, so the body's
      // confirming refresh is skipped and it records the clear for the next
      // snapshot that can actually prove something.
      //
      // 日本語
      // ユーザーが行をクリアし、その後接続が切れる。送信処理本体の確認リフレッシュはスキップされ、
      // 本当に何かを証明できる次のスナップショットのためにクリアを記録しておく。
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        connected: false,
      });
      await act(async () => {
        resolveResubmit?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The stale flight lands. It was dispatched before the clear was
      // recorded, so its empty snapshot is not evidence that the daemon
      // dropped the prompt — it must not consume the record.
      //
      // 日本語
      // 古いリクエストの応答が届く。これはクリアの記録より前に送出されたので、空のスナップショットは
      // デーモンがプロンプトを捨てた証拠にならず、記録を消費してはならない。
      await act(async () => {
        resolveStale?.({ pendingPrompts: [] });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      // Reconnect with a snapshot that lists the prompt still queued: now the
      // recorded clear has positive evidence and must be applied.
      //
      // 日本語
      // プロンプトがまだキューにあると示すスナップショットとともに再接続する。ここで記録されたクリアに
      // 肯定的な証拠が得られたので、適用しなければならない。
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            text: 'cancel me',
            queuedAt: Date.now(),
            state: 'queued' as const,
            originatorClientId: CLIENT_ID,
          },
        ],
      });
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: クリアより前に送出されたリクエストの結果で、クリアした行を復活させないこと。
  it('does not resurrect a cleared row from the flight that predates the clear', async () => {
    let resolveStale:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
            originatorClientId: string;
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    let resolveResubmit: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveResubmit = resolve;
        }),
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('cancel me');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveStale = resolve;
            }),
        );
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        connected: false,
      });
      await act(async () => {
        resolveResubmit?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The stale flight's snapshot DOES list the prompt as queued, and this
      // client owns it. Skipping the record is not enough: the same pass goes
      // on to sync, and with no local row and nothing suppressing the id it
      // would materialize the row the user just cleared — and stay that way
      // for as long as the client is disconnected, since every later refresh
      // is skipped.
      //
      // 日本語
      // 古いリクエストのスナップショットは、プロンプトをキュー済みとして「確かに」含み、このクライアントが所有者である。
      // 記録をスキップするだけでは不十分: 同じ処理がそのまま同期へ進み、ローカル行も ID の抑制も無いため、
      // ユーザーがクリアしたばかりの行を実体化してしまう。しかも切断中は後続のリフレッシュがすべてスキップされるので、
      // その状態がずっと続く。
      await act(async () => {
        resolveStale?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'cancel me',
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      // The record survived the stale pass, so the reconnect still cancels it.
      // 記録は古い処理を生き延びたので、再接続時にやはり取り消しが行われる。
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            text: 'cancel me',
            queuedAt: Date.now(),
            state: 'queued' as const,
            originatorClientId: CLIENT_ID,
          },
        ],
      });
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 決着済みのプロンプトを、その確認スナップショットを理由に再エコーしないこと。
  it('does not re-echo a settled prompt from its confirming snapshot', async () => {
    let resolveConfirm:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    const fileText = '@docs/notes.txt';
    const text = `${fileText} explain this`;
    const annotation = {
      type: 'reference' as const,
      start: 0,
      end: fileText.length,
      text: fileText,
      reference: {
        id: 'file:docs/notes.txt',
        kind: 'file' as const,
        value: 'docs/notes.txt',
      },
    };
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    let resolveResubmit: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveResubmit = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(text, undefined, undefined, undefined, [annotation]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // While the admission is still in flight, a snapshot binds the row by
      // its exact rendered text.
      //
      // 日本語
      // 受理が送信中の間に、スナップショットが表示テキストの完全一致で行を紐付ける。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text,
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts[0]?.serverPromptId).toBe(
        'prompt-1',
      );
      // The prompt starts and the bound row echoes it. Because the source is a
      // bound row, the handler writes no re-read marker for the submit body.
      //
      // 日本語
      // プロンプトが開始され、紐付け済みの行がそれをエコーする。元が紐付け済み行なので、
      // ハンドラーは送信処理本体のための「再読込マーカー」を書かない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: { sessionId: 'session-a', promptId: 'prompt-1', text },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      // The user stops the turn: the settle clears the displayed marker,
      // records the prompt as settled and drops the row.
      //
      // 日本語
      // ユーザーがターンを停止する: 決着処理が表示済みマーカーを消し、プロンプトを決着済みとして記録して行を除去する。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              stopReason: 'cancelled',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The admission lands at last, and its confirming snapshot was served
      // before the cancel, so it still reports the prompt as running.
      //
      // 日本語
      // 受理がようやく届く。その確認スナップショットは取り消し前に返されたものなので、まだ実行中と報告している。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveConfirm = resolve;
            }),
        );
        resolveResubmit?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      await act(async () => {
        resolveConfirm?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text,
              queuedAt: Date.now(),
              state: 'running' as const,
            },
          ],
        });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // Neither dedupe marker survives a settle, so the arm that echoes the
      // body's own payload for a running prompt has to consult the settled
      // set itself — otherwise the message renders twice above a cancelled
      // turn.
      //
      // 日本語
      // どちらの重複防止（dedupe）マーカーも決着後には残らない。したがって、実行中プロンプトに対して
      // 送信処理本体自身のペイロードをエコーする分岐は、決着済みセットを自分で確認しなければならない。
      // そうしないと、取り消されたターンの上にメッセージが 2 回表示される。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        text,
        undefined,
        { promptId: 'prompt-1', inputAnnotations: [annotation] },
        undefined,
      );
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 表示が同じになる添付付きプロンプトを、テキスト行が横取り（claim）しないこと。
  it('does not let a text row claim an attachment prompt that renders alike', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementation(
      () => new Promise<{ promptId: string }>(() => {}),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('continue', [
            { data: 'QUFB', media_type: 'image/png' },
          ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        harness.result().enqueuePrompt('continue');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toHaveLength(2);
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-a',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-a',
              text: 'continue',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The daemon renders the attachment message as its caption, so the two
      // rows are indistinguishable by rendered text — and the started event
      // carries no content, so the matcher cannot see the attachment row at
      // all. A count of one is therefore not evidence of uniqueness: degrade
      // to no echo instead of appending the text row under the attachment
      // prompt's id, which loses the image and duplicates the caption when
      // the text row's own prompt starts. Each body echoes its own row once
      // its admission resolves.
      //
      // 日本語
      // デーモンは添付付きメッセージをそのキャプション（本文）として表示するので、2 つの行は表示テキストでは区別できない。
      // しかも started イベントは内容（content）を持たないため、マッチャーには添付行がまったく見えない。
      // したがって「候補が 1 件」は一意性の証拠にならない。テキスト行を添付プロンプトの ID でエコーすると、
      // 画像が失われ、テキスト行自身のプロンプトが開始したときにキャプションが重複する。だから「エコーしない」に落とす。
      // 各送信処理本体は、自分の受理が解決した時点で自分の行をエコーする。
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 1 つのプレースホルダープロンプトが 2 つの画像行の両方に一致するとき、どちらも紐付けないこと。
  it('leaves rival image rows unbound when one placeholder prompt matches both', async () => {
    const image = { data: 'aGVsbG8=', media_type: 'image/png' };
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementation(
      () => new Promise<{ promptId: string }>(() => {}),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // An ordinary idle submission stays unflagged; both rows carry the
      // same payload, so uniqueness alone can refuse the bind.
      //
      // 日本語
      // 通常のアイドル時送信にはフラグが付かない。両方の行が同じペイロードを持つので、一意性だけで紐付けを拒否できる。
      await harness.render({
        streamingState: 'idle',
        sessionHasActivePrompt: false,
      });
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toHaveLength(2);
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // Two rows could own the one placeholder prompt: neither may claim it.
      // 2 つの行がその 1 つのプレースホルダープロンプトの持ち主であり得る: どちらも横取りしてはならない。
      const rivalRows = harness.result().queuedPrompts;
      expect(rivalRows).toHaveLength(2);
      expect(rivalRows.every((row) => row.serverState === 'submitting')).toBe(
        true,
      );
      expect(rivalRows.every((row) => row.serverPromptId === undefined)).toBe(
        true,
      );
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 送信元（originator）の無いプレースホルダープロンプトに、画像フォールバックを紐付けないこと。
  it('does not bind an image fallback to an originator-less placeholder prompt', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementation(
      () => new Promise<{ promptId: string }>(() => {}),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        // A prompt submitted without a client id renders the same '[image]'
        // placeholder; the relaxed route must not claim it for our row.
        //
        // 日本語
        // クライアント ID なしで送られたプロンプトも同じ '[image]' プレースホルダーで表示される。
        // 緩めた照合ルートでそれを自分の行のものとして横取りしてはならない。
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-foreign',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      const originlessRows = harness.result().queuedPrompts;
      expect(originlessRows).toHaveLength(1);
      expect(originlessRows[0]).toEqual(
        expect.objectContaining({ text: '', serverState: 'submitting' }),
      );
      expect(originlessRows[0]?.serverPromptId).toBeUndefined();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ファイル付きのフォールバックを、その画像だけを持つプロンプトに紐付けないこと。
  it('does not bind a file-bearing fallback to a prompt carrying only its image', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementation(
      () => new Promise<{ promptId: string }>(() => {}),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(
            '',
            [{ data: 'aGVsbG8=', media_type: 'image/png' }],
            [{ name: 'notes.md', media_type: 'text/markdown' }],
          );
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      const attachmentRows = harness.result().queuedPrompts;
      expect(attachmentRows).toHaveLength(1);
      expect(attachmentRows[0]).toEqual(
        expect.objectContaining({ text: '', serverState: 'submitting' }),
      );
      await act(async () => {
        // Every other term of the matcher accepts this pair — the same
        // originator, a text-less row, the placeholder rendering, a fully
        // hydrated image byte-identical to the row's — so the only thing
        // refusing the bind is the row's file, which the snapshot route
        // cannot compare against a server-side attachment reference.
        //
        // 日本語
        // マッチャーの他の条件はすべてこの組を受け入れる（同じ送信元、本文なしの行、プレースホルダー表示、
        // 行の画像とバイト単位で同一の実体化済み画像）。紐付けを拒否する唯一の理由は行のファイルであり、
        // スナップショット経由ではサーバー側の添付参照とファイルを比較できない。
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-earlier',
              text: '[image]',
              content: [
                {
                  type: 'image',
                  data: 'aGVsbG8=',
                  mimeType: 'image/png',
                },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      const earlierRows = harness.result().queuedPrompts;
      expect(earlierRows).toHaveLength(1);
      expect(earlierRows[0]).toEqual(
        expect.objectContaining({ text: '', serverState: 'submitting' }),
      );
      expect(earlierRows[0]?.serverPromptId).toBeUndefined();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 本文の無い画像行を、キャプション付きや画像枚数の多いプロンプト（%s）に紐付けないこと。
  it.each([
    [
      'a prompt that renders a caption',
      'look at this',
      [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
    ],
    [
      'a prompt carrying two images',
      '[image]',
      [
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
        { type: 'image', data: 'QUFB', mimeType: 'image/png' },
      ],
    ],
  ])(
    'does not bind a blank image row to %s',
    async (_label, serverText, serverContent) => {
      sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
        (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
          opts?.onAdmissionStarted?.();
          return Promise.resolve({ accepted: false, reason: 'session_idle' });
        },
      );
      sdkMock.actions.submitPrompt.mockImplementation(
        () => new Promise<{ promptId: string }>(() => {}),
      );
      const harness = createHarness();
      try {
        await harness.render({
          streamingState: 'responding',
          sessionHasActivePrompt: true,
        });
        await act(async () => {
          harness
            .result()
            .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
          for (let i = 0; i < 4; i++) await Promise.resolve();
        });
        expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
        await act(async () => {
          // The snapshot holds a single candidate, so the ambiguity gate
          // cannot be what refuses this bind. A blank row owns a placeholder
          // rendering only, and its one image proves ownership only of a
          // one-image payload — a captioned prompt is a different message,
          // and a longer payload is not the row's.
          //
          // 日本語
          // スナップショットの候補は 1 件だけなので、曖昧さのゲートが拒否の理由ではない。本文が空の行が持ち主になれるのは
          // プレースホルダー表示だけで、画像 1 枚の行が所有を証明できるのは画像 1 枚のペイロードだけ。
          // キャプション付きのプロンプトは別メッセージであり、より長いペイロードもこの行のものではない。
          sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
            pendingPrompts: [
              {
                promptId: 'prompt-earlier',
                text: serverText,
                content: serverContent,
                queuedAt: Date.now(),
                state: 'queued' as const,
                originatorClientId: CLIENT_ID,
              },
            ],
          });
          sdkMock.publishPendingEvents([
            {
              type: 'pending_prompt_started',
              promptId: 'prompt-other',
              originatorClientId: 'client-other',
              data: {
                sessionId: 'session-a',
                promptId: 'prompt-other',
                text: 'someone else',
              },
            },
          ]);
          for (let i = 0; i < 4; i++) await Promise.resolve();
        });
        const rows = harness.result().queuedPrompts;
        expect(rows).toHaveLength(1);
        expect(rows[0]?.serverPromptId).toBeUndefined();
        expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
        expect(harness.reportError).not.toHaveBeenCalled();
      } finally {
        await harness.dispose();
      }
    },
  );

  // 【補足】検証内容: フラグ付きの画像行を、別の送信中プロンプトの ID でエコーしないこと。
  it('does not echo a flagged image row under another in-flight prompt', async () => {
    const flaggedImage = { data: 'QkJC', media_type: 'image/png' };
    const ordinaryImage = { data: 'QUFB', media_type: 'image/png' };
    let resolveOrdinary: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(() => new Promise<{ promptId: string }>(() => {}))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOrdinary = resolve;
          }),
      );
    const harness = createHarness();
    try {
      // The first image enqueue is idle-refused and resubmitted flagged; its
      // admission stays in flight.
      //
      // 日本語
      // 最初の画像の enqueue はアイドルで拒否され、フラグ付きで再送信される。その受理は送信中のまま。
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('', [flaggedImage]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // The second image enqueue takes the ordinary path, also still in
      // flight.
      //
      // 日本語
      // 2 つ目の画像の enqueue は通常経路を通り、こちらも送信中のまま。
      await harness.render({
        streamingState: 'idle',
        sessionHasActivePrompt: false,
      });
      await act(async () => {
        harness.result().enqueuePrompt('', [ordinaryImage]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      expect(harness.result().queuedPrompts).toHaveLength(2);
      // The ordinary row's prompt starts: the started event carries no
      // content, so neither attachment row can claim it by the shared
      // '[image]' rendering — least of all the flagged one, whose flag is
      // not an identity.
      //
      // 日本語
      // 通常行のプロンプトが開始する: started イベントは内容を持たないので、共通の '[image]' 表示を根拠に
      // どちらの添付行もそれを横取りできない。特にフラグ付きの行は、フラグが身元（identity）ではないので不可。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-ord',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-ord',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        resolveOrdinary?.({ promptId: 'prompt-ord' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The ordinary row echoes under its own admission id with its own
      // image; the flagged row's image never enters the transcript.
      //
      // 日本語
      // 通常行は自分の受理 ID と自分の画像でエコーされ、フラグ付き行の画像はトランスクリプトに入らない。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'QUFB', mimeType: 'image/png' }],
        { promptId: 'prompt-ord' },
        undefined,
      );
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 2 つのプレースホルダープロンプトが両方とも画像行に一致するとき、行を未紐付けのままにすること。
  it('leaves an image row unbound when two placeholder prompts both match it', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementation(
      () => new Promise<{ promptId: string }>(() => {}),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        // Two identical placeholder prompts of ours are queued: the row
        // cannot tell which one it owns, so it must claim neither and wait
        // for its own id-binding.
        //
        // 日本語
        // 自分の同一プレースホルダープロンプトが 2 つキューされている。行はどちらが自分のものか分からないので、
        // どちらも横取りせず、自分の ID による紐付けを待たなければならない。
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
            {
              promptId: 'prompt-2',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      const ambiguousRows = harness.result().queuedPrompts;
      expect(ambiguousRows).toHaveLength(1);
      expect(ambiguousRows[0]).toEqual(
        expect.objectContaining({ text: '', serverState: 'submitting' }),
      );
      expect(ambiguousRows[0]?.serverPromptId).toBeUndefined();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 一致するスナップショット側のプロンプトが一部しか実体化（hydrate）されていないとき、
  // 画像行を未紐付けのままにすること。
  it('leaves an image row unbound when the matching snapshot prompt is partially hydrated', async () => {
    const image = { data: 'aGVsbG8=', media_type: 'image/png' };
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () => new Promise<{ promptId: string }>(() => {}),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        canInjectMidTurnMedia: false,
      });
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      await act(async () => {
        // The snapshot prompt lost its second image to a 404: its content is
        // silently shortened to the surviving image plus the degradation
        // placeholder, so it cannot prove ownership of the row's payload.
        //
        // 日本語
        // スナップショットのプロンプトは 404 で 2 枚目の画像を失った。内容は黙って「残った画像 + 劣化を示す
        // プレースホルダー」に短縮されているので、行のペイロードの所有を証明できない。
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-p2',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
                {
                  type: 'text',
                  text: '[Attachment is no longer available]',
                },
              ],
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      const rows = harness.result().queuedPrompts;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual(
        expect.objectContaining({ text: '', serverState: 'submitting' }),
      );
      expect(rows[0]?.serverPromptId).toBeUndefined();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
      await act(async () => {
        // A transient hydration failure leaves the second image as a raw
        // unhydrated reference: the surviving image matches the row's byte
        // for byte, so only the unhydrated-media refusal keeps this
        // different message from claiming the row.
        //
        // 日本語
        // 一時的な実体化失敗で、2 枚目の画像は未実体化の生の参照のまま残る。残った画像は行のものとバイト単位で一致するので、
        // この別メッセージが行を横取りするのを防いでいるのは「未実体化メディアは拒否」というルールだけである。
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-p2',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
                {
                  type: 'image',
                  attachmentId: 'media-2',
                  mimeType: 'image/png',
                  size: 3,
                },
              ],
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      const unhydratedRows = harness.result().queuedPrompts;
      expect(unhydratedRows).toHaveLength(1);
      expect(unhydratedRows[0]?.serverPromptId).toBeUndefined();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 未紐付けの画像フォールバックの横に、他クライアントのプレースホルダープロンプトを実体化して表示すること。
  it('materializes a foreign placeholder prompt beside an unbound image fallback', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const followUp = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        content: Array<{ type: string; data: string; mimeType: string }>;
        queuedAt: number;
        state: 'queued';
        originatorClientId?: string;
      }>;
    }>();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockRejectedValueOnce(
          new Error('pending snapshot unavailable'),
        );
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => followUp.promise,
        );
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      const stuckRows = harness.result().queuedPrompts;
      expect(stuckRows).toHaveLength(1);
      expect(stuckRows[0]).toEqual(
        expect.objectContaining({ text: '', serverState: 'submitting' }),
      );
      expect(stuckRows[0]?.serverPromptId).toBeUndefined();
      await act(async () => {
        followUp.resolve({
          pendingPrompts: [
            {
              promptId: 'prompt-other',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued',
              originatorClientId: 'client-other',
            },
          ],
        });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The foreign prompt provably is not a duplicate of the stuck row, so
      // the attachment suppression must not hide it: the daemon holds it
      // queued in this session and the panel must show it.
      //
      // 日本語
      // 他クライアントのプロンプトは、行き詰まった行の重複ではないことが確実なので、添付による抑制でそれを隠してはならない。
      // デーモンはこのセッションのキューにそれを保持しており、パネルに表示しなければならない。
      const materializedRows = harness.result().queuedPrompts;
      expect(materializedRows).toHaveLength(2);
      expect(materializedRows[0]).toEqual(
        expect.objectContaining({ text: '', serverState: 'submitting' }),
      );
      expect(materializedRows[0]?.serverPromptId).toBeUndefined();
      expect(materializedRows[1]).toEqual(
        expect.objectContaining({
          text: '[image]',
          serverPromptId: 'prompt-other',
          serverState: 'queued',
        }),
      );
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 2 つのアイドル時フォールバックが同時に確認するとき、確認用リフレッシュの回数に上限があること
  // （無限リトライでデーモンに負荷をかけない）。
  it('bounds confirmation refreshes when two idle fallbacks confirm concurrently', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    let resolveSecond: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    // Macrotask-separated snapshots: two confirmation bodies retrying
    // against the shared sequence counter supersede each other forever,
    // so an unbounded retry storms the daemon and never binds the rows.
    // The rows are image-identical, so no rendered text can bind them —
    // only each body's id-binding can.
    //
    // 日本語
    // マクロタスク（setTimeout 等で区切られる処理単位）ごとに分かれたスナップショット: 共有のシーケンスカウンターに
    // 対して再試行する 2 つの確認処理は、互いを永遠に追い越し合う。そのため無制限の再試行はデーモンに
    // リクエストの嵐を起こし、行は決して紐付かない。行は画像が同一なので表示テキストでは紐付けられず、
    // 紐付けできるのは各送信処理本体の ID による紐付けだけ。
    sdkMock.actions.getPendingPrompts.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                pendingPrompts: [
                  {
                    promptId: 'prompt-1',
                    text: '[image]',
                    content: [
                      {
                        type: 'image',
                        data: 'aGVsbG8=',
                        mimeType: 'image/png',
                      },
                    ],
                    queuedAt: Date.now(),
                    state: 'queued' as const,
                    originatorClientId: CLIENT_ID,
                  },
                  {
                    promptId: 'prompt-2',
                    text: '[image]',
                    content: [
                      {
                        type: 'image',
                        data: 'aGVsbG8=',
                        mimeType: 'image/png',
                      },
                    ],
                    queuedAt: Date.now(),
                    state: 'queued' as const,
                    originatorClientId: CLIENT_ID,
                  },
                ],
              }),
            5,
          ),
        ),
    );
    const image = { data: 'aGVsbG8=', media_type: 'image/png' };
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      await act(async () => {
        resolveFirst?.({ promptId: 'prompt-1' });
        resolveSecond?.({ promptId: 'prompt-2' });
      });
      // Adaptive wait on the end state instead of a fixed sleep: each
      // iteration's act commits the pending renders, so a slow runner
      // extends the wait rather than failing, while a retry storm still
      // trips the call-count assertion below.
      //
      // 日本語
      // 固定時間の sleep ではなく、終了状態を適応的に待つ。各反復の act が保留中の描画をコミットするので、
      // 遅い実行環境では待ち時間が延びるだけで失敗せず、一方で再試行の嵐が起きれば下の呼び出し回数の検証で検出できる。
      let boundIds: Array<string | undefined> = [];
      for (let i = 0; i < 100; i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        boundIds = harness
          .result()
          .queuedPrompts.map((row) => row.serverPromptId);
        if (boundIds.length === 2 && boundIds.every(Boolean)) break;
      }
      expect(sdkMock.actions.getPendingPrompts.mock.calls.length).toBeLessThan(
        8,
      );
      const rows = harness.result().queuedPrompts;
      expect(rows.map((row) => row.serverPromptId).sort()).toEqual([
        'prompt-1',
        'prompt-2',
      ]);
      expect(rows.every((row) => row.serverState === 'queued')).toBe(true);
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 受理より古いスナップショットで再送信を確認（紐付け）しないこと。
  it('does not confirm a resubmission with a snapshot older than its admission', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    let resolveSecond: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const staleConfirmation = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        queuedAt: number;
        state: 'queued';
      }>;
    }>();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('first');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        harness.result().enqueuePrompt('second');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // The first body's confirmation GET is parked in flight when the
      // second body's admission resolves, so the second body can only share
      // a snapshot dispatched before its own admission — one that cannot
      // list its prompt.
      //
      // 日本語
      // 1 つ目の本体の確認 GET が送信中のまま保留されている間に、2 つ目の本体の受理が解決する。
      // 2 つ目の本体が共有できるのは自分の受理より前に送出されたスナップショットだけで、そこには自分のプロンプトは含まれ得ない。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => staleConfirmation.promise,
        );
        resolveFirst?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        resolveSecond?.({ promptId: 'prompt-2' });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        staleConfirmation.resolve({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'first',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        // The second body must wait the stale flight out and confirm against
        // a fresh snapshot that does list its prompt.
        //
        // 日本語
        // 2 つ目の本体は古いリクエストが終わるのを待ち、自分のプロンプトを含む新しいスナップショットで確認しなければならない。
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'first',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
            {
              promptId: 'prompt-2',
              text: 'second',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'first',
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
        expect.objectContaining({
          text: 'second',
          serverPromptId: 'prompt-2',
          serverState: 'queued',
        }),
      ]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: セッションのミラーがアイドルを示していても、アイドルで拒否された再送信を確認すること。
  it('confirms an idle-rejected resubmission even when the session mirror reads idle', async () => {
    let resolveSubmit: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('idle race follow-up');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The browser renders idle before the resubmission resolves, while the
      // daemon queued the prompt behind another turn: the confirmation must
      // not key on the client's own lagging activity mirror.
      //
      // 日本語
      // 再送信が解決する前にブラウザはアイドルを表示するが、デーモンはプロンプトを別のターンの後ろにキューしている。
      // 確認処理は、遅れているクライアント自身のアクティビティミラーを根拠にしてはならない。
      await harness.render({
        streamingState: 'idle',
        sessionHasActivePrompt: false,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'idle race follow-up',
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        resolveSubmit?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'idle race follow-up',
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
      ]);
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 1 つ目の本体の古いリクエストが解決しても、2 つ目の本体が紐付けた行を残すこと。
  it("keeps the second body's bound row when the first body's stale flight resolves", async () => {
    const parked = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        content: Array<{ type: string; data: string; mimeType: string }>;
        queuedAt: number;
        state: 'queued';
        originatorClientId: string;
      }>;
    }>();
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(() => Promise.resolve({ promptId: 'prompt-1' }))
      .mockImplementationOnce(() => Promise.resolve({ promptId: 'prompt-2' }));
    const image = { data: 'aGVsbG8=', media_type: 'image/png' };
    const queuedEntry = (promptId: string) => ({
      promptId,
      text: '[image]',
      content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
      queuedAt: Date.now(),
      state: 'queued' as const,
      originatorClientId: CLIENT_ID,
    });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        canInjectMidTurnMedia: false,
      });
      // Body 1 binds its row and its tail refresh dispatches a GET whose
      // snapshot predates body 2's admission.
      //
      // 日本語
      // 本体 1 が行を紐付け、その末尾のリフレッシュが GET を送出する。そのスナップショットは本体 2 の受理より古い。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => parked.promise,
        );
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(
        harness
          .result()
          .queuedPrompts.some((row) => row.serverPromptId === 'prompt-1'),
      ).toBe(true);
      // Body 2 binds prompt-2 while that GET is still in flight.
      // その GET がまだ送信中の間に、本体 2 が prompt-2 を紐付ける。
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      const boundRowId = harness
        .result()
        .queuedPrompts.find((row) => row.serverPromptId === 'prompt-2')?.id;
      expect(boundRowId).toBeDefined();
      await act(async () => {
        parked.resolve({ pendingPrompts: [queuedEntry('prompt-1')] });
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [queuedEntry('prompt-1'), queuedEntry('prompt-2')],
        });
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      // The stale snapshot must not splice out the row body 2 just bound:
      // that same local row has to survive, since a rematerialized
      // replacement carries a new id and a summary-only payload.
      //
      // 日本語
      // 古いスナップショットは、本体 2 が紐付けたばかりの行を取り除いてはならない。同じローカル行が残る必要がある。
      // 作り直した代替行は新しい ID と要約のみのペイロードしか持たないからである。
      expect(
        harness
          .result()
          .queuedPrompts.some(
            (row) => row.id === boundRowId && row.serverPromptId === 'prompt-2',
          ),
      ).toBe(true);
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 同一の 2 つのアイドル時フォールバックがキューされたとき、ローカルの重複行を除去すること。
  it('drops the local duplicate when two identical idle fallbacks queue', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    let resolveSecond: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('continue');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        harness.result().enqueuePrompt('continue');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // Neither local row can be told apart by text, so the refresh binds
      // neither and materializes one row per daemon prompt; each submit body
      // then has to drop its own unbound duplicate, or the message shows twice
      // and no later refresh can clear the copy that never bound.
      //
      // 日本語
      // どちらのローカル行もテキストで区別できないので、リフレッシュはどちらも紐付けず、デーモンのプロンプトごとに 1 行ずつ実体化する。
      // すると各送信処理本体が自分の未紐付けの重複行を除去しなければならない。さもないとメッセージが 2 回表示され、
      // 紐付かなかったコピーを後のリフレッシュで消すこともできない。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
            {
              promptId: 'prompt-2',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        resolveFirst?.({ promptId: 'prompt-1' });
        resolveSecond?.({ promptId: 'prompt-2' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      const rows = harness.result().queuedPrompts;
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.serverPromptId).sort()).toEqual([
        'prompt-1',
        'prompt-2',
      ]);
      expect(rows.every((row) => row.serverState === 'queued')).toBe(true);
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // Both surviving rows are summary-only, so neither can echo: when the
      // daemon starts each prompt, the transcript copy has to come from the
      // payload the dropped row's submit body still holds.
      //
      // 日本語
      // 残った 2 行はどちらも要約のみなのでエコーできない。デーモンが各プロンプトを開始したとき、
      // トランスクリプト用のコピーは、除去された行の送信処理本体がまだ保持しているペイロードから作る必要がある。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'continue',
            },
          },
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-2',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-2',
              text: 'continue',
            },
          },
        ]);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(2);
      expect(
        harness.store.appendLocalUserMessage.mock.calls.map((call) => call[2]),
      ).toEqual([{ promptId: 'prompt-1' }, { promptId: 'prompt-2' }]);
      expect(
        harness.store.appendLocalUserMessage.mock.calls.every(
          (call) => call[0] === 'continue',
        ),
      ).toBe(true);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同一の 2 つの画像アイドル時フォールバックを、デーモンのプロンプト ID で紐付けること。
  it('binds two identical image idle fallbacks by daemon prompt id', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    let resolveSecond: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      const image = { data: 'aGVsbG8=', media_type: 'image/png' };
      await act(async () => {
        harness.result().enqueuePrompt('dup', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        harness.result().enqueuePrompt('dup', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // The rows are text-identical and both carry an image, so the snapshot
      // can neither bind them by text nor materialize rows for them; each
      // submit body must bind its own row by the id the daemon returned, or
      // the fall-through echoes the message and drops a prompt the daemon
      // still holds queued.
      //
      // 日本語
      // 行は本文が同一で両方とも画像を持つため、スナップショットはテキストで紐付けることも行を実体化することもできない。
      // 各送信処理本体がデーモンから返された ID で自分の行を紐付ける必要がある。さもないと最後の分岐（fall-through）が
      // メッセージをエコーし、デーモンがまだキューに保持しているプロンプトの行を除去してしまう。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'dup',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
            {
              promptId: 'prompt-2',
              text: 'dup',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        resolveFirst?.({ promptId: 'prompt-1' });
        resolveSecond?.({ promptId: 'prompt-2' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      const rows = harness.result().queuedPrompts;
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.serverPromptId).sort()).toEqual([
        'prompt-1',
        'prompt-2',
      ]);
      expect(rows.every((row) => row.serverState === 'queued')).toBe(true);
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 確認スナップショットの取得に失敗したとき、アイドル時フォールバックの行を送信中（submitting）のまま残すこと。
  it('keeps an idle fallback submitting when its confirmation snapshot fails', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockRejectedValueOnce(
          new Error('pending snapshot unavailable'),
        );
        harness.result().enqueuePrompt('uncertain fallback');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      // No snapshot, no verdict: the row stays submitting until a later sync
      // can bind it; nothing is echoed or deleted on uncertainty.
      //
      // 日本語
      // スナップショットが無ければ判定も無い。後の同期で紐付けられるまで行は送信中のまま。
      // 不確かな状況では何もエコーも削除もしない。
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'uncertain fallback',
          serverState: 'submitting',
          resubmittedAfterIdleRejection: true,
        }),
      ]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: アイドルによる拒否のあと、%s が変わっていたら（別セッション等へ）再送信しないこと。
  it.each([
    'holdQueuedPromptsLocally',
    'writeBlocked',
    'sessionId',
    'workspaceCwd',
  ] as const)(
    'does not submit an idle rejection across %s changes',
    async (changedOption) => {
      let rejectAdmission: (() => void) | undefined;
      sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
        (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
          new Promise((resolve) => {
            opts?.onAdmissionStarted?.();
            rejectAdmission = () =>
              resolve({ accepted: false, reason: 'session_idle' });
          }),
      );
      const harness = createHarness();
      try {
        await harness.render({ streamingState: 'responding' });
        await act(async () => {
          harness.result().enqueuePrompt('keep this follow-up');
        });
        await harness.render({
          streamingState: 'responding',
          [changedOption]:
            changedOption === 'sessionId'
              ? 'session-b'
              : changedOption === 'workspaceCwd'
                ? '/workspace-b'
                : true,
        });
        await act(async () => {
          rejectAdmission?.();
        });
        expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
        expect(harness.reportError).not.toHaveBeenCalled();
        if (changedOption === 'sessionId' || changedOption === 'workspaceCwd') {
          expect(harness.result().queuedPrompts).toEqual([]);
        } else {
          expect(harness.result().queuedPrompts).toEqual([
            expect.objectContaining({
              text: 'keep this follow-up',
              midTurnMessageId: undefined,
              midTurnState: undefined,
            }),
          ]);
        }
      } finally {
        await harness.dispose();
      }
    },
  );

  // 【補足】検証内容: セッションがアイドルになったため拒否された明示的な挿入は、通常送信として送ること。
  it('submits an explicit insert rejected because the session became idle', async () => {
    let rejectAdmission: (() => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
        new Promise((resolve) => {
          opts?.onAdmissionStarted?.();
          rejectAdmission = () =>
            resolve({ accepted: false, reason: 'session_idle' });
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('held follow-up');
      });
      await harness.render({
        streamingState: 'responding',
        holdQueuedPromptsLocally: false,
      });
      let insertion!: Promise<void>;
      act(() => {
        insertion = harness.result().insertQueuedPrompt(1);
      });
      await act(async () => {
        rejectAdmission?.();
        await insertion;
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
        'held follow-up',
        expect.objectContaining({ sessionId: 'session-a' }),
      );
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'held follow-up',
        undefined,
        { promptId: 'prompt-1' },
        undefined,
      );
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: セッション変更後に、遅れたアイドル時フォールバックをエコー（追記）しないこと。
  it('does not append a delayed idle fallback after the session changes', async () => {
    let resolvePending: ((value: { pendingPrompts: [] }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        sessionId: 'session-a',
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('delayed fallback');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      await harness.render({
        sessionId: 'session-b',
        streamingState: 'responding',
      });
      // A deferred snapshot is outstanding: without this the optional call
      // below would silently resolve nothing and the test would pin nothing.
      //
      // 日本語
      // 遅延させたスナップショットが未解決のまま。これが無いと下の任意の呼び出しは何も解決せず、テストが何も固定（pin）しなくなる。
      expect(resolvePending).toBeDefined();
      await act(async () => {
        resolvePending?.({ pendingPrompts: [] });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ユーザーが離れたセッションに対して、キューされたリフレッシュを再送出しないこと。
  it('does not redispatch a queued refresh for a session the user left', async () => {
    const parked = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        queuedAt: number;
        state: 'queued';
      }>;
    }>();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        sessionId: 'session-a',
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      // Park the GET a started event dispatches; the flagged resubmission's
      // confirmation finds that flight older than its admission and waits it
      // out.
      //
      // 日本語
      // started イベントが送出する GET を保留する。フラグ付き再送信の確認処理は、そのリクエストが自分の受理より古いと判断して終わるのを待つ。
      sdkMock.actions.getPendingPrompts.mockImplementationOnce(
        () => parked.promise,
      );
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'other turn',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      await act(async () => {
        harness.result().enqueuePrompt('follow-up');
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      const callsBeforeSwitch =
        sdkMock.actions.getPendingPrompts.mock.calls.length;
      // The user switches sessions while the parked flight is still out.
      // 保留中のリクエストがまだ返っていない間に、ユーザーがセッションを切り替える。
      sdkMock.ownerVersion += 1;
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'b-1',
            text: 'queued in B',
            queuedAt: Date.now(),
            state: 'queued' as const,
            originatorClientId: CLIENT_ID,
          },
        ],
      });
      await harness.render({
        sessionId: 'session-b',
        streamingState: 'idle',
        sessionHasActivePrompt: false,
      });
      await act(async () => {
        parked.resolve({ pendingPrompts: [] });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The waiting confirmation must not dispatch a fresh GET against the
      // abandoned session when the stale flight settles.
      //
      // 日本語
      // 古いリクエストが終わっても、待機中の確認処理は放棄されたセッションに対して新しい GET を送ってはならない。
      const laterSessionACalls =
        sdkMock.actions.getPendingPrompts.mock.calls.filter(
          (call, index) =>
            index >= callsBeforeSwitch &&
            (call[0] as { sessionId?: string } | undefined)?.sessionId ===
              'session-a',
        );
      expect(laterSessionACalls).toEqual([]);
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          serverPromptId: 'b-1',
          serverState: 'queued',
        }),
      ]);
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 接続が切れた後に、キューされたリフレッシュを再送出しないこと。
  it('does not redispatch a queued refresh after the connection drops', async () => {
    const parked = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        queuedAt: number;
        state: 'queued';
      }>;
    }>();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      // Park the GET a started event dispatches; the flagged resubmission's
      // confirmation finds that flight older than its admission and waits it
      // out.
      //
      // 日本語
      // started イベントが送出する GET を保留する。フラグ付き再送信の確認処理は、そのリクエストが自分の受理より古いと判断して終わるのを待つ。
      sdkMock.actions.getPendingPrompts.mockImplementationOnce(
        () => parked.promise,
      );
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'other turn',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      await act(async () => {
        harness.result().enqueuePrompt('follow-up');
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      const callsBeforeDrop =
        sdkMock.actions.getPendingPrompts.mock.calls.length;
      // The connection drops while the parked flight is still out.
      // 保留中のリクエストがまだ返っていない間に、接続が切れる。
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        connected: false,
      });
      await act(async () => {
        parked.resolve({ pendingPrompts: [] });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The waiting confirmation must not dispatch a fresh GET against a
      // dead connection when the stale flight settles.
      //
      // 日本語
      // 古いリクエストが終わっても、待機中の確認処理は切断済みの接続に対して新しい GET を送ってはならない。
      expect(sdkMock.actions.getPendingPrompts.mock.calls.length).toBe(
        callsBeforeDrop,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: スナップショット到着前にクリアされた遅延アイドル時フォールバックを、デーモンからも削除すること。
  it('removes a delayed idle fallback cleared before its snapshot arrives', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const deleteRequest = deferred<{ removed: boolean }>();
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () => deleteRequest.promise,
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('cleared fallback');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'cleared fallback',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      // The confirming sync materializes a row for the cleared prompt; it
      // must be dropped before the DELETE, not only when the DELETE resolves.
      //
      // 日本語
      // 確認の同期はクリアされたプロンプトの行を実体化する。それは DELETE が解決したときではなく、DELETE を送る前に除去しなければならない。
      expect(harness.result().queuedPrompts).toEqual([]);
      // A refresh landing mid-removal must not resurrect the cleared row.
      // 削除の途中で届いたリフレッシュが、クリアされた行を復活させてはならない。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'cleared fallback',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      await act(async () => {
        deleteRequest.resolve({ removed: true });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 削除が届く前にデーモンが開始した、クリア済みフォールバックをエコーすること。
  it('echoes a cleared fallback the daemon starts before its delete lands', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const deleteRequest = deferred<{ removed: boolean }>();
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () => deleteRequest.promise,
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('cleared fallback');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      // The confirming snapshot still lists the prompt queued, so the
      // cleared row's DELETE is licensed and dispatched.
      //
      // 日本語
      // 確認スナップショットにはまだプロンプトがキュー済みとして載っているので、クリアされた行の DELETE は許可され送出される。
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'cleared fallback',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      // The daemon starts the prompt before the DELETE lands: the started
      // event must still echo the message, not be swallowed by the pending
      // removal marker.
      //
      // 日本語
      // DELETE が届く前にデーモンがプロンプトを開始する: started イベントは保留中の削除マーカーに飲み込まれず、
      // メッセージをエコーしなければならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'cleared fallback',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        deleteRequest.resolve({ removed: false });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.store.appendLocalUserMessage.mock.calls[0]?.[0]).toBe(
        'cleared fallback',
      );
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: スナップショット到着前に開始した遅延アイドル時フォールバックを削除しないこと。
  it('does not remove a delayed idle fallback that started before its snapshot', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('started fallback');
        await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'started fallback',
            },
          },
        ]);
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'started fallback',
              queuedAt: Date.now(),
              state: 'running',
            },
          ],
        });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: スナップショットが実行中と報告する、クリア済みの遅延フォールバックを中断（abort）しないこと。
  it('does not abort a cleared delayed fallback the snapshot reports running', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    const onComplete = vi.fn();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness
          .result()
          .enqueuePrompt('running fallback', undefined, undefined, onComplete);
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'running fallback',
              queuedAt: Date.now(),
              state: 'running',
            },
          ],
        });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      // The daemon already runs this prompt: removing it would abort a live
      // turn, so the cleared row is left to the started/completed events.
      //
      // 日本語
      // デーモンは既にこのプロンプトを実行中。削除すると実行中のターンを中断してしまうので、クリアされた行は started/completed イベントに任せる。
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(onComplete).not.toHaveBeenCalled();
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
      });
      expect(onComplete).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: スナップショットがその開始より古い場合、クリア済みフォールバックを削除しないこと。
  it('does not delete a cleared fallback whose start its snapshot predates', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(() => Promise.resolve({ promptId: 'prompt-1' }))
      .mockImplementationOnce(() => new Promise(() => undefined));
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('cleared fallback');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      // A second message typed in the same window takes the same idle
      // fallback route; its unbound submitting row degrades the started
      // event's echo, so only the start marker records the start.
      //
      // 日本語
      // 同じ時間帯に入力された 2 つ目のメッセージも同じアイドル時フォールバック経路を通る。その未紐付けの送信中行が
      // started イベントのエコーを抑止するので、開始を記録するのは開始マーカーだけになる。
      await act(async () => {
        harness.result().enqueuePrompt('second fallback');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'cleared fallback',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        // Later snapshots report the prompt running: it really did start.
        // 後続のスナップショットはプロンプトを実行中と報告する: 本当に開始していた。
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'cleared fallback',
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        // The confirmation snapshot predates the start: it still lists the
        // prompt queued.
        //
        // 日本語
        // 確認スナップショットは開始より古く、まだプロンプトをキュー済みとして載せている。
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'cleared fallback',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The client already recorded the start: removing the prompt now
      // would abort the live turn, and the materialized row must not
      // resurrect the cleared draft either.
      //
      // 日本語
      // クライアントは既に開始を記録している。今プロンプトを削除すると実行中のターンが中断されるし、
      // 実体化された行がクリア済みの下書きを復活させてもいけない。
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'second fallback',
          serverState: 'submitting',
        }),
      ]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同期が表示済みプロンプト用に横取りしたキューの双子（twin）を削除しないこと。
  it('does not delete the queued twin the sync claimed for a displayed prompt', async () => {
    let resolveSubmit: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('continue');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The first of two identical sends starts while the resubmission of
      // the second is still in flight: it echoes into the transcript, and
      // its event refresh splices the still-unbound row out for it.
      //
      // 日本語
      // 同一の 2 回の送信のうち 1 回目が、2 回目の再送信がまだ送信中のうちに開始する。それはトランスクリプトにエコーされ、
      // そのイベントによるリフレッシュが、まだ未紐付けの行を 1 回目のために取り除く。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'continue',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      // The daemon then confirms the second send as its own queued prompt.
      // その後デーモンは、2 回目の送信を自分のキュー済みプロンプトとして確認する。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
            {
              promptId: 'prompt-2',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        resolveSubmit?.({ promptId: 'prompt-2' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The row vanished because the sync claimed it for the displayed
      // prompt, not because the user cleared it: the queued twin must
      // survive, and nothing may be deleted.
      //
      // 日本語
      // 行が消えたのは同期が表示済みプロンプトのために横取りしたからで、ユーザーがクリアしたからではない。
      // キュー済みの双子は残らなければならず、何も削除してはならない。
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'continue',
          serverPromptId: 'prompt-2',
          serverState: 'queued',
        }),
      ]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同期が表示済みの双子のために横取りした明示的な挿入を削除しないこと。
  it('does not delete an explicit insert the sync claimed for a displayed twin', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(() =>
      Promise.resolve({ accepted: false, reason: 'session_idle' }),
    );
    let resolveSubmit: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('continue');
        await Promise.resolve();
      });
      // An earlier identical send already started and echoed.
      // 先に送った同一内容のメッセージが既に開始し、エコーされている。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'continue',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      await harness.render({
        streamingState: 'responding',
        holdQueuedPromptsLocally: false,
      });
      let insertion!: Promise<void>;
      await act(async () => {
        insertion = harness.result().insertQueuedPrompt(1);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        await insertion;
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The confirmation snapshot lists the displayed twin as running and
      // the resubmitted insert as its own queued prompt.
      //
      // 日本語
      // 確認スナップショットは、表示済みの双子を実行中、再送信された挿入を自分のキュー済みプロンプトとして載せている。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
            {
              promptId: 'prompt-2',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        resolveSubmit?.({ promptId: 'prompt-2' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The insert row vanished because the sync claimed it for the
      // displayed prompt, not because the user cleared it: the queued twin
      // must survive, and nothing may be deleted.
      //
      // 日本語
      // 挿入行が消えたのは同期が表示済みプロンプトのために横取りしたからで、ユーザーがクリアしたからではない。
      // キュー済みの双子は残らなければならず、何も削除してはならない。
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'continue',
          serverPromptId: 'prompt-2',
          serverState: 'queued',
        }),
      ]);
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同期が表示済みの双子の横に未紐付けで残した通常の再送を削除しないこと。
  it('does not delete an ordinary resend the sync leaves unbound beside its displayed twin', async () => {
    const image = { data: 'aGVsbG8=', media_type: 'image/png' };
    let resolveSecond: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(() => Promise.resolve({ promptId: 'prompt-1' }))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        canInjectMidTurnMedia: false,
      });
      // The first send is admitted as prompt-1 and echoed when it starts;
      // every ambient snapshot lists it running with its hydrated image.
      //
      // 日本語
      // 1 回目の送信は prompt-1 として受理され、開始時にエコーされる。周囲のすべてのスナップショットは、
      // 実体化済みの画像付きで prompt-1 を実行中として載せる。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.result().queuedPrompts).toEqual([]);
      // The user sends the same image again while prompt-1 is still running;
      // its admission stays in flight...
      //
      // 日本語
      // prompt-1 の実行中に、ユーザーが同じ画像をもう一度送る。その受理は送信中のまま……
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // ...and a refresh resolving in that window lists only the displayed
      // prompt-1: an attachment row is never claimed or content-bound to a
      // displayed prompt, so the byte-identical row stays unbound and waits
      // for its own admission to bind it by id.
      //
      // 日本語
      // ……その間に解決したリフレッシュは表示済みの prompt-1 だけを載せている。添付行は表示済みプロンプトに
      // 横取りされることも内容で紐付けられることもないので、バイト単位で同一の行は未紐付けのまま、
      // 自分の受理による ID の紐付けを待つ。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          images: [image],
          serverState: 'submitting',
        }),
      ]);
      // The admission then resolves with its own prompt id: the row survived
      // and binds by that id, so nothing may be deleted and the prompt the
      // daemon admitted surfaces as itself.
      //
      // 日本語
      // その後、受理が自分のプロンプト ID で解決する。行は残っていてその ID で紐付くので、何も削除されず、
      // デーモンが受理したプロンプトはそれ自身として表示される。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
            {
              promptId: 'prompt-2',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        resolveSecond?.({ promptId: 'prompt-2' });
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          serverPromptId: 'prompt-2',
          serverState: 'queued',
        }),
      ]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同期が表示済みの双子の横で未横取りのまま残した再送が失敗したら、失敗を報告すること。
  it('reports a failed resend whose row the sync leaves unclaimed beside its displayed twin', async () => {
    const image = { data: 'aGVsbG8=', media_type: 'image/png' };
    let rejectSecond: ((error: Error) => void) | undefined;
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(() => Promise.resolve({ promptId: 'prompt-1' }))
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSecond = reject;
          }),
      );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        canInjectMidTurnMedia: false,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The refresh leaves the attachment row unbound beside the displayed
      // twin while the resend is in flight.
      //
      // 日本語
      // 再送が送信中の間、リフレッシュは表示済みの双子の横に添付行を未紐付けのまま残す。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          images: [image],
          serverState: 'submitting',
        }),
      ]);
      // The resend then fails: the row is gone without any user
      // cancellation, so the failure path still owns the draft.
      //
      // 日本語
      // その後、再送が失敗する。ユーザーは何も取り消していないので、失敗処理が引き続き下書き（の復元）を担う。
      await act(async () => {
        rejectSecond?.(new Error('upload failed'));
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([image]);
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同期が横取りした受理済みの送信について、キュー失敗を報告しないこと。
  it('does not report a queue failure for an admitted submission the sync claimed', async () => {
    let rejectSubmit: ((error: Error) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      (_text: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return new Promise((_resolve, reject) => {
          rejectSubmit = reject;
        });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'idle',
        sessionHasActivePrompt: false,
        canQueryMidTurn: false,
      });
      await act(async () => {
        harness.result().enqueuePrompt('hello');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The daemon admitted and started the prompt: the started event echoes
      // it and the refresh claims the unbound row for its displayed twin.
      //
      // 日本語
      // デーモンはプロンプトを受理して開始した: started イベントがそれをエコーし、リフレッシュは未紐付け行を表示済みの双子のために横取りする。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'hello',
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'hello',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.result().queuedPrompts).toEqual([]);
      // The POST then dies on the wire: the admission already started, so
      // the failure path must not report a false queue failure for a
      // message that is on screen and running.
      //
      // 日本語
      // その後 POST が通信路上で失敗する。受理は既に開始しているので、画面に表示され実行中のメッセージについて、
      // 失敗処理が誤った「キュー失敗」を報告してはならない。
      await act(async () => {
        rejectSubmit?.(new Error('transport lost after admission'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.reportError).not.toHaveBeenCalled();
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 送信元の無いスナップショットのプロンプトを、一致する未紐付け行に紐付けること。
  it('binds an originator-less snapshot prompt to a matching unbound row', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const followUp = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        queuedAt: number;
        state: 'queued';
      }>;
    }>();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockRejectedValueOnce(
          new Error('pending snapshot unavailable'),
        );
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => followUp.promise,
        );
        harness.result().enqueuePrompt('orphan text');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      const orphanRows = harness.result().queuedPrompts;
      expect(orphanRows).toHaveLength(1);
      expect(orphanRows[0]).toEqual(
        expect.objectContaining({
          text: 'orphan text',
          serverState: 'submitting',
        }),
      );
      expect(orphanRows[0]?.serverPromptId).toBeUndefined();
      await act(async () => {
        // The daemon omits the originator when the submitter had no client
        // id, which is still possibly ours: the exact-text route fails open.
        //
        // 日本語
        // 送信者がクライアント ID を持たないとき、デーモンは送信元を省略する。それでも自分のものの可能性はあるので、
        // テキスト完全一致のルートは「通す」側（fail open）に倒す。
        followUp.resolve({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'orphan text',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'orphan text',
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
      ]);
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 無関係なリフレッシュが確認処理と重なっても、クリアされたアイドル時フォールバックを削除すること。
  it('removes a cleared idle fallback when an unrelated refresh overlaps its confirmation', async () => {
    const confirmation = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        queuedAt: number;
        state: 'queued';
      }>;
    }>();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => confirmation.promise,
        );
        harness.result().enqueuePrompt('cleared fallback');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      // An unrelated started event dispatches its own refresh while the
      // confirmation snapshot is still in flight; the single-flight rule
      // makes it wait the confirmation out and re-dispatch after, and the
      // body's own refreshed snapshot is what licenses the DELETE.
      //
      // 日本語
      // 確認スナップショットが送信中の間に、無関係な started イベントが自分のリフレッシュを送出する。単一リクエスト
      // （single-flight）ルールにより、それは確認が終わるのを待ってから再送出される。DELETE を許可するのは、
      // 送信処理本体自身が取り直したスナップショットである。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'cleared fallback',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      await act(async () => {
        confirmation.resolve({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'cleared fallback',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledTimes(1);
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 別の操作が既に削除を担当しているクリア済みフォールバックを、二重に削除しないこと。
  it('does not delete a cleared fallback whose removal an action already owns', async () => {
    let resolveSubmit: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const deleteRequest = deferred<{ removed: boolean }>();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('contested fallback');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      // An unrelated refresh materializes a fresh row for the prompt the
      // daemon still holds queued, and the user deletes that row while the
      // resubmission is still in flight.
      //
      // 日本語
      // 無関係なリフレッシュが、デーモンがまだキューに保持しているプロンプトの新しい行を実体化し、
      // 再送信がまだ送信中の間にユーザーがその行を削除する。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'contested fallback',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      const materialized = harness.result().queuedPrompts;
      expect(materialized).toEqual([
        expect.objectContaining({
          text: 'contested fallback',
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
      ]);
      sdkMock.actions.removePendingPrompt.mockImplementationOnce(
        () => deleteRequest.promise,
      );
      await act(async () => {
        harness.result().removeQueuedPrompt(materialized[0]!.id);
        await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledTimes(1);
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'contested fallback',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        resolveSubmit?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The delete action already owns this removal: the confirmation branch
      // must not fire a second DELETE for the same prompt.
      //
      // 日本語
      // この削除は既に削除操作が担当している: 確認処理の分岐が同じプロンプトに 2 つ目の DELETE を送ってはならない。
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledTimes(1);
      expect(harness.reportError).not.toHaveBeenCalled();
      await act(async () => {
        deleteRequest.resolve({ removed: true });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 確認処理が行を除去するとき、所有する操作が決着中の行を残すこと。
  it('keeps a row whose owning action is settling when the confirmation drops rows', async () => {
    let resolveSubmit: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const actionRefresh = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        queuedAt: number;
        state: 'queued';
      }>;
    }>();
    const branchDelete = deferred<{ removed: boolean }>();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('overlap fallback');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'overlap fallback',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      const materialized = harness.result().queuedPrompts;
      expect(materialized).toHaveLength(1);
      // The user's delete resolves immediately, lifting the removal-set
      // entry while the action's own refresh is still in flight, so the row
      // stays stamped isRemoving without the set marking it.
      //
      // 日本語
      // ユーザーの削除は即座に解決し、操作自身のリフレッシュが送信中のうちに削除セットのエントリが外れる。
      // そのため行には isRemoving が付いたままだが、セットはそれを示さない状態になる。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => actionRefresh.promise,
        );
        harness.result().removeQueuedPrompt(materialized[0]!.id);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledTimes(1);
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          serverPromptId: 'prompt-1',
          isRemoving: true,
        }),
      ]);
      sdkMock.actions.removePendingPrompt.mockImplementationOnce(
        () => branchDelete.promise,
      );
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'overlap fallback',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        resolveSubmit?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The owning action's DELETE settled and lifted the removal-set
      // entry, but the confirmation branch still must not fire a second
      // DELETE for the same prompt.
      //
      // 日本語
      // 所有する操作の DELETE は決着して削除セットのエントリを外したが、それでも確認処理の分岐は
      // 同じプロンプトに 2 つ目の DELETE を送ってはならない。
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledTimes(1);
      // The confirmation branch must not steal the mid-action row when it
      // drops rows ahead of its own DELETE.
      //
      // 日本語
      // 確認処理の分岐が自分の DELETE の前に行を除去するとき、操作途中の行を奪ってはならない。
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          serverPromptId: 'prompt-1',
          isRemoving: true,
        }),
      ]);
      const followUp = deferred<{ pendingPrompts: [] }>();
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => followUp.promise,
        );
        branchDelete.resolve({ removed: false });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      await act(async () => {
        actionRefresh.resolve({ pendingPrompts: [] });
        followUp.resolve({ pendingPrompts: [] });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: スナップショット到着前に決着したアイドル時フォールバックを紐付けないこと。
  it('does not bind an idle fallback that settled before its snapshot arrived', async () => {
    const confirmation = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        queuedAt: number;
        state: 'queued';
      }>;
    }>();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => confirmation.promise,
        );
        harness.result().enqueuePrompt('settled race');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The prompt is removed by another client while the confirmation GET
      // is in flight; the stale snapshot still lists it as queued.
      //
      // 日本語
      // 確認 GET の送信中に、他クライアントがプロンプトを削除する。古いスナップショットにはまだキュー済みとして載っている。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_completed',
            promptId: 'prompt-1',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              state: 'removed',
            },
          },
        ]);
        await Promise.resolve();
      });
      await act(async () => {
        confirmation.resolve({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'settled race',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // No phantom row may survive for a prompt that already settled: it
      // would answer Delete with a spurious failure toast and swallow the
      // draft on Edit.
      //
      // 日本語
      // 既に決着したプロンプトの幻の行（phantom row）を残してはならない。残ると、削除には誤った失敗通知で応じ、
      // 編集では下書きを飲み込んでしまう。
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 確認スナップショットの取得中に開始したアイドル時フォールバックを紐付けないこと。
  it('does not bind an idle fallback that started during its confirmation snapshot', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    let resolveSecond: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const confirmation = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        content: Array<{ type: string; data: string; mimeType: string }>;
        queuedAt: number;
        state: 'queued';
        originatorClientId: string;
      }>;
    }>();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      // Two byte-identical image fallbacks: the sync cannot attribute either
      // queued prompt to either row by content, so both rows stay unbound
      // and only each body's id arm can bind them.
      //
      // 日本語
      // バイト単位で同一の 2 つの画像フォールバック: 同期は内容でどちらのキュー済みプロンプトもどちらの行にも帰属できないので、
      // 両方の行は未紐付けのまま、各送信処理本体の ID 分岐だけが紐付けられる。
      const image = { data: 'aGVsbG8=', media_type: 'image/png' };
      const promptEntry = (promptId: string, state: 'queued' | 'running') => ({
        promptId,
        text: '[image]',
        content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
        queuedAt: Date.now(),
        state,
        originatorClientId: CLIENT_ID,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => confirmation.promise,
        );
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        resolveFirst?.({ promptId: 'prompt-1' });
        resolveSecond?.({ promptId: 'prompt-2' });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The first prompt starts while the first body's confirmation GET is
      // parked.
      //
      // 日本語
      // 1 つ目の本体の確認 GET が保留されている間に、1 つ目のプロンプトが開始する。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The first body already stashed its payload under the id the daemon
      // returned, so the started event echoes immediately and correctly
      // attributed — no ambiguity remains for the text matcher to trip on.
      //
      // 日本語
      // 1 つ目の本体は、デーモンから返った ID の下にペイロードを退避済み（stash）なので、started イベントは即座に
      // 正しい帰属でエコーする。テキストマッチャーがつまずく曖昧さは残っていない。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
      await act(async () => {
        // The parked snapshot predates the start: it still lists the prompt
        // as queued.
        //
        // 日本語
        // 保留されていたスナップショットは開始より古く、まだプロンプトをキュー済みとして載せている。
        confirmation.resolve({
          pendingPrompts: [promptEntry('prompt-1', 'queued')],
        });
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            promptEntry('prompt-1', 'running'),
            promptEntry('prompt-2', 'queued'),
          ],
        });
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      // The start marker wins over the stale snapshot: the first row echoes
      // under its running prompt instead of staying queued behind a stale
      // 'queued' stamp, whose Remove would abort the turn.
      //
      // 日本語
      // 古いスナップショットより開始マーカーが優先される: 1 つ目の行は実行中プロンプトとしてエコーされる。
      // 古い 'queued' 表示のまま残ると、その削除ボタンがターンを中断してしまう。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
      expect(
        harness
          .result()
          .queuedPrompts.some((row) => row.serverPromptId === 'prompt-1'),
      ).toBe(false);
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: スナップショット到着前にプロンプトが決着した、開始済みフォールバックを削除しないこと。
  it('does not remove a started fallback whose prompt settled before its snapshot arrived', async () => {
    const confirmation = deferred<{
      pendingPrompts: Array<{
        promptId: string;
        text: string;
        queuedAt: number;
        state: 'queued';
      }>;
    }>();
    let resolveSubmit: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const onComplete = vi.fn();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(
            'settled confirmation',
            undefined,
            undefined,
            onComplete,
          );
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // A refresh binds the row first, so the started event below finds it
      // already bound and registers only the completion callback: no
      // started, appended, or removed marker survives for the prompt.
      //
      // 日本語
      // リフレッシュが先に行を紐付けるので、下の started イベントは紐付け済みの行を見つけ、完了コールバックだけを登録する。
      // そのプロンプトには started / appended / removed のどのマーカーも残らない。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValueOnce({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'settled confirmation',
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
      ]);
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'settled confirmation',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The bound row echoed and left the queue; only the daemon-side
      // prompt remains, and only the callback tracks it.
      //
      // 日本語
      // 紐付け済みの行はエコーされてキューから外れた。残るのはデーモン側のプロンプトだけで、それを追跡するのはコールバックだけ。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.result().queuedPrompts).toEqual([]);
      // The prompt settles while the confirmation GET below is parked; the
      // completed event consumes the callback and issues no refresh, so the
      // parked snapshot stays the body's only view of the prompt.
      //
      // 日本語
      // 下の確認 GET が保留されている間にプロンプトが決着する。completed イベントはコールバックを消費してリフレッシュを
      // 発行しないので、保留中のスナップショットが本体にとってプロンプトを知る唯一の手がかりのままになる。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => confirmation.promise,
        );
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_completed',
            promptId: 'prompt-1',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              state: 'removed',
            },
          },
        ]);
        await Promise.resolve();
      });
      expect(onComplete).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveSubmit?.({ promptId: 'prompt-1' });
        await Promise.resolve();
      });
      // The stale snapshot still lists the settled prompt as queued; the
      // settle must win over it, or the body DELETEs a prompt the daemon
      // already removed.
      //
      // 日本語
      // 古いスナップショットはまだ決着済みのプロンプトをキュー済みとして載せている。決着が優先されなければならない。
      // さもないと本体は、デーモンが既に取り除いたプロンプトに DELETE を送る。
      await act(async () => {
        confirmation.resolve({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'settled confirmation',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 確認スナップショットの取得に失敗した、クリア済みの遅延フォールバックをデーモンから削除しないこと。
  it('does not remove a cleared delayed fallback whose confirmation snapshot fails', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectPending = reject;
            }),
        );
        harness.result().enqueuePrompt('uncertain clear');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      // A snapshot that never arrived proves nothing about the prompt's state,
      // so the cleared row must not be removed server-side: the daemon may
      // already be running it, and removal would abort that turn.
      //
      // 日本語
      // 届かなかったスナップショットはプロンプトの状態について何も証明しない。したがってクリアされた行をサーバー側で
      // 削除してはならない。デーモンが既に実行中かもしれず、削除はそのターンを中断してしまう。
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 確認に失敗した決着済みの再送信を 2 回エコーしないこと。
  it('does not echo a settled resubmission twice when its confirmation fails', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectPending = reject;
            }),
        );
        harness.result().enqueuePrompt('probe message');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The daemon starts the prompt while the confirmation GET is in
      // flight: the started event echoes the message once.
      //
      // 日本語
      // 確認 GET の送信中にデーモンがプロンプトを開始する: started イベントがメッセージを 1 回エコーする。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'probe message',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      // The prompt then settles — clearing the echo guard — and the
      // confirmation GET fails.
      //
      // 日本語
      // その後プロンプトが決着し（エコーの防止ガードが消え）、確認 GET が失敗する。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        rejectPending?.(new Error('confirmation unavailable'));
        for (let i = 0; i < 10; i++) await Promise.resolve();
      });
      // The settle wins over the failed snapshot: no second echo, no sticky
      // row.
      //
      // 日本語
      // 失敗したスナップショットより決着が優先される: 2 回目のエコーも、居残る行もない。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: デーモンが受理を明確に拒否したら、ローカル行を除去すること。
  it('drops the local row after the daemon definitively rejects admission', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false });
      },
    );
    sdkMock.actions.getMidTurnMessages.mockResolvedValue(undefined);
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('queue was full');
      });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.editor.focus).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 受理と照合の両方が失敗したとき、ローカル行を除去すること。
  it('drops the local row when admission and reconciliation both fail', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockRejectedValueOnce(
      new Error('response lost'),
    );
    sdkMock.actions.getMidTurnMessages.mockRejectedValue(
      new Error('reconciliation unavailable'),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('possibly accepted');
      });

      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledTimes(1);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      expect(harness.result().queuedPrompts).toEqual([]);

      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [{ messageId, text: 'possibly accepted' }],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await harness.render({ streamingState: 'responding', connected: false });
      await harness.render({ streamingState: 'responding', connected: true });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'possibly accepted',
          midTurnMessageId: messageId,
          midTurnState: 'queued',
        }),
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 失敗して除去された受理を、後のスナップショットで完了扱いにしないこと。
  it('does not complete a dropped failed admission from a later snapshot', async () => {
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockRejectedValueOnce(
      new Error('response lost'),
    );
    sdkMock.actions.getMidTurnMessages.mockResolvedValue(undefined);
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('recover me', undefined, undefined, onComplete);
      });
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.editor.setText).not.toHaveBeenCalled();

      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: [messageId],
        promotedMessageIds: [],
      });
      await harness.render({ streamingState: 'responding', connected: false });
      await harness.render({ streamingState: 'responding', connected: true });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ユーザーがセッションを切り替えた後に、受理の失敗を報告しないこと。
  it('does not report an admission failure after the user switches sessions', async () => {
    let rejectAdmission: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectAdmission = reject;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({ sessionId: 'session-a' });
      await act(async () => {
        harness.result().enqueuePrompt('failed before switch');
      });
      await harness.render({ sessionId: 'session-b' });
      await act(async () => {
        rejectAdmission?.(new Error('daemon unavailable'));
      });

      expect(harness.reportError).not.toHaveBeenCalled();
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 他者（peer）に削除された曖昧な受理を、ちょうど 1 回だけ決着させること。
  it('settles a peer-deleted ambiguous admission exactly once', async () => {
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockRejectedValueOnce(
      new Error('response lost'),
    );
    sdkMock.actions.getMidTurnMessages.mockImplementation(async () => {
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      return {
        messages: [],
        promotedMessageIds: [],
        settledMessageIds: [messageId],
      };
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('deleted by peer', undefined, undefined, onComplete);
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledTimes(1);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 失敗した受理を、新しく選択されたセッションへ再試行しないこと。
  it('does not retry a failed admission into the newly selected session', async () => {
    let rejectAdmission: ((reason?: unknown) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectAdmission = reject;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({ sessionId: 'session-a' });
      await act(async () => {
        harness.result().enqueuePrompt('belongs to A');
      });
      await harness.render({ sessionId: 'session-b' });
      await act(async () => {
        rejectAdmission?.(new Error('response lost'));
      });

      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledTimes(1);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 昇格されたプロンプトのスナップショットを、安定したメッセージ ID でマージすること。
  it('merges a promoted prompt snapshot by the stable message id', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [{ messageId: 'm1', text: 'promoted' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'm1',
          text: 'promoted',
          queuedAt: 1,
          state: 'queued',
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      expect(harness.result().queuedPrompts).toHaveLength(1);
      expect(harness.result().queuedPrompts[0]).toMatchObject({
        text: 'promoted',
        serverPromptId: 'm1',
        serverState: 'queued',
      });
      expect(harness.result().queuedPrompts[0]?.midTurnState).toBeUndefined();
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 保留プロンプトのリフレッシュが失敗しても、昇格された行を表示し続けること。
  it('keeps a promoted row visible when pending-prompt refresh fails', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [{ messageId: 'm-promoted', text: 'still visible' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      expect(harness.result().queuedPrompts).toHaveLength(1);

      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: ['m-promoted'],
      });
      sdkMock.actions.getPendingPrompts.mockRejectedValue(
        new Error('pending snapshot unavailable'),
      );
      await harness.render({ streamingState: 'responding', connected: false });
      await harness.render({ streamingState: 'responding', connected: true });

      expect(harness.result().queuedPrompts[0]).toMatchObject({
        midTurnMessageId: 'm-promoted',
        text: 'still visible',
      });
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 削除に失敗したら、デーモンのスナップショットと照合し直すこと。
  it('reconciles a failed delete against the daemon snapshot', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [{ messageId: 'm-delete', text: 'delete me' }],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    sdkMock.actions.removeMidTurnMessage.mockResolvedValue({ removed: false });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await act(async () => {
        harness
          .result()
          .removeQueuedPrompt(harness.result().queuedPrompts[0]!.id);
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(sdkMock.actions.removeAttachment).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 削除した行を、より古いスナップショットから復元しないこと。
  it('does not restore a deleted row from an older snapshot', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [
        {
          messageId: 'delete-during-reconcile',
          text: 'delete during reconcile',
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const row = harness.result().queuedPrompts[0]!;
      let resolveSnapshot: ((value: unknown) => void) | undefined;
      sdkMock.actions.getMidTurnMessages.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSnapshot = resolve;
          }),
      );

      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        harness.result().removeQueuedPrompt(row.id);
      });
      resolveSnapshot?.({
        messages: [
          {
            messageId: row.midTurnMessageId,
            text: row.text,
          },
        ],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: デーモンの受理が保留中の間は、ローカル状態（行）を作らないこと。
  it('does not create local state while daemon admission is pending', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      sdkMock.actions.enqueueMidTurnMessage.mockReturnValue(
        new Promise(() => {}),
      );
      await act(async () => {
        harness.result().enqueuePrompt('note');
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;

      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [
          {
            messageId,
            text: 'note',
          },
        ],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await harness.render({ streamingState: 'responding', connected: false });
      await harness.render({ streamingState: 'responding', connected: true });
      expect(harness.result().queuedPrompts).toHaveLength(1);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: アイドル中に、ローカル保留中の Goal プロンプトを明示的に挿入しないこと。
  it('does not explicitly insert a locally held Goal prompt while idle', async () => {
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('insert into active Goal');
      });

      const queuedPromptId = harness.result().queuedPrompts[0]?.id;
      // Positive control: without a held row to insert, both negatives below
      // would hold for a no-op call and the test would pin nothing.
      //
      // 日本語
      // 陽性対照（positive control）: 挿入すべき保留行が無いと、下の 2 つの否定的な検証は何もしない呼び出しでも成り立ってしまい、テストが何も固定しなくなる。
      expect(queuedPromptId).toEqual(expect.any(Number));
      await act(async () => {
        await harness.result().insertQueuedPrompt(queuedPromptId!);
      });

      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 応答が失われた、コミット済みの明示的な挿入を照合で解決すること。
  it('reconciles a committed explicit insert after its response is lost', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockRejectedValueOnce(
      new Error('response lost'),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('explicitly inserted');
      });
      await harness.render({
        streamingState: 'responding',
        holdQueuedPromptsLocally: true,
      });
      const queuedPromptId = harness.result().queuedPrompts[0]?.id;
      expect(queuedPromptId).toEqual(expect.any(Number));
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      sdkMock.actions.getMidTurnMessages.mockImplementation(async () => {
        const messageId =
          sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
        return {
          messages: [{ messageId, text: 'explicitly inserted' }],
          settledMessageIds: [],
          promotedMessageIds: [],
        };
      });
      await act(async () => {
        await harness.result().insertQueuedPrompt(queuedPromptId!);
      });

      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      expect(messageId).toEqual(expect.any(String));
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'explicitly inserted',
          midTurnMessageId: messageId,
          midTurnState: 'queued',
        }),
      ]);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 照合できなかった明示的な挿入を、ローカル保留に戻すこと。
  it('returns an unreconciled explicit insert to the local hold', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockRejectedValueOnce(
      new Error('response lost'),
    );
    sdkMock.actions.getMidTurnMessages.mockResolvedValue(undefined);
    const harness = createHarness();
    try {
      await harness.render({
        sessionId: 'session-a',
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('do not lose me');
      });
      await harness.render({
        sessionId: 'session-a',
        streamingState: 'responding',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        await harness.result().insertQueuedPrompt(1);
      });
      // The daemon could not confirm the insert, so the row goes back to the
      // local Goal hold instead of lingering as a half-owned mid-turn row.
      //
      // 日本語
      // デーモンが挿入を確認できなかったので、行は中途半端な所有状態の途中挿入行として残らず、ローカルの Goal 保留に戻る。
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'do not lose me',
          isInserting: false,
        }),
      ]);
      expect(harness.result().queuedPrompts[0]?.midTurnState).toBeUndefined();
      expect(
        harness.result().queuedPrompts[0]?.midTurnMessageId,
      ).toBeUndefined();
      expect(harness.reportError).toHaveBeenCalled();

      await harness.render({
        sessionId: 'session-b',
        streamingState: 'responding',
        holdQueuedPromptsLocally: true,
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      await harness.render({
        sessionId: 'session-a',
        streamingState: 'responding',
        holdQueuedPromptsLocally: true,
      });

      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({ text: 'do not lose me' }),
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 別セッション表示中にセッションのワークスペースが判明しても、保留中のプロンプトを保持すること。
  it('retains held prompts when a session learns its workspace while away', async () => {
    // The foreground variant below only covers a cwd that resolves while the
    // session is displayed. Resolving it while the user is on another session
    // leaves the stash under the old key, which nothing looks up again — the
    // typed text is gone for good, reload included.
    //
    // 日本語
    // 下の「表示中」版は、セッション表示中に cwd が判明するケースしか扱わない。ユーザーが別セッションにいる間に判明すると、
    // 退避（stash）が古いキーの下に残り、誰もそれを再度参照しない。入力したテキストは（再読み込みしても）永久に失われる。
    const harness = createHarness();
    try {
      await harness.render({
        sessionId: 'session-a',
        workspaceCwd: undefined,
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('typed while away');
      });

      await harness.render({
        sessionId: 'session-b',
        workspaceCwd: '/workspace-b',
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      expect(harness.result().queuedPrompts).toEqual([]);

      await harness.render({
        sessionId: 'session-a',
        workspaceCwd: '/workspace-a',
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });

      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({ text: 'typed while away' }),
      ]);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 保留中のプロンプトを新しい所有者キーへちょうど 1 回だけ引き渡すこと。
  it('hands a held prompt to the new owner key exactly once', async () => {
    // The relocation has to release the old key: if both keys keep the same
    // array, a later transition through the stale key re-transfers prompts that
    // were already handed off and the queue shows them twice.
    //
    // 日本語
    // 移し替えでは古いキーを解放しなければならない。両方のキーが同じ配列を保持し続けると、後で古いキー経由の遷移が
    // 既に引き渡したプロンプトを再び移し、キューに 2 回表示される。
    const harness = createHarness();
    try {
      await harness.render({
        sessionId: 'session-a',
        workspaceCwd: undefined,
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('exactly once');
      });

      await harness.render({
        sessionId: 'session-b',
        workspaceCwd: '/workspace-b',
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      await harness.render({
        sessionId: 'session-a',
        workspaceCwd: '/workspace-a',
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      expect(harness.result().queuedPrompts).toHaveLength(1);

      // Stop the Goal: the held prompt drains through the ordinary path.
      // Goal を停止する: 保留中のプロンプトは通常経路で排出（drain）される。
      await harness.render({
        sessionId: 'session-a',
        workspaceCwd: '/workspace-a',
        streamingState: 'idle',
        holdQueuedPromptsLocally: false,
      });
      await act(async () => {
        harness.result().removeQueuedPrompt(1);
      });
      expect(harness.result().queuedPrompts).toEqual([]);

      await harness.render({
        sessionId: 'session-b',
        workspaceCwd: '/workspace-b',
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      await harness.render({
        sessionId: 'session-a',
        workspaceCwd: '/workspace-a',
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });

      // The stash it came from must have been released, or the prompt the user
      // already dealt with comes back from the stale key.
      //
      // 日本語
      // 取り出し元の退避は解放済みでなければならない。さもないと、ユーザーが処理済みのプロンプトが古いキューから戻ってくる。
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同じセッションが新しいワークスペースを知ったときも、保留中のプロンプトを保持すること。
  it('retains held prompts when the same session learns a new workspace', async () => {
    const harness = createHarness();
    try {
      await harness.render({
        sessionId: 'session-a',
        workspaceCwd: '/workspace-before',
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('typed never-sent text');
      });

      await harness.render({
        sessionId: 'session-a',
        workspaceCwd: '/workspace-after',
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });

      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({ text: 'typed never-sent text' }),
      ]);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 所有者が置き換わった後に、送信中の受理を復元しないこと。
  it('does not restore an in-flight admission across owner replacement', async () => {
    let resolveAdmission:
      | ((value: { accepted: boolean; messageId?: string }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
        new Promise((resolve) => {
          opts?.onAdmissionStarted?.();
          resolveAdmission = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('survive reattach', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
        await Promise.resolve();
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledTimes(1);

      sdkMock.ownerVersion += 1;
      await harness.render({ streamingState: 'responding' });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.editor.restoreImages).not.toHaveBeenCalled();

      await act(async () => {
        resolveAdmission?.({ accepted: true });
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.editor.restoreImages).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: バックエンドのスナップショットに無い受理済みメッセージを（ローカルから）復元しないこと。
  it('does not restore an accepted admission missing from the backend snapshot', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('accepted but absent', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(harness.result().queuedPrompts).toEqual([]);

      sdkMock.ownerVersion += 1;
      await harness.render({ streamingState: 'responding' });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.editor.restoreImages).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 再接続（reattachment）をまたいで、安定 ID の曖昧な受理を保持しないこと。
  it('does not preserve an ambiguous stable-id admission across reattachment', async () => {
    let rejectAdmission: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectAdmission = reject;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      sdkMock.actions.getMidTurnMessages.mockResolvedValue(undefined);
      await act(async () => {
        harness.result().enqueuePrompt('ambiguous input');
        rejectAdmission?.(new Error('response lost'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).toHaveBeenCalledOnce();
      expect(sdkMock.actions.getMidTurnMessages).toHaveBeenCalledTimes(2);

      sdkMock.ownerVersion += 1;
      await harness.render({ streamingState: 'responding' });

      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 確定的な決着（authoritative settlement）の後に、受理を復活させないこと。
  it('does not resurrect an admission after authoritative settlement', async () => {
    let rejectAdmission: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectAdmission = reject;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      sdkMock.actions.getMidTurnMessages.mockResolvedValue(undefined);
      await act(async () => {
        harness.result().enqueuePrompt('settled input');
        rejectAdmission?.(new Error('response lost'));
        await Promise.resolve();
        await Promise.resolve();
      });
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      if (!messageId) throw new Error('missing stable message id');

      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: [messageId],
        promotedMessageIds: [],
      });
      await harness.render({ streamingState: 'idle' });
      expect(harness.result().queuedPrompts).toEqual([]);

      sdkMock.ownerVersion += 1;
      await harness.render({ streamingState: 'idle' });

      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 安定 ID の受理を別のワークスペースへ持ち込まないこと。
  it('does not carry a stable-id admission into another workspace', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValue(
      new Promise(() => {}),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        workspaceCwd: '/workspace-a',
      });
      await act(async () => {
        harness.result().enqueuePrompt('workspace-a input');
      });

      await harness.render({
        streamingState: 'responding',
        workspaceCwd: '/workspace-b',
      });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.editor.setText).not.toHaveBeenCalled();

      await harness.render({
        streamingState: 'responding',
        workspaceCwd: '/workspace-a',
      });
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ワークスペース切り替え後に、拒否された安定 ID の受理を後始末すること。
  it('cleans up a rejected stable-id admission after switching workspaces', async () => {
    let resolveAdmission:
      | ((value: { accepted: boolean; messageId?: string }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
        new Promise((resolve) => {
          opts?.onAdmissionStarted?.();
          resolveAdmission = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        workspaceCwd: '/workspace-a',
      });
      await act(async () => {
        harness.result().enqueuePrompt('rejected in workspace-a');
      });
      await harness.render({
        streamingState: 'responding',
        workspaceCwd: '/workspace-b',
      });
      await act(async () => {
        resolveAdmission?.({ accepted: false });
        await Promise.resolve();
      });

      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();

      await harness.render({
        streamingState: 'responding',
        workspaceCwd: '/workspace-a',
      });

      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 照合中にワークスペースを切り替えたら、拒否を報告しないこと。
  it('does not report a rejection after switching workspaces during reconciliation', async () => {
    let resolveAdmission:
      | ((value: { accepted: boolean; messageId?: string }) => void)
      | undefined;
    let resolveSnapshot: ((value: unknown) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
        new Promise((resolve) => {
          opts?.onAdmissionStarted?.();
          resolveAdmission = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({ workspaceCwd: '/workspace-a' });
      await act(async () => {
        harness.result().enqueuePrompt('rejected in workspace-a');
      });
      sdkMock.actions.getMidTurnMessages.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        }),
      );
      await act(async () => {
        resolveAdmission?.({ accepted: false });
        await Promise.resolve();
      });
      expect(resolveSnapshot).toBeTypeOf('function');

      await harness.render({ workspaceCwd: '/workspace-b' });
      await act(async () => {
        resolveSnapshot?.({
          messages: [],
          settledMessageIds: [],
          promotedMessageIds: [],
        });
        await Promise.resolve();
      });

      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 照合中にワークスペースを切り替えたら、通信失敗を報告しないこと。
  it('does not report a transport failure after switching workspaces during reconciliation', async () => {
    let rejectAdmission: ((error: Error) => void) | undefined;
    let resolveSnapshot: ((value: unknown) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectAdmission = reject;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({ workspaceCwd: '/workspace-a' });
      await act(async () => {
        harness.result().enqueuePrompt('failed in workspace-a');
      });
      sdkMock.actions.getMidTurnMessages.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        }),
      );
      await act(async () => {
        rejectAdmission?.(new Error('response lost'));
        await Promise.resolve();
      });
      expect(resolveSnapshot).toBeTypeOf('function');

      await harness.render({ workspaceCwd: '/workspace-b' });
      await act(async () => {
        resolveSnapshot?.({
          messages: [],
          settledMessageIds: [],
          promotedMessageIds: [],
        });
        await Promise.resolve();
      });

      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ワークスペース切り替え後に、受理済みのペイロード（本文・画像）を破棄すること。
  it('drops an accepted admission payload after switching workspaces', async () => {
    let resolveAdmission:
      | ((value: { accepted: boolean; messageId?: string }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValue(
      new Promise((resolve) => {
        resolveAdmission = resolve;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        workspaceCwd: '/workspace-a',
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('accepted in workspace-a', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
        await Promise.resolve();
      });
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      if (!messageId) throw new Error('missing stable message id');

      await harness.render({
        streamingState: 'responding',
        workspaceCwd: '/workspace-b',
      });
      await act(async () => {
        resolveAdmission?.({ accepted: true, messageId });
        await Promise.resolve();
      });

      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [{ messageId, text: 'accepted in workspace-a' }],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await harness.render({
        streamingState: 'responding',
        workspaceCwd: '/workspace-a',
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({ midTurnMessageId: messageId }),
      ]);
      expect(harness.result().queuedPrompts[0]?.images).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同じ ID での再接続後に、古い所有者の照合結果を適用しないこと。
  it('does not apply an old-owner reconcile after same-id reattachment', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      let resolveSnapshot: ((value: unknown) => void) | undefined;
      sdkMock.actions.getMidTurnMessages.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSnapshot = resolve;
          }),
      );
      await harness.render({ streamingState: 'idle' });

      sdkMock.ownerVersion += 1;
      await harness.render({ streamingState: 'idle' });
      resolveSnapshot?.({
        messages: [{ messageId: 'stale', text: 'old owner payload' }],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: アイドル時の照合がブロックされた後に、フォールバック送信しないこと。
  it('does not fall back after an idle reconciliation is blocked', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      sdkMock.actions.getPendingPrompts.mockClear();
      sdkMock.actions.getMidTurnMessages.mockImplementationOnce(
        (opts?: { signal?: AbortSignal }) =>
          new Promise((resolve) => {
            opts?.signal?.addEventListener('abort', () => resolve(undefined), {
              once: true,
            });
          }),
      );

      await harness.render({ streamingState: 'idle', writeBlocked: false });
      await harness.render({ streamingState: 'idle', writeBlocked: true });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(sdkMock.actions.getPendingPrompts).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ストリーミングの段階が変わったら、接続時のスナップショットを破棄すること。
  it('drops a connect snapshot after the streaming phase changes', async () => {
    const resolveSnapshots: Array<(value: unknown) => void> = [];
    sdkMock.actions.getMidTurnMessages.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSnapshots.push(resolve);
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await harness.render({ streamingState: 'idle' });
      resolveSnapshots.shift()?.({
        messages: [
          {
            messageId: 'm1',
            text: 'stale',
          },
        ],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 問い合わせ中にセッションが変わったら、古いスナップショットを破棄すること。
  it('drops a stale snapshot when the session changed mid-query', async () => {
    const deferredSnapshots: Array<(value: unknown) => void> = [];
    sdkMock.actions.getMidTurnMessages.mockImplementation(
      () =>
        new Promise((resolve) => {
          deferredSnapshots.push(resolve);
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        sessionId: 'session-a',
        streamingState: 'responding',
      });
      // Switch to session B while A's reconciliation is still in flight
      // (the hook bumps its seq fence and B starts its own query).
      //
      // 日本語
      // A の照合がまだ送信中の間にセッション B へ切り替える（フックはシーケンスの柵（seq fence）を進め、B は自分の問い合わせを始める）。
      await harness.render({
        sessionId: 'session-b',
        streamingState: 'responding',
      });
      // A's snapshot arrives late, carrying a row queued for A.
      // A のスナップショットが遅れて届き、A 用にキューされた行を含んでいる。
      deferredSnapshots.shift()?.({
        messages: [
          {
            messageId: 'mA',
            text: 'for session A',
          },
        ],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toEqual([]);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 受理された後、ターンの途中でキュー行を実体化（表示）すること。
  it('materializes the queued row mid-turn after an accepted admission', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { messageId?: string }) => {
        sdkMock.actions.getMidTurnMessages.mockResolvedValue({
          messages: [
            {
              messageId: opts?.messageId,
              text: 'mid-turn note',
            },
          ],
          settledMessageIds: [],
          promotedMessageIds: [],
        });
        return Promise.resolve({ accepted: true, messageId: opts?.messageId });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('mid-turn note');
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      // The post-admission reconciliation must project the daemon-owned row
      // while the turn is still active, not only at the next boundary.
      //
      // 日本語
      // 受理後の照合は、次の区切りを待たずにターンがまだアクティブなうちにデーモン所有の行を反映しなければならない。
      expect(harness.result().queuedPrompts).toHaveLength(1);
      expect(harness.result().queuedPrompts[0]).toMatchObject({
        text: 'mid-turn note',
        midTurnState: 'queued',
        midTurnMessageId:
          sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId,
      });
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ターン決着時に受理された query 対応の挿入を再送信しないこと。
  it('does not resubmit a query-capable insert accepted at turn settle', async () => {
    let resolveAdmission:
      | ((result: { accepted: boolean; messageId?: string }) => void)
      | undefined;
    let admissionSignal: AbortSignal | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { messageId?: string; signal?: AbortSignal }) =>
        new Promise((resolve) => {
          resolveAdmission = resolve;
          admissionSignal = opts?.signal;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('query settle');
      });
      let insertion!: Promise<void>;
      act(() => {
        insertion = harness.result().insertQueuedPrompt(1);
      });
      await harness.render({
        streamingState: 'idle',
        holdQueuedPromptsLocally: false,
      });
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: [messageId!],
      });
      await act(async () => {
        resolveAdmission?.({ accepted: true, messageId });
        await insertion;
      });

      // An explicit insert is issued without an abort signal by design.
      // 明示的な挿入は、設計上 中断シグナル（AbortSignal）なしで発行される。
      expect(admissionSignal).toBeUndefined();
      expect(harness.reportError).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 決着済みリング（settled ring：直近の決着 ID 一覧）からのコールバック決着がちょうど 1 回であること。
  it('settles a callback from the settled ring exactly once', async () => {
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { messageId?: string }) => {
        sdkMock.actions.getMidTurnMessages.mockResolvedValue({
          messages: [],
          settledMessageIds: [opts?.messageId],
          promotedMessageIds: [],
        });
        return Promise.resolve({ accepted: true, messageId: opts?.messageId });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('note', undefined, undefined, onComplete);
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(onComplete).toHaveBeenCalledTimes(1);

      // A later snapshot repeating the settled id must not re-invoke the
      // callback: settle deregisters it the first time.
      //
      // 日本語
      // 決着済み ID を繰り返す後続のスナップショットで、コールバックを再度呼んではならない。最初の決着で登録解除される。
      await harness.render({ streamingState: 'responding', connected: false });
      await harness.render({ streamingState: 'responding', connected: true });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: デーモンが受理を拒否した後、コールバックが登録されたまま残らないこと。
  it('leaves no callback registered after the daemon rejects admission', async () => {
    const onComplete = vi.fn();
    let rejectedId: string | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (
        _message: string,
        opts?: { messageId?: string; onAdmissionStarted?: () => void },
      ) => {
        rejectedId = opts?.messageId;
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('rejected', undefined, undefined, onComplete);
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      expect(onComplete).not.toHaveBeenCalled();

      // If a later snapshot reports the rejected id as settled, the callback
      // must stay silent: rejection deregistered it.
      //
      // 日本語
      // 後のスナップショットが拒否された ID を決着済みと報告しても、コールバックは呼ばれてはならない。拒否時に登録解除されている。
      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: [rejectedId],
        promotedMessageIds: [],
      });
      await harness.render({ streamingState: 'responding', connected: false });
      await harness.render({ streamingState: 'responding', connected: true });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 照合スナップショットが空なら、曖昧な enqueue を破棄すること。
  it('drops an ambiguous enqueue when the reconciliation snapshot is empty', async () => {
    const onComplete = vi.fn();
    let failedId: string | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { messageId?: string }) => {
        failedId = opts?.messageId;
        return Promise.reject(new Error('transport failed'));
      },
    );
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(
            'lost in transit',
            [{ data: 'aW1n', media_type: 'image/png' }],
            undefined,
            onComplete,
          );
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(sdkMock.actions.removeAttachment).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      expect(onComplete).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);

      // The failed local admission no longer owns a completion callback.
      // 失敗したローカル受理は、もう完了コールバックを所有していない。
      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: [failedId],
        promotedMessageIds: [],
      });
      await harness.render({ streamingState: 'responding', connected: false });
      await harness.render({ streamingState: 'responding', connected: true });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: コミット済みだが応答が失われた受理は、スナップショットがまだキュー済みとしていれば静かに扱うこと（エラー表示しない）。
  it('keeps a committed-but-lost admission quiet when the snapshot still queues it', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockRejectedValueOnce(
      new Error('response lost'),
    );
    sdkMock.actions.getMidTurnMessages.mockImplementation(async () => {
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      return {
        messages: [
          {
            messageId,
            text: 'committed anyway',
          },
        ],
        settledMessageIds: [],
        promotedMessageIds: [],
      };
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('committed anyway');
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledTimes(1);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
      expect(harness.editor.setText).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts[0]).toMatchObject({
        text: 'committed anyway',
        midTurnState: 'queued',
      });
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 注入のエコーでコールバックを決着させ、繰り返されたエコーでは決着させないこと。
  it('settles the callback on the injection echo and never on a repeated echo', async () => {
    const onComplete = vi.fn();
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('echoed', undefined, undefined, onComplete);
      });
      await act(async () => {
        await Promise.resolve();
      });
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      expect(messageId).toEqual(expect.any(String));

      sdkMock.injectedBatches = [
        {
          sessionId: 'session-a',
          messages: ['echoed'],
          messageIds: [messageId],
        },
      ];
      await harness.render({ streamingState: 'responding' });
      expect(onComplete).toHaveBeenCalledTimes(1);

      // A redelivered echo repeating the same id must not fire the callback
      // a second time.
      //
      // 日本語
      // 同じ ID を繰り返す再配送のエコーで、コールバックを 2 回目に呼んではならない。
      sdkMock.injectedBatches = [
        {
          sessionId: 'session-a',
          messages: ['echoed'],
          messageIds: [messageId],
        },
      ];
      await harness.render({ streamingState: 'responding' });
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 保留中の旧来 enqueue がアイドル時に受理された後、決着させること。
  it('settles after a pending legacy enqueue is accepted at idle', async () => {
    let admissionSignal: AbortSignal | undefined;
    let resolveAdmission:
      | ((value: { accepted: boolean; messageId?: string }) => void)
      | undefined;
    const admission = new Promise<{ accepted: boolean; messageId?: string }>(
      (resolve) => {
        resolveAdmission = resolve;
      },
    );
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (
        _message: string,
        opts?: { signal?: AbortSignal; messageId?: string },
      ) => {
        admissionSignal = opts?.signal;
        return admission;
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        canQueryMidTurn: false,
      });
      await act(async () => {
        harness.result().enqueuePrompt('still in flight');
      });
      expect(admissionSignal).toBeDefined();
      expect(admissionSignal?.aborted).toBe(false);

      await harness.render({ streamingState: 'idle', canQueryMidTurn: false });
      expect(admissionSignal?.aborted).toBe(false);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();

      await act(async () => {
        resolveAdmission?.({ accepted: true, messageId: 'mid-late' });
      });
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: セッションが変わったら、送信中の照合を中断（abort）すること。
  it('aborts an in-flight reconcile when the session changes', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    sdkMock.actions.getMidTurnMessages.mockImplementation(
      (opts?: { signal?: AbortSignal }) => {
        signals.push(opts?.signal);
        return new Promise(() => {});
      },
    );
    const harness = createHarness();
    try {
      await harness.render({ sessionId: 'session-a', streamingState: 'idle' });
      const firstSignal = [...signals].reverse().find((s) => s !== undefined);
      expect(firstSignal).toBeDefined();
      expect(firstSignal?.aborted).toBe(false);

      await harness.render({ sessionId: 'session-b', streamingState: 'idle' });
      expect(firstSignal?.aborted).toBe(true);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 保留プロンプトのターンが完了したとき、昇格されたコールバックを決着させること。
  it('settles the promoted callback when the pending-prompt turn completes', async () => {
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { messageId?: string }) => {
        sdkMock.actions.getMidTurnMessages.mockResolvedValue({
          messages: [],
          settledMessageIds: [],
          promotedMessageIds: [opts?.messageId],
        });
        return Promise.resolve({ accepted: true, messageId: opts?.messageId });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('promote me', undefined, undefined, onComplete);
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      await harness.render({ streamingState: 'idle' });
      expect(onComplete).not.toHaveBeenCalled();
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;

      // The promoted message runs as a pending prompt under the same id; its
      // turn_complete settles the callback registered at enqueue time.
      //
      // 日本語
      // 昇格されたメッセージは同じ ID の保留プロンプトとして実行される。その turn_complete が、enqueue 時に登録したコールバックを決着させる。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: { sessionId: 'session-a', promptId: messageId },
          },
        ]);
      });
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: デーモンが昇格して即開始した安定 ID のメッセージを表示（エコー）すること。
  it('renders a stable-id message the daemon promoted and started immediately', async () => {
    // Settle-window case: the turn ends while the POST is in flight, so the
    // daemon promotes the message and starts it without queued events. The
    // started event is the only signal that tells this client to render the
    // user message — its own stream echo is suppressed and the stable-id
    // branch never created a local row.
    //
    // 日本語
    // 決着の隙間（settle window）のケース: POST の送信中にターンが終わるので、デーモンはメッセージを昇格し、
    // queued イベントなしで開始する。このクライアントにユーザーメッセージの表示を促す信号は started イベントだけ。
    // 自分のストリームのエコーは抑止されており、安定 ID の分岐はローカル行を作っていないからである。
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      let messageId: string | undefined;
      sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
        (_message: string, opts?: { messageId?: string }) => {
          messageId = opts?.messageId;
          return Promise.resolve({
            accepted: true,
            messageId: opts?.messageId,
          });
        },
      );

      let enqueued = false;
      await act(async () => {
        enqueued = harness.result().enqueuePrompt('settled late');
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(enqueued).toBe(true);
      expect(messageId).toEqual(expect.any(String));

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: messageId,
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: messageId,
              text: 'settled late',
            },
          },
        ]);
      });

      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'settled late',
        undefined,
        { promptId: messageId },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 途中挿入の送信で、画像をコンテンツブロックとして添付すること。
  it('attaches images as content blocks on the mid-turn push', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('look at this', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
        'look at this',
        expect.objectContaining({
          messageId: expect.any(String),
          content: [
            {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        }),
      );
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: @ で参照したファイルをアップロードし、セッション添付（session attachments）として挿入すること。
  it('uploads @ files and inserts them as session attachments', async () => {
    const harness = createHarness();
    const fileText = '@docs/notes.txt';
    const onAdmitted = vi.fn();
    let finishAdmission:
      | ((result: { accepted: true; messageId: string }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string) =>
        new Promise((resolve) => {
          finishAdmission = resolve;
        }),
    );
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt(
          `${fileText} explain:\n  key:\t\tvalue`,
          undefined,
          undefined,
          undefined,
          [
            {
              type: 'reference',
              start: 0,
              end: fileText.length,
              text: fileText,
              reference: {
                id: 'file:docs/notes.txt',
                kind: 'file',
                value: 'docs/notes.txt',
              },
            },
          ],
          onAdmitted,
        );
        await Promise.resolve();
      });

      expect(harness.workspaceFileActions.readFileBytes).toHaveBeenCalledWith(
        'docs/notes.txt',
        { offset: 0, maxBytes: 256 * 1024 },
      );
      expect(sdkMock.actions.uploadAttachment).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'notes.txt',
          mimeType: 'text/plain',
          data: expect.any(Blob),
        }),
        expect.objectContaining({
          signal: expect.any(AbortSignal),
          sessionId: 'session-a',
        }),
      );
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
        'explain:\n  key:\t\tvalue',
        expect.objectContaining({
          messageId: expect.any(String),
          content: [
            {
              type: 'resource',
              attachmentId: 'notes.txt',
              mimeType: 'text/plain',
              size: 5,
            },
          ],
        }),
      );
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts[0]?.payloadCompleteness).toBe(
        'summary-only',
      );
      await act(async () => {
        finishAdmission?.({
          accepted: true,
          messageId:
            sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]
              ?.messageId ?? 'mid-file',
        });
        await Promise.resolve();
      });
      expect(onAdmitted).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 途中挿入メッセージを削除した後、そのファイル添付も削除すること。
  it('removes file attachments after deleting their mid-turn message', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [
        {
          messageId: 'm-file-delete',
          text: 'delete this file',
          content: [
            {
              type: 'resource',
              attachmentId: 'attachment-1',
              mimeType: 'text/plain',
              size: 5,
            },
          ],
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      const row = harness.result().queuedPrompts[0]!;
      await act(async () => {
        harness.result().removeQueuedPrompt(row.id);
        await Promise.resolve();
      });

      expect(sdkMock.actions.removeMidTurnMessage).toHaveBeenCalledWith(
        'm-file-delete',
        { sessionId: 'session-a' },
      );
      expect(sdkMock.actions.removeAttachment).toHaveBeenCalledWith(
        'attachment-1',
        { sessionId: 'session-a' },
      );
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: セッション切り替え後に削除が決着した場合も、古いセッションのファイル添付を削除すること。
  it('removes old-session file attachments when deletion settles after a session switch', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [
        {
          messageId: 'm-file-delete-a',
          text: 'delete from A',
          content: [
            {
              type: 'resource',
              attachmentId: 'attachment-a',
              mimeType: 'text/plain',
              size: 5,
            },
          ],
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    let finishRemoval: ((result: { removed: true }) => void) | undefined;
    sdkMock.actions.removeMidTurnMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRemoval = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({ sessionId: 'session-a' });
      const row = harness.result().queuedPrompts[0]!;
      act(() => harness.result().removeQueuedPrompt(row.id));

      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await harness.render({ sessionId: 'session-b' });
      await act(async () => {
        finishRemoval?.({ removed: true });
        await Promise.resolve();
      });

      expect(sdkMock.actions.removeAttachment).toHaveBeenCalledWith(
        'attachment-a',
        { sessionId: 'session-a' },
      );
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 添付ファイルをアップロードし、途中挿入として送ること。
  it('uploads attached files and inserts them mid-turn', async () => {
    const harness = createHarness();
    const data = new Blob(['hello'], { type: 'text/plain' });
    const onAdmitted = vi.fn();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt(
          'explain this',
          undefined,
          [
            {
              name: 'notes.txt',
              media_type: 'text/plain',
              data,
              size: data.size,
            },
          ],
          undefined,
          undefined,
          onAdmitted,
        );
        await Promise.resolve();
      });

      expect(sdkMock.actions.uploadAttachment).toHaveBeenCalledWith(
        {
          name: 'notes.txt',
          data,
          text: undefined,
          mimeType: 'text/plain',
        },
        expect.objectContaining({
          signal: expect.any(AbortSignal),
          sessionId: 'session-a',
        }),
      );
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
        'explain this',
        expect.objectContaining({
          messageId: expect.any(String),
          content: [
            {
              type: 'resource',
              attachmentId: 'notes.txt',
              mimeType: 'text/plain',
              size: 5,
            },
          ],
        }),
      );
      expect(onAdmitted).toHaveBeenCalledOnce();
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 途中挿入用のアップロードが失敗したら、添付ファイルを入力欄に戻すこと。
  it('restores an attached file when its mid-turn upload fails', async () => {
    const harness = createHarness();
    const file = {
      name: 'notes.txt',
      media_type: 'text/plain',
      data: new Blob(['hello'], { type: 'text/plain' }),
    };
    sdkMock.actions.uploadAttachment.mockRejectedValueOnce(
      new Error('upload failed'),
    );
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('explain this', undefined, [file]);
        await Promise.resolve();
      });

      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(harness.editor.setText).toHaveBeenCalledWith('explain this');
      expect(harness.editor.restoreFiles).toHaveBeenCalledWith([file]);
      expect(harness.reportError).toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 添付機能が無いデーモンでは、添付ファイル付きのメッセージを通常キューに残すこと。
  it('keeps attached files on the ordinary queue without attachment support', async () => {
    const harness = createHarness();
    const file = {
      name: 'notes.txt',
      media_type: 'text/plain',
      data: new Blob(['hello'], { type: 'text/plain' }),
    };
    try {
      await harness.render({
        streamingState: 'responding',
        canInjectMidTurnMedia: false,
      });
      await act(async () => {
        harness.result().enqueuePrompt('explain this', undefined, [file]);
        await Promise.resolve();
      });

      expect(sdkMock.actions.uploadAttachment).not.toHaveBeenCalled();
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
        'explain this',
        expect.objectContaining({ files: [file] }),
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: @ ファイル参照のアップロードが失敗したら、その参照を入力欄に戻すこと。
  it('restores an @ file reference when its upload fails', async () => {
    const harness = createHarness();
    const fileText = '@docs/notes.txt';
    const onAdmitted = vi.fn();
    const annotation = {
      type: 'reference' as const,
      start: 0,
      end: fileText.length,
      text: fileText,
      reference: {
        id: 'file:docs/notes.txt',
        kind: 'file' as const,
        value: 'docs/notes.txt',
      },
    };
    sdkMock.actions.uploadAttachment.mockRejectedValueOnce(
      new Error('upload failed'),
    );
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(
            `${fileText} explain this`,
            undefined,
            undefined,
            undefined,
            [annotation],
            onAdmitted,
          );
        await Promise.resolve();
      });

      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(harness.editor.setText).toHaveBeenCalledWith(
        `${fileText} explain this`,
      );
      expect(harness.editor.restoreInputAnnotations).toHaveBeenCalledWith([
        annotation,
      ]);
      expect(onAdmitted).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: @ ディレクトリ参照は（アップロードせず）通常の保留経路に残すこと。
  it('keeps @ directory references on the ordinary pending path', async () => {
    const harness = createHarness();
    const directoryText = '@docs/';
    const annotation = {
      type: 'reference' as const,
      start: 0,
      end: directoryText.length,
      text: directoryText,
      reference: {
        id: 'file:docs',
        kind: 'file' as const,
        value: 'docs',
        metadata: { fileKind: 'directory' },
      },
    };
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(
            `${directoryText} summarize`,
            undefined,
            undefined,
            undefined,
            [annotation],
          );
        await Promise.resolve();
      });

      expect(harness.workspaceFileActions.readFileBytes).not.toHaveBeenCalled();
      expect(sdkMock.actions.uploadAttachment).not.toHaveBeenCalled();
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
        `${directoryText} summarize`,
        expect.objectContaining({ inputAnnotations: [annotation] }),
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 途中挿入の受理が拒否されたら、アップロード済みのメディアを削除すること。
  it('removes uploaded media when mid-turn admission is rejected', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('look at this', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
        await Promise.resolve();
      });

      expect(sdkMock.actions.removeAttachment).toHaveBeenCalledWith('media-1', {
        sessionId: 'session-a',
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      expect(harness.editor.restoreImages).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: アップロード済みメディアを別のセッションへ enqueue しないこと。
  it('does not enqueue uploaded media into a different session', async () => {
    let finishUpload:
      | ((reference: {
          type: 'image';
          attachmentId: string;
          mimeType: string;
          size: number;
        }) => void)
      | undefined;
    sdkMock.actions.uploadAttachment.mockReturnValueOnce(
      new Promise((resolve) => {
        finishUpload = resolve;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({ sessionId: 'session-a' });
      act(() => {
        harness
          .result()
          .enqueuePrompt('look at this', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
      });
      await harness.render({ sessionId: 'session-b' });
      await act(async () => {
        finishUpload?.({
          type: 'image',
          attachmentId: 'media-a',
          mimeType: 'image/png',
          size: 3,
        });
        await Promise.resolve();
      });

      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.removeAttachment).toHaveBeenCalledWith('media-a', {
        sessionId: 'session-a',
      });
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 画像だけのメッセージを途中挿入できること。
  it('injects an image-only message mid-turn', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aW1n', media_type: 'image/png' }]);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledWith(
        '',
        expect.objectContaining({
          messageId: expect.any(String),
          content: [
            {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        }),
      );
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 受理前にアップロードが失敗したら、すぐにメディアを入力欄へ戻すこと。
  it('restores media immediately when upload fails before admission', async () => {
    sdkMock.actions.uploadAttachment.mockRejectedValueOnce(
      new Error('upload failed'),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('keep this', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
        await Promise.resolve();
      });

      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(harness.editor.setText).toHaveBeenCalledWith('keep this');
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([
        { data: 'aW1n', media_type: 'image/png' },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 別の画像が失敗したら、成功済みのアップロードを削除すること（中途半端に残さない）。
  it('removes successful uploads when another image fails', async () => {
    sdkMock.actions.uploadAttachment
      .mockResolvedValueOnce({
        type: 'image',
        attachmentId: 'uploaded-before-failure',
        mimeType: 'image/png',
        size: 3,
      })
      .mockRejectedValueOnce(new Error('second upload failed'));
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness.result().enqueuePrompt('keep this', [
          { data: 'aW1nMQ==', media_type: 'image/png' },
          { data: 'aW1nMg==', media_type: 'image/png' },
        ]);
        await Promise.resolve();
      });

      expect(sdkMock.actions.removeAttachment).toHaveBeenCalledWith(
        'uploaded-before-failure',
        { sessionId: 'session-a' },
      );
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(harness.editor.setText).toHaveBeenCalledWith('keep this');
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([
        { data: 'aW1nMQ==', media_type: 'image/png' },
        { data: 'aW1nMg==', media_type: 'image/png' },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 受理済みのメディア行が照合を経ても画像を保持すること。
  it('keeps the images on an accepted media row through reconciliation', async () => {
    // The daemon snapshot is text-only; the row rebuilt from it must still
    // carry the images so display and edit/restore don't lose them.
    //
    // 日本語
    // デーモンのスナップショットはテキストのみ。そこから作り直す行も、表示や編集・復元で失われないよう画像を持っていなければならない。
    sdkMock.actions.getMidTurnMessages.mockImplementation(async () => {
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      return {
        messages: messageId ? [{ messageId, text: 'look at this' }] : [],
        settledMessageIds: [],
        promotedMessageIds: [],
      };
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('look at this', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
      });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
      const row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        text: 'look at this',
        midTurnState: 'queued',
        images: [{ data: 'aW1n', media_type: 'image/png' }],
      });
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: キュー済みのメディア行を編集するとき、画像を入力欄へ戻すこと。
  it('restores images to the editor when editing a queued media row', async () => {
    sdkMock.actions.getMidTurnMessages.mockImplementation(async () => {
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      return {
        messages: messageId ? [{ messageId, text: 'edit me' }] : [],
        settledMessageIds: [],
        promotedMessageIds: [],
      };
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('edit me', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
      });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
      const row = harness.result().queuedPrompts[0];
      expect(row?.images).toEqual([{ data: 'aW1n', media_type: 'image/png' }]);

      await act(async () => {
        harness.result().editQueuedPrompt(row!.id);
      });
      await act(async () => {
        await Promise.resolve();
      });

      // The daemon entry is removed and the full payload (text + images) is
      // restored to the editor.
      //
      // 日本語
      // デーモン側のエントリは削除され、ペイロード全体（テキスト + 画像）が入力欄に戻される。
      expect(sdkMock.actions.removeMidTurnMessage).toHaveBeenCalled();
      expect(harness.editor.setText).toHaveBeenCalledWith('edit me');
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([
        { data: 'aW1n', media_type: 'image/png' },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: メディア付きメッセージが保留プロンプトの FIFO へ昇格されても画像を保持すること。
  it('keeps images when a media message is promoted into the pending-prompt FIFO', async () => {
    // Settle race: the turn ends while the POST is in flight, so the daemon
    // promotes the message instead of draining it. It then surfaces as a
    // pending-prompt (server) row — that row must still carry the images so
    // the queue shows them and editing restores them.
    //
    // 日本語
    // 決着の競合: POST の送信中にターンが終わるので、デーモンはメッセージを排出せず昇格する。その後それは
    // 保留プロンプト（サーバー）行として現れるが、キューに画像を表示し編集で復元できるよう、その行も画像を持つ必要がある。
    sdkMock.actions.getMidTurnMessages.mockImplementation(async () => {
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      return {
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: messageId ? [messageId] : [],
      };
    });
    sdkMock.actions.getPendingPrompts.mockImplementation(async () => {
      const messageId =
        sdkMock.actions.enqueueMidTurnMessage.mock.calls[0]?.[1]?.messageId;
      return {
        pendingPrompts: messageId
          ? [
              {
                promptId: messageId,
                text: 'promoted note',
                queuedAt: Date.now(),
                state: 'queued' as const,
              },
            ]
          : [],
      };
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('promoted note', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
      });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
      const row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        text: 'promoted note',
        images: [{ data: 'aW1n', media_type: 'image/png' }],
      });
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 保留プロンプトのリフレッシュが失敗しても、昇格されたメディアを利用可能なまま保つこと。
  it('keeps promoted media available when the pending-prompt refresh fails', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      let messageId: string | undefined;
      sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
        (_message: string, opts?: { messageId?: string }) => {
          messageId = opts?.messageId;
          return Promise.resolve({ accepted: true, messageId });
        },
      );
      sdkMock.actions.getMidTurnMessages.mockImplementation(async () => ({
        messages: [],
        settledMessageIds: [],
        promotedMessageIds: messageId ? [messageId] : [],
      }));
      sdkMock.actions.getPendingPrompts.mockRejectedValueOnce(
        new Error('pending snapshot unavailable'),
      );

      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aW1n', media_type: 'image/png' }]);
      });
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(harness.result().queuedPrompts).toEqual([]);

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: messageId,
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: messageId,
              text: '',
            },
          },
        ]);
      });

      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aW1n', mimeType: 'image/png' }],
        { promptId: messageId },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: ページ再読み込み後（メモリ上の受理なし）、スナップショットから画像を復元すること。
  it('restores images from the snapshot after a refresh (no in-memory admission)', async () => {
    // Page-refresh case: nothing was enqueued this mount, so there is no pending
    // admission to salvage from — the daemon snapshot's media blocks are the
    // only source and must rebuild the row's images.
    //
    // 日本語
    // ページ再読み込みのケース: このマウントでは何も enqueue していないので、救い出せる保留中の受理は無い。
    // デーモンのスナップショットのメディアブロックが唯一の情報源で、そこから行の画像を作り直す必要がある。
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [
        {
          messageId: 'm-refresh',
          text: 'refreshed note',
          content: [{ type: 'image', data: 'aW1n', mimeType: 'image/png' }],
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
      const row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        text: 'refreshed note',
        midTurnState: 'queued',
        midTurnMessageId: 'm-refresh',
        images: [{ data: 'aW1n', media_type: 'image/png' }],
      });
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: メディアの実体化に失敗した場合、再読み込みで作り直した行を劣化（要約のみ）扱いにすること。
  it('degrades a refresh-rebuilt row when media hydration failed', async () => {
    // The SDK substitutes a placeholder text block for a attachment reference it
    // could not hydrate. The rebuilt row must surface the loss (summary-only)
    // instead of silently rendering as a complete, editable row.
    //
    // 日本語
    // SDK は実体化できなかった添付参照の代わりにプレースホルダーのテキストブロックを入れる。作り直した行は、
    // 完全で編集可能な行として黙って表示するのではなく、欠損を表に出さなければならない（要約のみ）。
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [
        {
          messageId: 'm-degraded',
          text: 'degraded note',
          content: [
            {
              type: 'text',
              text: '[Attachment is no longer available]',
            },
          ],
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
      const row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        text: 'degraded note',
        midTurnState: 'queued',
        midTurnMessageId: 'm-degraded',
        payloadCompleteness: 'summary-only',
      });
      expect(row?.images).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 再読み込み後、保留プロンプトの content から画像を復元すること。
  it('restores images from pending-prompt content after a refresh', async () => {
    // Page-refresh case for a promoted message: nothing was enqueued this
    // mount, so there is no pending admission to salvage from — the daemon's
    // getPendingPrompts content field is the only source and must rebuild the
    // row's images.
    //
    // 日本語
    // 昇格されたメッセージのページ再読み込みケース: このマウントでは何も enqueue していないので、救い出せる受理は無い。
    // デーモンの getPendingPrompts の content フィールドが唯一の情報源で、そこから行の画像を作り直す必要がある。
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'p-refresh',
          text: 'refreshed prompt',
          content: [{ type: 'image', data: 'aW1n', mimeType: 'image/png' }],
          queuedAt: Date.now(),
          state: 'queued' as const,
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
      const row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        text: 'refreshed prompt',
        serverPromptId: 'p-refresh',
        images: [{ data: 'aW1n', media_type: 'image/png' }],
      });
      // A server row rebuilt WITH hydrated images is payload-complete — it
      // must not stay pinned to summary-only (which disables editing and
      // leaves delete-and-retype as the only way to change the message).
      //
      // 日本語
      // 実体化済みの画像を伴って作り直したサーバー行はペイロードが完全なので、要約のみに固定してはならない
      // （そうすると編集が無効になり、メッセージを変えるには削除して打ち直すしかなくなる）。
      expect(row?.payloadCompleteness).not.toBe('summary-only');

      // Editing proceeds through the pending-prompt removal instead of
      // early-returning, and restores text + images into the editor.
      //
      // 日本語
      // 編集は早期 return せず保留プロンプトの削除を経て進み、テキストと画像を入力欄へ戻す。
      sdkMock.actions.removePendingPrompt.mockResolvedValue({ removed: true });
      await act(async () => {
        void harness.result().editQueuedPrompt(row!.id);
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'p-refresh',
        { sessionId: 'session-a' },
      );
      expect(harness.editor.setText).toHaveBeenCalledWith('refreshed prompt');
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([
        { data: 'aW1n', media_type: 'image/png' },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 再読み込み後、保留プロンプトの content からファイルの要約を保持すること。
  it('keeps file summaries from pending-prompt content after a refresh', async () => {
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'p-file-refresh',
          text: 'refreshed file prompt',
          content: [
            {
              type: 'resource',
              attachmentId: 'notes.txt',
              mimeType: 'text/plain',
              size: 5,
            },
          ],
          queuedAt: Date.now(),
          state: 'queued' as const,
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      for (let i = 0; i < 2; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      expect(harness.result().queuedPrompts[0]).toMatchObject({
        text: 'refreshed file prompt',
        serverPromptId: 'p-file-refresh',
        files: [
          {
            name: 'notes.txt',
            media_type: 'text/plain',
            size: 5,
            attachmentId: 'notes.txt',
          },
        ],
        payloadCompleteness: 'summary-only',
      });
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: デーモンにメディア機能が無い場合、画像を次のターン用に保持すること。
  it('keeps images on the next turn when the daemon lacks the media capability', async () => {
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        canInjectMidTurnMedia: false,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('with image', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
        'with image',
        expect.objectContaining({
          images: [{ data: 'aW1n', media_type: 'image/png' }],
        }),
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 画像に具体的な MIME タイプが無い場合（image/* 等）、メッセージ全体を次のターンに回すこと。
  it('keeps the whole message on the next turn when an image has no concrete mime type', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('odd image', [
            { data: 'aW1n', media_type: 'image/*' },
          ]);
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledWith(
        'odd image',
        expect.objectContaining({
          images: [{ data: 'aW1n', media_type: 'image/*' }],
        }),
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 後のスナップショットがメディアを実体化できたら、劣化した行を元に戻す（アップグレード）こと。
  it('upgrades a degraded row once a later snapshot hydrates the media', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [
        {
          messageId: 'm-degraded',
          text: 'degraded note',
          content: [
            {
              type: 'text',
              text: '[Attachment is no longer available]',
            },
          ],
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      let row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        midTurnMessageId: 'm-degraded',
        payloadCompleteness: 'summary-only',
      });
      expect(row?.images).toBeUndefined();

      // The daemon still holds the media; the next reconciliation hydrates it,
      // so the provisional degradation must clear and the payload returns.
      //
      // 日本語
      // デーモンはまだメディアを保持しており、次の照合でそれを実体化する。したがって暫定的な劣化は解除され、ペイロードが戻る。
      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [
          {
            messageId: 'm-degraded',
            text: 'degraded note',
            content: [{ type: 'image', data: 'aW1n', mimeType: 'image/png' }],
          },
        ],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await harness.render({
        streamingState: 'responding',
        connected: false,
      });
      await harness.render({ streamingState: 'responding', connected: true });
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        midTurnMessageId: 'm-degraded',
        images: [{ data: 'aW1n', media_type: 'image/png' }],
      });
      expect(row?.payloadCompleteness).not.toBe('summary-only');

      // The row is editable again: editing restores text + images.
      // 行は再び編集可能になる: 編集でテキストと画像が戻る。
      await act(async () => {
        void harness.result().editQueuedPrompt(row!.id);
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(harness.editor.setText).toHaveBeenCalledWith('degraded note');
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([
        { data: 'aW1n', media_type: 'image/png' },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: メディアの実体化が一時的に失敗しただけの場合も、再読み込みで作り直した行を劣化扱いにすること。
  it('degrades a refresh-rebuilt row when media hydration only transiently failed', async () => {
    // A transient hydration failure (anything but 404/410) leaves the raw
    // reference block in the snapshot — image-shaped but without string
    // `data`. The rebuilt row must degrade to summary-only like the
    // placeholder case, so editing cannot silently discard attachments the
    // daemon still holds.
    //
    // 日本語
    // 一時的な実体化失敗（404/410 以外）では、スナップショットに生の参照ブロックが残る。画像の形はしているが文字列の
    // `data` を持たない。作り直した行はプレースホルダーのケースと同様に要約のみへ劣化させなければならない。
    // そうしないと、デーモンがまだ保持している添付を編集で黙って捨ててしまう。
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [
        {
          messageId: 'm-flaky',
          text: 'flaky note',
          content: [
            {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      for (let i = 0; i < 2; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      const row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        text: 'flaky note',
        midTurnState: 'queued',
        midTurnMessageId: 'm-flaky',
        payloadCompleteness: 'summary-only',
      });
      expect(row?.images).toBeUndefined();

      // Editing stays blocked: no daemon-message removal, no draft restore.
      // 編集はブロックされたまま: デーモン側メッセージの削除も、下書きの復元もしない。
      await act(async () => {
        void harness.result().editQueuedPrompt(row!.id);
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(sdkMock.actions.removeMidTurnMessage).not.toHaveBeenCalled();
      expect(harness.editor.setText).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: すべての参照が実体化されたら、一時的に劣化した行が自動回復すること。
  it('self-heals a transiently degraded row once every reference hydrates', async () => {
    sdkMock.actions.getMidTurnMessages.mockResolvedValue({
      messages: [
        {
          messageId: 'm-flaky',
          text: 'flaky note',
          content: [
            {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: 'image/png',
              size: 3,
            },
          ],
        },
      ],
      settledMessageIds: [],
      promotedMessageIds: [],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      expect(harness.result().queuedPrompts[0]).toMatchObject({
        midTurnMessageId: 'm-flaky',
        payloadCompleteness: 'summary-only',
      });

      // A partially hydrated snapshot (one reference still unhydrated) must
      // NOT upgrade the row — upgrading on the hydrated subset would drop
      // the other attachment.
      //
      // 日本語
      // 一部だけ実体化されたスナップショット（参照が 1 つ未実体化のまま）では行をアップグレードしてはならない。
      // 実体化済みの部分だけでアップグレードすると、もう一方の添付が失われる。
      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [
          {
            messageId: 'm-flaky',
            text: 'flaky note',
            content: [
              { type: 'image', data: 'aW1n', mimeType: 'image/png' },
              {
                type: 'image',
                attachmentId: 'media-2',
                mimeType: 'image/png',
                size: 3,
              },
            ],
          },
        ],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await harness.render({
        streamingState: 'responding',
        connected: false,
      });
      await harness.render({ streamingState: 'responding', connected: true });
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(harness.result().queuedPrompts[0]).toMatchObject({
        midTurnMessageId: 'm-flaky',
        payloadCompleteness: 'summary-only',
      });

      // Fully hydrated: the upgrade path restores the payload and editability.
      // 完全に実体化された: アップグレード経路でペイロードと編集可能性が戻る。
      sdkMock.actions.getMidTurnMessages.mockResolvedValue({
        messages: [
          {
            messageId: 'm-flaky',
            text: 'flaky note',
            content: [
              { type: 'image', data: 'aW1n', mimeType: 'image/png' },
              { type: 'image', data: 'aW1nMg==', mimeType: 'image/png' },
            ],
          },
        ],
        settledMessageIds: [],
        promotedMessageIds: [],
      });
      await harness.render({
        streamingState: 'responding',
        connected: false,
      });
      await harness.render({ streamingState: 'responding', connected: true });
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      const row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        midTurnMessageId: 'm-flaky',
        images: [
          { data: 'aW1n', media_type: 'image/png' },
          { data: 'aW1nMg==', media_type: 'image/png' },
        ],
      });
      expect(row?.payloadCompleteness).not.toBe('summary-only');

      // The row is editable again: editing restores text + images.
      // 行は再び編集可能になる: 編集でテキストと画像が戻る。
      await act(async () => {
        void harness.result().editQueuedPrompt(row!.id);
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(harness.editor.setText).toHaveBeenCalledWith('flaky note');
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([
        { data: 'aW1n', media_type: 'image/png' },
        { data: 'aW1nMg==', media_type: 'image/png' },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 昇格されたメディア付きメッセージが開始したとき、テキストと画像をエコーすること。
  it('echoes text and images when a promoted media message starts', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      let messageId: string | undefined;
      sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
        (_message: string, opts?: { messageId?: string }) => {
          messageId = opts?.messageId;
          return Promise.resolve({
            accepted: true,
            messageId: opts?.messageId,
          });
        },
      );
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('look at this', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
      });
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: messageId,
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: messageId,
              text: 'look at this',
            },
          },
        ]);
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'look at this',
        [{ data: 'aW1n', mimeType: 'image/png' }],
        { promptId: messageId },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 画像のみのメッセージの昇格ターンが開始したとき、それをエコーすること。
  it('echoes an image-only message when its promoted turn starts', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      let messageId: string | undefined;
      sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
        (_message: string, opts?: { messageId?: string }) => {
          messageId = opts?.messageId;
          return Promise.resolve({
            accepted: true,
            messageId: opts?.messageId,
          });
        },
      );
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aW1n', media_type: 'image/png' }]);
      });
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: messageId,
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: messageId,
              text: '',
            },
          },
        ]);
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aW1n', mimeType: 'image/png' }],
        { promptId: messageId },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: アップロードがデーモンへ届く前にセッションが変わったら、下書きを復元すること。
  it('restores the draft when the session changes before upload reaches the daemon', async () => {
    let finishUpload:
      | ((reference: {
          type: 'image';
          attachmentId: string;
          mimeType: string;
          size: number;
        }) => void)
      | undefined;
    sdkMock.actions.uploadAttachment.mockReturnValueOnce(
      new Promise((resolve) => {
        finishUpload = resolve;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({ sessionId: 'session-a' });
      act(() => {
        harness
          .result()
          .enqueuePrompt('keep this', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
      });
      await harness.render({ sessionId: 'session-b' });
      await act(async () => {
        finishUpload?.({
          type: 'image',
          attachmentId: 'media-a',
          mimeType: 'image/png',
          size: 3,
        });
        await Promise.resolve();
      });
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }

      // Nothing reached the daemon, so the draft comes back and the stale
      // admission is dropped instead of leaking into the other session.
      //
      // 日本語
      // デーモンには何も届いていないので、下書きが戻り、古い受理は他のセッションへ漏れずに破棄される。
      expect(sdkMock.actions.enqueueMidTurnMessage).not.toHaveBeenCalled();
      expect(harness.editor.setText).toHaveBeenCalledWith('keep this');
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([
        { data: 'aW1n', media_type: 'image/png' },
      ]);
      expect(harness.reportError).toHaveBeenCalled();

      // Returning to session A must not materialize an unresolvable row.
      // セッション A に戻っても、解決できない行を実体化してはならない。
      await harness.render({ sessionId: 'session-a' });
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: リフレッシュが完全に実体化した画像を既存の行に戻したら、要約のみフラグを解除すること。
  it('clears summary-only when a refresh restores fully hydrated images into an existing row', async () => {
    // A pending prompt whose references transiently fail hydration rebuilds
    // as summary-only; once a later refresh hydrates them, the existing row
    // must regain its images AND its editability.
    //
    // 日本語
    // 参照の実体化が一時的に失敗した保留プロンプトは要約のみとして作り直される。後のリフレッシュで実体化されたら、
    // 既存の行は画像と編集可能性の両方を取り戻さなければならない。
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'p-flaky',
          text: 'flaky prompt',
          content: [
            {
              type: 'image',
              attachmentId: 'media-1',
              mimeType: 'image/png',
              size: 3,
            },
          ],
          queuedAt: Date.now(),
          state: 'queued' as const,
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      for (let i = 0; i < 2; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      const degraded = harness.result().queuedPrompts[0];
      expect(degraded).toMatchObject({
        serverPromptId: 'p-flaky',
        payloadCompleteness: 'summary-only',
      });
      expect(degraded?.images).toBeUndefined();

      // The next refresh hydrates fully: the row regains images and the
      // summary-only flag clears.
      //
      // 日本語
      // 次のリフレッシュで完全に実体化される: 行は画像を取り戻し、要約のみフラグが外れる。
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'p-flaky',
            text: 'flaky prompt',
            content: [{ type: 'image', data: 'aW1n', mimeType: 'image/png' }],
            queuedAt: Date.now(),
            state: 'queued' as const,
          },
        ],
      });
      await harness.render({ streamingState: 'idle', connected: false });
      await harness.render({ streamingState: 'idle', connected: true });
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      const row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        serverPromptId: 'p-flaky',
        images: [{ data: 'aW1n', media_type: 'image/png' }],
      });
      expect(row?.payloadCompleteness).not.toBe('summary-only');

      // Editing proceeds instead of early-returning.
      // 編集は早期 return せずに進む。
      sdkMock.actions.removePendingPrompt.mockResolvedValue({ removed: true });
      await act(async () => {
        void harness.result().editQueuedPrompt(row!.id);
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'p-flaky',
        { sessionId: 'session-a' },
      );
      expect(harness.editor.restoreImages).toHaveBeenCalledWith([
        { data: 'aW1n', media_type: 'image/png' },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 一部しか実体化されていない保留プロンプト行は要約のみのままにすること。
  it('keeps a partially hydrated pending-prompt row summary-only', async () => {
    // One attachment hydrated, one still an unhydrated reference: restoring
    // only the survivor and marking the row complete would let editing
    // silently discard the attachment the daemon still holds.
    //
    // 日本語
    // 添付の 1 つは実体化済み、1 つは未実体化の参照のまま。残った方だけを復元して行を完全扱いにすると、
    // デーモンがまだ保持している添付を編集で黙って捨ててしまう。
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'p-partial',
          text: 'look at both',
          content: [
            { type: 'image', data: 'aW1n', mimeType: 'image/png' },
            {
              type: 'image',
              attachmentId: 'media-2',
              mimeType: 'image/png',
              size: 3,
            },
          ],
          queuedAt: Date.now(),
          state: 'queued' as const,
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      for (let i = 0; i < 2; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      const row = harness.result().queuedPrompts[0];
      expect(row).toMatchObject({
        serverPromptId: 'p-partial',
        payloadCompleteness: 'summary-only',
        images: [{ data: 'aW1n', media_type: 'image/png' }],
      });
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 自クライアントの要約のみ行は、そのプロンプトが開始しても残す（誤ってエコーしない）こと。
  it('keeps an own-client summary-only row when its prompt starts', async () => {
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'p-summary-started',
          text: 'look at both',
          content: [
            { type: 'image', data: 'aW1n', mimeType: 'image/png' },
            {
              type: 'image',
              attachmentId: 'media-2',
              mimeType: 'image/png',
              size: 3,
            },
          ],
          queuedAt: Date.now(),
          state: 'queued' as const,
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      expect(harness.result().queuedPrompts[0]?.payloadCompleteness).toBe(
        'summary-only',
      );

      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'p-summary-started',
              text: 'look at both',
            },
          },
        ]);
        await Promise.resolve();
      });

      expect(harness.result().queuedPrompts).toHaveLength(1);
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: enqueue 送出後にセッションが変わったら、保持していた受理を破棄すること。
  it('drops the pinned admission when the session changes after the enqueue was dispatched', async () => {
    // Upload complete, enqueue in flight, session switched: the abort
    // rejects the dispatched enqueue. The admission (with its base64 images)
    // must be dropped instead of staying pinned until reload and
    // materializing a stale row on return.
    //
    // 日本語
    // アップロード完了、enqueue 送信中、セッション切り替え: 中断（abort）で送出済みの enqueue が reject される。
    // 受理（base64 画像付き）は、再読み込みまで保持されて戻ったときに古い行として実体化されるのではなく、破棄されなければならない。
    let rejectEnqueue: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectEnqueue = reject;
      }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        sessionId: 'session-a',
        streamingState: 'responding',
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('leak this', [
            { data: 'aW1n', media_type: 'image/png' },
          ]);
      });
      // Let the upload settle so the enqueue is dispatched (enqueueStarted).
      // アップロードを決着させて enqueue を送出させる（enqueueStarted）。
      await act(async () => {
        await Promise.resolve();
      });
      expect(sdkMock.actions.enqueueMidTurnMessage).toHaveBeenCalledTimes(1);

      await harness.render({
        sessionId: 'session-b',
        streamingState: 'responding',
      });
      await act(async () => {
        rejectEnqueue?.(new DOMException('Aborted', 'AbortError'));
        await Promise.resolve();
      });

      // Returning to session-a must not materialize the stale admission row.
      // session-a に戻っても、古い受理の行を実体化してはならない。
      await harness.render({
        sessionId: 'session-a',
        streamingState: 'responding',
      });
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 画像フォールバックの横に、他クライアントのキュー済みプロンプトを実体化すること。
  it('materializes a foreign queued prompt beside an image fallback', async () => {
    let rejectAdmission: (() => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) =>
        new Promise((resolve) => {
          opts?.onAdmissionStarted?.();
          rejectAdmission = () =>
            resolve({ accepted: false, reason: 'session_idle' });
        }),
    );
    sdkMock.actions.submitPrompt.mockImplementationOnce(() => {
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-0',
            text: 'someone else',
            queuedAt: Date.now(),
            state: 'queued' as const,
          },
          {
            promptId: 'prompt-1',
            text: 'queued image fallback',
            content: [
              { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
            ],
            queuedAt: Date.now(),
            state: 'queued' as const,
          },
        ],
      });
      return Promise.resolve({ promptId: 'prompt-1' });
    });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await Promise.resolve();
        });
      }
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('queued image fallback', [
            { data: 'aGVsbG8=', media_type: 'image/png' },
          ]);
      });
      await act(async () => {
        rejectAdmission?.();
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // This row is an unbound attachment submission while the confirming
      // snapshot is applied, and that state deliberately suppresses
      // materializing anything else in the snapshot. Once the row is bound the
      // other client's prompt must still appear: the daemon is holding it for
      // this session, and this client is the only place it can be seen,
      // edited or cleared.
      //
      // 日本語
      // 確認スナップショットの適用時、この行は未紐付けの添付送信であり、その状態では意図的にスナップショット内の他の
      // プロンプトの実体化を抑止する。行が紐付いたら、他クライアントのプロンプトは表示されなければならない。
      // デーモンはこのセッション用にそれを保持しており、見る・編集する・消すことができるのはこのクライアントだけだからである。
      const ids = harness
        .result()
        .queuedPrompts.map((row) => row.serverPromptId);
      expect(ids).toContain('prompt-0');
      expect(ids).toContain('prompt-1');
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同一の 2 つの画像フォールバックを、片方をエコーするのではなく ID で紐付けること。
  it('binds two identical image fallbacks by id instead of echoing one', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    let resolveSecond: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('dup', [
            { data: 'aGVsbG8=', media_type: 'image/png' },
          ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('dup', [
            { data: 'aGVsbG8=', media_type: 'image/png' },
          ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // Neither row can be told apart by rendered text, and an attachment row
      // is never materialized from the snapshot, so nothing binds by text. The
      // confirmation then has to bind by the id the daemon returned — otherwise
      // the second message is echoed as sent and its row deleted while the
      // daemon still holds it merely queued.
      //
      // 日本語
      // どちらの行も表示テキストで区別できず、添付行はスナップショットから実体化されないので、テキストでは何も紐付かない。
      // そこで確認処理はデーモンが返した ID で紐付けなければならない。さもないと 2 つ目のメッセージが送信済みとして
      // エコーされ、デーモンがまだキューに保持しているだけなのに行が削除されてしまう。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'dup',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
            {
              promptId: 'prompt-2',
              text: 'dup',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        resolveFirst?.({ promptId: 'prompt-1' });
        resolveSecond?.({ promptId: 'prompt-2' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      const rows = harness.result().queuedPrompts;
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.serverPromptId).sort()).toEqual([
        'prompt-1',
        'prompt-2',
      ]);
      expect(rows.every((row) => row.serverState === 'queued')).toBe(true);
      expect(rows.every((row) => row.images?.length === 1)).toBe(true);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 開始された画像プロンプトを、別の行の ID でエコーしないこと。
  it('does not echo a started image prompt under another row id', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    let resolveSecond: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'Zmlyc3Q=', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'c2Vjb25k', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // The second submit is admitted first and starts. Every image-only
      // prompt renders to the same placeholder, so the started event cannot
      // say which unbound row it belongs to: it must not guess, or the first
      // row's image is echoed under the second prompt's id and the message
      // that really started is never echoed at all.
      //
      // 日本語
      // 2 回目の送信が先に受理されて開始する。画像のみのプロンプトはすべて同じプレースホルダーで表示されるので、
      // started イベントはどの未紐付け行のものか判断できない。推測してはならない。推測すると 1 つ目の行の画像が
      // 2 つ目のプロンプトの ID でエコーされ、本当に開始したメッセージは一度もエコーされない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-2',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-2',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              content: [
                { type: 'image', data: 'Zmlyc3Q=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        resolveSecond?.({ promptId: 'prompt-2' });
        resolveFirst?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The row whose prompt actually started echoes its own image; the other
      // stays queued for the daemon to run.
      //
      // 日本語
      // 実際にプロンプトが開始した行は自分の画像をエコーし、もう一方はデーモンが実行するまでキューに残る。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'c2Vjb25k', mimeType: 'image/png' }],
        { promptId: 'prompt-2' },
        undefined,
      );
      const rows = harness.result().queuedPrompts;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        serverPromptId: 'prompt-1',
        serverState: 'queued',
      });
      expect(rows[0]?.images).toEqual([
        { data: 'Zmlyc3Q=', media_type: 'image/png' },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: スナップショットが失われた後に started イベントが届いた画像フォールバックをエコーすること。
  it('echoes an image fallback whose started event lands after a lost snapshot', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockRejectedValueOnce(new Error('pending snapshot unavailable'))
          .mockImplementation(() => new Promise(() => {}));
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The confirmation never arrived and no later snapshot resolves, so the
      // row stays unbound: nothing binds it by text to a placeholder. The
      // echo below must come from the payload the submit body stashed under
      // the id the daemon returned.
      //
      // 日本語
      // 確認は届かず後のスナップショットでも解決しないので、行は未紐付けのまま。プレースホルダーにテキストで紐付くこともない。
      // 下のエコーは、送信処理本体がデーモンから返った ID の下に退避したペイロードから来なければならない。
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          serverState: 'submitting',
          resubmittedAfterIdleRejection: true,
        }),
      ]);
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      // The daemon ran this message, so the user's own image must reach the
      // transcript exactly once, found through the id the row is bound to.
      //
      // 日本語
      // デーモンはこのメッセージを実行したので、ユーザー自身の画像は、行が紐付いた ID を通じてちょうど 1 回トランスクリプトに届かなければならない。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 削除処理中にリフレッシュが届いても、クリアした行を隠したままにすること。
  it('keeps a cleared row hidden when a refresh lands during its removal', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    const removal = deferred<{ removed: boolean }>();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () => removal.promise,
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('cleared fallback');
        await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'cleared fallback',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledOnce();
      // Another client's prompt starts, and its handler ends in a refresh whose
      // snapshot still lists the cleared prompt as queued. The row the user
      // cleared must not come back for the rest of the DELETE round trip.
      //
      // 日本語
      // 他クライアントのプロンプトが開始し、そのハンドラーの最後のリフレッシュのスナップショットはクリア済みプロンプトを
      // まだキュー済みとして載せている。DELETE の往復が終わるまで、ユーザーがクリアした行が戻ってきてはならない。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'cleared fallback',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-9',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-9',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      await act(async () => {
        removal.resolve({ removed: true });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: スナップショットが実行中と報告する、クリア済みの画像フォールバックをエコーすること。
  it('echoes a cleared image fallback the snapshot reports running', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              queuedAt: Date.now(),
              state: 'running',
            },
          ],
        });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      // The running snapshot is itself an echo trigger: the body still holds
      // the real attachments, so the message reaches the transcript here —
      // before any started event arrives.
      //
      // 日本語
      // 実行中のスナップショット自体がエコーのきっかけになる。本体はまだ実際の添付を持っているので、
      // started イベントが届く前に、ここでメッセージがトランスクリプトに届く。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
      // The daemon is running a message whose row the user already cleared, so
      // it belongs in the transcript — but the started event carries only the
      // rendered placeholder, which would put a literal "[image]" there and
      // lose the image. This body still holds the real attachments.
      //
      // 日本語
      // デーモンは、ユーザーが既に行をクリアしたメッセージを実行している。だからトランスクリプトに載せるべきだが、
      // started イベントは表示用のプレースホルダーしか持たず、それを使うと文字どおりの "[image]" が載り画像が失われる。
      // この本体はまだ実際の添付を保持している。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 確認の途中でターンが終わっても、再送信したメッセージを 2 回エコーしないこと。
  it('does not echo a resubmitted message twice when its turn ends mid-confirmation', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('follow-up after server idle');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The daemon starts the prompt while the confirming snapshot is still in
      // flight, and the turn ends inside the same window: the started event
      // echoes once, and the terminal event then clears the displayed-id
      // dedupe that would have stopped a second echo.
      //
      // 日本語
      // 確認スナップショットが送信中の間にデーモンがプロンプトを開始し、同じ時間帯にターンが終わる。started イベントが
      // 1 回エコーし、続く終了イベントが、2 回目のエコーを止めるはずだった表示済み ID の重複防止を消してしまう。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'follow-up after server idle',
            },
          },
          {
            type: 'turn_complete',
            promptId: 'prompt-1',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The user clears the queue while the confirmation is still in flight,
      // so the body resumes with no local row and only the re-read echo flag
      // standing between it and a second append.
      //
      // 日本語
      // 確認が送信中の間にユーザーがキューをクリアする。そのため本体はローカル行のない状態で再開し、
      // 2 回目の追記を防ぐのは「再読込エコーフラグ」だけになる。
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'follow-up after server idle',
              queuedAt: Date.now(),
              state: 'running',
            },
          ],
        });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The body resumes after the await: it must re-read the started
      // handler's echo flag rather than trust the one it consumed before the
      // await, or the same message lands in the transcript twice.
      //
      // 日本語
      // 本体は await の後に再開する: await 前に消費したフラグを信用せず、started ハンドラーのエコーフラグを
      // 読み直さなければならない。さもないと同じメッセージがトランスクリプトに 2 回載る。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 注釈（@ 参照チップ）付きのクリア済みフォールバックを、参照チップごとエコーすること。
  it('echoes a cleared annotated fallback with its reference chips', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    const fileText = '@docs/notes.txt';
    const text = `${fileText} explain this`;
    const annotation = {
      type: 'reference' as const,
      start: 0,
      end: fileText.length,
      text: fileText,
      reference: {
        id: 'file:docs/notes.txt',
        kind: 'file' as const,
        value: 'docs/notes.txt',
      },
    };
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness
          .result()
          .enqueuePrompt(text, undefined, undefined, undefined, [annotation]);
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      // The started event reproduces the text but not the annotations, so the
      // echo has to come from the payload the submit body stashed: without it
      // the reference chip is missing from a message the daemon received with
      // one.
      //
      // 日本語
      // started イベントはテキストは再現するが注釈は再現しない。そのためエコーは送信処理本体が退避したペイロードから作る必要がある。
      // それが無いと、デーモンが参照チップ付きで受け取ったメッセージから参照チップが欠ける。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: { sessionId: 'session-a', promptId: 'prompt-1', text },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        text,
        undefined,
        { promptId: 'prompt-1', inputAnnotations: [annotation] },
        undefined,
      );
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text,
              queuedAt: Date.now(),
              state: 'running',
            },
          ],
        });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同じテキストの別の行が、退避されたエコーを横取りしないこと。
  it('does not let a same-text row steal a stashed echo', async () => {
    let resolveConfirm:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementationOnce(
        () =>
          new Promise(() => {
            // The second submission never resolves: its row stays unbound and
            // in flight, which is the state the started event must not guess
            // from.
            //
            // 日本語
            // 2 回目の送信は解決しない: その行は未紐付けのまま送信中であり、それこそ started イベントが推測に使ってはならない状態である。
          }),
      );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveConfirm = resolve;
            }),
        );
        harness
          .result()
          .enqueuePrompt('summarize this', [
            { data: 'aGVsbG8=', media_type: 'image/png' },
          ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        harness.result().enqueuePrompt('summarize this');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The daemon starts the image message while its own confirmation is
      // still pending. A second, text-only submission of the same text is in
      // flight and unbound, so a rendered-text match would echo that one
      // instead: right text, missing image, wrong message.
      //
      // 日本語
      // 画像メッセージの確認がまだ保留中のうちに、デーモンがそれを開始する。同じテキストの 2 回目（テキストのみ）の送信が
      // 送信中かつ未紐付けなので、表示テキストで照合すると代わりにそちらをエコーしてしまう。
      // テキストは合っていても画像が欠けた、別のメッセージになる。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'summarize this',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'summarize this',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
      await act(async () => {
        resolveConfirm?.({ pendingPrompts: [] });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: started イベントがスナップショットより先に届いた、クリア済みの画像フォールバックをエコーすること。
  it('echoes a cleared image fallback whose started event beats the snapshot', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      // The session really was idle, so the daemon starts the prompt while the
      // confirming snapshot is still in flight. The row is already gone and the
      // event carries only the rendered placeholder, so the echo has to come
      // from the payload the submit body stashed under this prompt id.
      //
      // 日本語
      // セッションは本当にアイドルだったので、確認スナップショットが送信中のうちにデーモンがプロンプトを開始する。
      // 行は既に無く、イベントは表示用プレースホルダーしか持たないので、エコーは送信処理本体がこのプロンプト ID の下に
      // 退避したペイロードから作る必要がある。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              queuedAt: Date.now(),
              state: 'running',
            },
          ],
        });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      // The late snapshot must not echo a second time, and must not delete a
      // prompt the daemon is already running.
      //
      // 日本語
      // 遅れたスナップショットで 2 回目のエコーをしてはならず、デーモンが既に実行中のプロンプトを削除してもならない。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: プロンプト開始前に削除が失敗した、クリア済みの画像フォールバックをエコーすること。
  it('echoes a cleared image fallback whose removal fails before the prompt starts', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    // A lost DELETE rather than a not-removed answer: this fixture goes on
    // to show the prompt starting, which `{ removed: false }` rules out —
    // that answer means the id is absent, or already removed and hidden.
    //
    // 日本語
    // 「削除されなかった」応答ではなく DELETE 自体の喪失を使う: この fixture はこの後プロンプトの開始を示すが、
    // `{ removed: false }` だとそれはあり得ない。その応答は ID が存在しないか、既に削除されて隠されていることを意味するからである。
    sdkMock.actions.removePendingPrompt.mockRejectedValueOnce(
      new Error('delete lost'),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolvePending = resolve;
              }),
          )
          // The failure re-sync sees the daemon already running the prompt, so
          // it cannot materialize a row for the started event to bind to.
          //
          // 日本語
          // 失敗後の再同期は、デーモンが既にプロンプトを実行中であると見るので、started イベントが紐付くための行を実体化できない。
          .mockResolvedValue({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: '[image]',
                queuedAt: Date.now(),
                state: 'running' as const,
              },
            ],
          });
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The snapshot licensed the removal, but the DELETE failed, so the
      // daemon goes on to start a prompt this client no longer shows.
      //
      // 日本語
      // スナップショットは削除を許可したが DELETE が失敗したので、デーモンはこのクライアントがもう表示していないプロンプトを開始する。
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      // The echo must come from the stashed payload: the row is gone and the
      // event carries only the placeholder. The DELETE was lost, so the
      // client cannot tell whether the daemon ever received it, and the
      // prompt may well have started — as it does here. The request had
      // already failed before this event arrived, so nothing was parked for
      // a replay: the started handler finds the surviving stash and echoes
      // it.
      //
      // 日本語
      // エコーは退避ペイロードから来なければならない: 行は無く、イベントはプレースホルダーしか持たない。DELETE は失われたので、
      // クライアントはデーモンがそれを受け取ったかどうか分からず、プロンプトが開始している可能性は十分ある（ここではそうなる）。
      // このイベントが届く前にリクエストは既に失敗していたので、再生（replay）のために保留されたものは無い。
      // started ハンドラーは残っている退避を見つけてエコーする。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: started イベントが失敗した削除の最中に届いた、クリア済みの画像フォールバックをエコーすること。
  it('echoes a cleared image fallback whose started event lands inside a failed removal', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolvePending = resolve;
              }),
          )
          .mockResolvedValue({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: '[image]',
                queuedAt: Date.now(),
                state: 'running' as const,
              },
            ],
          });
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      // The idle daemon starts the prompt while the DELETE is in flight, so
      // the started event lands inside the removal window and is parked. The
      // DELETE can still come back not-removed — a peer removed the id first,
      // and the doomed prompt runs on to settle — and the replay is what
      // echoes it.
      //
      // 日本語
      // DELETE の送信中にアイドルのデーモンがプロンプトを開始するので、started イベントは削除の時間帯に届いて保留（park）される。
      // DELETE はそれでも「削除されなかった」で返り得る（他者が先に ID を削除し、運命の決まったプロンプトが決着まで走る）。
      // そのとき、それをエコーするのが再生（replay）である。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: started イベントが失敗した削除の最中に届いた、クリア済みのテキストフォールバックをエコーすること。
  it('echoes a cleared text fallback whose started event lands inside a failed removal', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolvePending = resolve;
              }),
          )
          .mockResolvedValue({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: 'cleared mid-removal',
                queuedAt: Date.now(),
                state: 'running' as const,
              },
            ],
          });
        harness.result().enqueuePrompt('cleared mid-removal');
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'cleared mid-removal',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'cleared mid-removal',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // A text-only payload has no echo stash, so the replay comes from the
      // parked event's own text.
      //
      // 日本語
      // テキストのみのペイロードにはエコー用の退避が無いので、再生は保留されたイベント自身のテキストから行う。
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'cleared mid-removal',
        undefined,
        { promptId: 'prompt-1' },
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: プロンプト開始後に遅延クリアが失敗した画像フォールバックをエコーすること。
  it('echoes an image fallback whose deferred clear fails after the prompt starts', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          // The confirming snapshot fails, so the clear is parked until a
          // later snapshot can say what the daemon holds.
          //
          // 日本語
          // 確認スナップショットが失敗するので、デーモンが何を保持しているかを後のスナップショットが示せるまで、クリアは保留される。
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectPending = reject;
              }),
          )
          .mockResolvedValueOnce({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: '[image]',
                queuedAt: Date.now(),
                state: 'queued' as const,
              },
            ],
          })
          .mockResolvedValue({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: '[image]',
                queuedAt: Date.now(),
                state: 'running' as const,
              },
            ],
          });
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The follow-up snapshot lists the prompt as queued, which licenses the
      // deferred removal; the daemon then starts it while the DELETE is in
      // flight, and the removal fails.
      //
      // 日本語
      // 続くスナップショットはプロンプトをキュー済みとして載せ、遅延していた削除を許可する。その後 DELETE の送信中に
      // デーモンがそれを開始し、削除は失敗する。
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledOnce();
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 失敗した削除の再同期で行が実体化された、クリア済みの画像フォールバックをエコーすること。
  it('echoes a cleared image fallback whose failed removal re-sync materializes a row', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    // A lost DELETE rather than a not-removed answer: only a request that
    // never arrived can leave the prompt queued for the re-sync to find.
    //
    // 日本語
    // 「削除されなかった」応答ではなく DELETE の喪失を使う: 届かなかったリクエストだけが、再同期で見つかるよう
    // プロンプトをキュー済みのまま残せるからである。
    sdkMock.actions.removePendingPrompt.mockRejectedValueOnce(
      new Error('delete lost'),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolvePending = resolve;
              }),
          )
          // The removal never reached the daemon, so the prompt is still
          // queued and the failure re-sync materializes a summary-only row
          // for it — the daemon's summary cannot reproduce the image.
          //
          // 日本語
          // 削除はデーモンに届かなかったので、プロンプトはまだキュー済みで、失敗後の再同期が要約のみの行を実体化する。
          // デーモンの要約では画像を再現できない。
          .mockResolvedValue({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: '[image]',
                queuedAt: Date.now(),
                state: 'queued' as const,
              },
            ],
          });
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      // The started event resolves the materialized row by id, but that row
      // is summary-only and cannot be echoed — the stashed payload must
      // outrank it.
      //
      // 日本語
      // started イベントは実体化された行を ID で解決するが、その行は要約のみでエコーできない。退避ペイロードがそれより優先されなければならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: クリア済みのファイル付きフォールバックを、ファイルチップごとエコーすること。
  it('echoes a cleared file fallback with its file chips', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    const file = { name: 'notes.txt', media_type: 'text/plain' };
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('', undefined, [file]);
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      // A caption-less file message renders as nothing, so the started event
      // carries no text either: the echo has to come from the payload the
      // submit body stashed, or a message the daemon received with a file
      // chip never reaches the transcript.
      //
      // 日本語
      // キャプションの無いファイルメッセージは何も表示されないので、started イベントもテキストを持たない。エコーは送信処理本体が
      // 退避したペイロードから作る必要がある。さもないと、デーモンがファイルチップ付きで受け取ったメッセージがトランスクリプトに届かない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        undefined,
        { promptId: 'prompt-1' },
        [{ name: 'notes.txt', mimeType: 'text/plain' }],
      );
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '',
              queuedAt: Date.now(),
              state: 'running',
            },
          ],
        });
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 削除が失敗しプロンプトが実行された、クリア済みフォールバックの完了コールバックを呼ぶこと。
  it('completes a cleared fallback whose removal fails and the prompt runs', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolvePending = resolve;
              }),
          )
          .mockResolvedValue({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: '[image]',
                queuedAt: Date.now(),
                state: 'running' as const,
              },
            ],
          });
        harness
          .result()
          .enqueuePrompt(
            '',
            [{ data: 'aGVsbG8=', media_type: 'image/png' }],
            undefined,
            onComplete,
          );
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The removal came back not-removed, so the daemon no longer holds
      // the prompt as removable and it runs on: its message was replayed
      // into the transcript and its completion callback must fire.
      //
      // 日本語
      // 削除は「削除されなかった」で返ったので、デーモンはもうプロンプトを削除可能な状態で保持しておらず、それは実行され続ける。
      // そのメッセージはトランスクリプトに再生され、完了コールバックも呼ばれなければならない。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(onComplete).not.toHaveBeenCalled();
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(onComplete).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 遅延削除が失敗しプロンプトが実行された、クリア済みフォールバックの完了コールバックを呼ぶこと。
  it('completes a cleared fallback whose deferred removal fails and the prompt runs', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectPending = reject;
              }),
          )
          .mockResolvedValueOnce({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: '[image]',
                queuedAt: Date.now(),
                state: 'queued' as const,
              },
            ],
          })
          .mockResolvedValue({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: '[image]',
                queuedAt: Date.now(),
                state: 'running' as const,
              },
            ],
          });
        harness
          .result()
          .enqueuePrompt(
            '',
            [{ data: 'aGVsbG8=', media_type: 'image/png' }],
            undefined,
            onComplete,
          );
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledOnce();
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(onComplete).not.toHaveBeenCalled();
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(onComplete).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 失敗した削除の最中にターンがエラーになった、クリア済みの画像フォールバックをエコーすること。
  it('echoes a cleared image fallback whose turn errors inside a failed removal', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolvePending = resolve;
              }),
          )
          .mockResolvedValue({ pendingPrompts: [] });
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      // The daemon starts the prompt and the turn errors while the DELETE is
      // still in flight: the terminal event settles the prompt, but the echo
      // stash must survive until the removal's outcome is known.
      //
      // 日本語
      // DELETE がまだ送信中の間に、デーモンがプロンプトを開始し、ターンがエラーになる。終了イベントはプロンプトを決着させるが、
      // エコー用の退避は削除の結果が分かるまで残っていなければならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
          {
            type: 'turn_error',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 保留中の別の送信によって started イベントが抑止された、クリア済みのテキストフォールバックをエコーすること。
  it('echoes a cleared text fallback whose started event a pending submission suppressed', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      // The second submission never settles, leaving an unbound submitting
      // row that suppresses the started event's raw-text echo.
      //
      // 日本語
      // 2 回目の送信は決着しないので、未紐付けの送信中行が残り、それが started イベントの生テキストによるエコーを抑止する。
      .mockImplementationOnce(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('first message');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        harness.result().enqueuePrompt('second message');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // The started event carries the full text, but echoing it raw while an
      // unrelated submission is still unbound would risk stealing that row's
      // echo — so it is suppressed, and the park records the start for the
      // submit body to consume.
      //
      // 日本語
      // started イベントは全文を持っているが、無関係な送信がまだ未紐付けの間に生のままエコーすると、その行のエコーを
      // 奪ってしまう恐れがある。そこで抑止し、保留（park）に開始を記録して、送信処理本体が消費するのに任せる。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'first message',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'first message',
              queuedAt: Date.now(),
              state: 'running',
            },
          ],
        });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'first message',
        undefined,
        { promptId: 'prompt-1' },
        undefined,
      );
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 自分のスナップショットより後に保留された開始を持つ、クリア済みフォールバックを削除しないこと。
  it('does not remove a cleared fallback whose parked start its own snapshot postdates', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementationOnce(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('first message');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        harness.result().enqueuePrompt('second message');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The start parks before the confirming snapshot resolves. The
      // started handler's refresh waits the in-flight confirmation out
      // rather than superseding it, so this snapshot resolves 'refreshed'
      // and still lists the prompt 'queued' — what blocks the removal is
      // the parked-start marker, and the park's echo is consumed instead.
      //
      // 日本語
      // 開始は確認スナップショットの解決前に保留される。started ハンドラーのリフレッシュは送信中の確認を追い越さずに終わるのを待つので、
      // このスナップショットは 'refreshed' として解決し、プロンプトをまだ 'queued' と載せている。
      // 削除を阻むのは保留された開始のマーカーであり、代わりに保留のエコーが消費される。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'first message',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'first message',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'first message',
        undefined,
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 失敗した削除の最中にターンが取り消された、クリア済みフォールバックの完了コールバックを呼ぶこと。
  it('completes a cleared fallback whose turn is cancelled inside a failed removal', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolvePending = resolve;
              }),
          )
          .mockResolvedValue({ pendingPrompts: [] });
        harness
          .result()
          .enqueuePrompt(
            '',
            [{ data: 'aGVsbG8=', media_type: 'image/png' }],
            undefined,
            onComplete,
          );
        await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The prompt starts and its turn is cancelled while the DELETE is in
      // flight: a cancelled turn still counts as completed for a prompt the
      // daemon demonstrably started, so the failed removal's callback settle
      // fires immediately instead of registering into a void.
      //
      // 日本語
      // DELETE の送信中にプロンプトが開始し、そのターンが取り消される。デーモンが明らかに開始したプロンプトにとって、
      // 取り消されたターンも完了に数えられる。そのため失敗した削除によるコールバックの決着は、空振りの登録ではなく即座に実行される。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
          {
            type: 'turn_complete',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              stopReason: 'cancelled',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(onComplete).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 保留された開始があっても、最終的に削除が成功したら何もエコーしないこと。
  it('echoes nothing when a parked start still ends in a successful removal', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolvePending = resolve;
              }),
          )
          .mockResolvedValue({ pendingPrompts: [] });
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The removal succeeded: the daemon confirmed the prompt is gone, so
      // the parked start stays dropped and nothing is replayed.
      //
      // 日本語
      // 削除は成功した: デーモンがプロンプトの消滅を確認したので、保留された開始は破棄されたままで、何も再生されない。
      await act(async () => {
        resolveRemoval?.({ removed: true });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 保留された開始の後に遅延クリアが成功したら、何もエコーしないこと。
  it('echoes nothing when a deferred clear succeeds after a parked start', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectPending = reject;
              }),
          )
          .mockResolvedValueOnce({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: '[image]',
                queuedAt: Date.now(),
                state: 'queued' as const,
              },
            ],
          })
          .mockResolvedValue({ pendingPrompts: [] });
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledOnce();
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        resolveRemoval?.({ removed: true });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 後のスナップショットが実行中と報告する、クリア済みフォールバックを削除しないこと。
  it('does not remove a cleared fallback a later snapshot reports running', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectPending = reject;
              }),
          )
          .mockResolvedValue({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: 'cleared then started',
                queuedAt: Date.now(),
                state: 'running' as const,
              },
            ],
          });
        harness.result().enqueuePrompt('cleared then started');
        await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      // The confirmation fails, and the next snapshot finds the prompt
      // already running: the deferred clear must drop the entry rather than
      // abort a live turn.
      //
      // 日本語
      // 確認が失敗し、次のスナップショットではプロンプトが既に実行中: 遅延クリアは実行中のターンを中断するのではなく、エントリを破棄しなければならない。
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: DELETE 応答より先に removed イベントが届いた遅延クリアを、完了扱いにしないこと。
  it('does not complete a deferred clear whose removed event beats the DELETE response', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectPending = reject;
              }),
          )
          .mockResolvedValueOnce({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: '[image]',
                queuedAt: Date.now(),
                state: 'queued' as const,
              },
            ],
          })
          .mockResolvedValue({ pendingPrompts: [] });
        harness
          .result()
          .enqueuePrompt(
            '',
            [{ data: 'aGVsbG8=', media_type: 'image/png' }],
            undefined,
            onComplete,
          );
        await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledOnce();
      // The daemon publishes the removal event before the DELETE response
      // arrives; by then the callback must already be unregistered, or the
      // event's handler fires it for a message that never ran.
      //
      // 日本語
      // デーモンは DELETE 応答より前に削除イベントを発行する。その時点でコールバックは登録解除済みでなければならない。
      // さもないと、イベントのハンドラーが実行されなかったメッセージについてコールバックを呼んでしまう。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_completed',
            promptId: 'prompt-1',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              state: 'removed',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      await act(async () => {
        resolveRemoval?.({ removed: true });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(onComplete).not.toHaveBeenCalled();
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 抑止された開始がターン終了時に消費される、クリア済みのテキストフォールバックをエコーすること。
  it('echoes a cleared text fallback whose suppressed start is consumed at turn end', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementationOnce(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('first message');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        harness.result().enqueuePrompt('second message');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The snapshot resolves first: the body has no park to consume yet and
      // nothing else to echo for a text-only payload, so it returns quietly.
      //
      // 日本語
      // スナップショットが先に解決する: 本体にはまだ消費すべき保留が無く、テキストのみのペイロードで他にエコーするものも無いので、静かに戻る。
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'first message',
              queuedAt: Date.now(),
              state: 'running',
            },
          ],
        });
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The started event arrives after the body returned and its raw-text
      // echo is suppressed by the unrelated in-flight submission, so the
      // start is parked with the body gone.
      //
      // 日本語
      // started イベントは本体が戻った後に届き、その生テキストのエコーは無関係な送信中の送信に抑止されるので、本体不在のまま開始が保留される。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'first message',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'first message',
        undefined,
        { promptId: 'prompt-1' },
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 後のスナップショットがキュー済みと確認したら、クリア済みフォールバックを削除すること。
  it('removes a cleared fallback once a later snapshot confirms it is queued', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectPending = reject;
            }),
        );
        harness.result().enqueuePrompt('cleared then resurrected');
        await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      // The confirmation fails, and every later snapshot is the daemon telling
      // the truth: it still holds the message the user cleared.
      //
      // 日本語
      // 確認は失敗し、その後のスナップショットはすべてデーモンが真実を告げている: ユーザーがクリアしたメッセージをまだ保持している。
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            text: 'cleared then resurrected',
            queuedAt: Date.now(),
            state: 'queued' as const,
          },
        ],
      });
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The confirmation proved nothing, so nothing was removed then. This
      // snapshot is the positive evidence: the user's clear is applied to it
      // instead of letting the cancelled message reappear in the queue and run.
      //
      // 日本語
      // 確認は何も証明しなかったので、その時点では何も削除しなかった。このスナップショットが肯定的な証拠になる。
      // 取り消したメッセージがキューに再表示されて実行されないよう、ユーザーのクリアをここで適用する。
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 遅延クリアがプロンプトの削除に失敗したら、再同期すること。
  it('re-syncs when a deferred clear fails to remove the prompt', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    // A rejected DELETE is the reachable way to fail a removal: the request
    // may never have arrived, so the daemon can still hold the message
    // queued. A resolved `{ removed: false }` cannot — it means the id is
    // absent, or a running prompt was already removed and is hidden from
    // every later snapshot.
    //
    // 日本語
    // 拒否された DELETE（reject）が、削除失敗を起こせる現実的な方法である: リクエストは届かなかったかもしれず、
    // デーモンはまだメッセージをキューに保持し得る。一方 resolve された `{ removed: false }` ではそうならない。
    // それは ID が存在しないか、実行中のプロンプトが既に削除され以後のスナップショットから隠されていることを意味する。
    sdkMock.actions.removePendingPrompt.mockRejectedValue(
      new Error('delete lost'),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectPending = reject;
            }),
        );
        harness.result().enqueuePrompt('cleared but kept');
        await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            text: 'cleared but kept',
            queuedAt: Date.now(),
            state: 'queued' as const,
          },
        ],
      });
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The removal never reached the daemon, so it still holds the message:
      // the row has to be visible again instead of silently missing from the
      // queue until the daemon runs it.
      //
      // 日本語
      // 削除はデーモンに届かなかったので、デーモンはまだメッセージを保持している。デーモンが実行するまでキューから
      // 黙って消えているのではなく、行を再び表示しなければならない。
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 遅延クリアが削除したプロンプトの完了コールバックを呼ばないこと。
  it('does not complete a prompt its deferred clear removed', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectPending = reject;
            }),
        );
        harness
          .result()
          .enqueuePrompt(
            'cleared with a callback',
            undefined,
            undefined,
            onComplete,
          );
        await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            text: 'cleared with a callback',
            queuedAt: Date.now(),
            state: 'queued' as const,
          },
        ],
      });
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledOnce();
      // The daemon reports the removal it was asked for. The message never
      // ran, so its completion callback must not fire: a cancelled message
      // reporting completion is the opposite of what the caller asked.
      //
      // 日本語
      // デーモンは依頼どおりの削除を報告する。メッセージは実行されていないので、完了コールバックを呼んではならない。
      // 取り消したメッセージが完了を報告するのは、呼び出し側の要求の正反対である。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_completed',
            promptId: 'prompt-1',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              state: 'removed',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(onComplete).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 抑止された開始が確認中に取り消された、クリア済みフォールバックの完了コールバックを呼ぶこと。
  it('completes a cleared fallback whose suppressed start was cancelled mid-confirmation', async () => {
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'running';
          }>;
        }) => void)
      | undefined;
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementationOnce(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness
          .result()
          .enqueuePrompt('first message', undefined, undefined, onComplete);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        harness.result().enqueuePrompt('second message');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The start's raw echo is suppressed by the unrelated in-flight
      // submission, so it is parked; the cancelled turn then settles it.
      //
      // 日本語
      // 開始の生エコーは無関係な送信中の送信に抑止されるので保留され、その後取り消されたターンがそれを決着させる。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'first message',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              stopReason: 'cancelled',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      // The settle echoes the suppressed start; the cancelled turn of a
      // started prompt still counts as completed for the callback the body
      // settles when its confirming snapshot returns.
      //
      // 日本語
      // 決着処理が抑止されていた開始をエコーする。開始済みプロンプトの取り消されたターンも、確認スナップショットが返ったときに
      // 本体が決着させるコールバックにとっては完了に数えられる。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(onComplete).not.toHaveBeenCalled();
      await act(async () => {
        resolvePending?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'first message',
              queuedAt: Date.now(),
              state: 'running',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(onComplete).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 受理の応答が届く前にターンが終わったら、紐付け済みのペイロードをエコーすること。
  it('echoes the bound payload when the turn ends before the admission lands', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    // The admission response has not landed when the events below arrive.
    // 以下のイベントが届く時点では、受理の応答はまだ届いていない。
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () => new Promise(() => {}),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The start outruns the admission response: the row is unbound, the
      // placeholder matches nothing by content, and the raw-text branch is
      // suppressed by the in-flight row itself — so the start is parked.
      //
      // 日本語
      // 開始が受理の応答を追い越す: 行は未紐付けで、プレースホルダーは内容で何にも一致せず、生テキストの分岐は
      // 送信中の行自身に抑止される。そのため開始は保留される。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // A refresh in the same window binds the row to the prompt id through
      // the fully hydrated content match.
      //
      // 日本語
      // 同じ時間帯のリフレッシュが、完全に実体化された内容の一致によって行をプロンプト ID に紐付ける。
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(
        harness
          .result()
          .queuedPrompts.some((row) => row.serverPromptId === 'prompt-1'),
      ).toBe(true);
      // The turn ends before the admission lands: the settle-time echo must
      // come from the bound row's payload, not the parked placeholder text.
      //
      // 日本語
      // 受理が届く前にターンが終わる: 決着時のエコーは保留されたプレースホルダーのテキストではなく、紐付け済み行のペイロードから作る必要がある。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_error',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 2 回目の終了イベントで、保留された開始を再エコーしないこと。
  it('does not re-echo a parked start on a second terminal event', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () => new Promise(() => {}),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('echo once');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      // The row is gone, so the started event echoes the raw text and parks
      // the id as the already-started marker.
      //
      // 日本語
      // 行は無いので、started イベントは生テキストをエコーし、ID を「開始済み」マーカーとして保留する。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'echo once',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // A duplicate terminal delivery must not re-append the message.
      // 重複して届いた終了イベントで、メッセージを再追記してはならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_error',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 古いスナップショットがその開始より前のものである、クリア済みフォールバックを削除しないこと。
  it('does not remove a cleared fallback whose start the stale snapshot predates', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    let resolveNext:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectPending = reject;
              }),
          )
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolveNext = resolve;
              }),
          );
        harness.result().enqueuePrompt('stale clear');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The deferred clear is parked. The daemon then starts the prompt while
      // the follow-up snapshot is in flight: the client echoes the start, and
      // the snapshot the daemon answered before the start must not license a
      // DELETE that aborts the running turn.
      //
      // 日本語
      // 遅延クリアが保留される。続くスナップショットの送信中にデーモンがプロンプトを開始する: クライアントは開始をエコーし、
      // デーモンが開始前に返したスナップショットが、実行中のターンを中断する DELETE を許可してはならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'stale clear',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      await act(async () => {
        resolveNext?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'stale clear',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 保留された開始が古いスナップショットを覆す場合、クリア済みフォールバックを再実体化しないこと。
  it('does not re-materialize a cleared fallback whose parked start overrules the stale snapshot', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    let resolveNext:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementation(() => new Promise(() => {}));
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectPending = reject;
              }),
          )
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolveNext = resolve;
              }),
          );
        harness.result().enqueuePrompt('stale clear');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // A different-text submission is in flight, so the started event's raw
      // echo is suppressed and the start only parks: the snapshot the daemon
      // answered before it must neither license a DELETE nor re-materialize
      // the message the user cancelled.
      //
      // 日本語
      // テキストの異なる送信が送信中なので、started イベントの生エコーは抑止され、開始は保留されるだけ。
      // それより前にデーモンが返したスナップショットは、DELETE を許可することも、ユーザーが取り消したメッセージを再実体化することもしてはならない。
      await act(async () => {
        harness.result().enqueuePrompt('unrelated text');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'stale clear',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        // Later snapshots report the started prompt as running — the state
        // the daemon is actually in — so a phantom row materialized from
        // the stale snapshot would be retained, not cleaned up.
        //
        // 日本語
        // 後のスナップショットは開始されたプロンプトを実行中（デーモンの実際の状態）と報告する。
        // そのため古いスナップショットから実体化された幻の行は、片付けられずに残ってしまう。
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'stale clear',
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        resolveNext?.({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'stale clear',
              queuedAt: Date.now(),
              state: 'queued',
            },
          ],
        });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      // The cancelled message must not reappear in the queue: only the
      // unrelated in-flight submission's own row survives.
      //
      // 日本語
      // 取り消したメッセージがキューに再表示されてはならない: 残るのは無関係な送信中の送信自身の行だけ。
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'unrelated text',
          serverState: 'submitting',
        }),
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 決着したフォールバックの紐付け済み行が、他の送信中の送信より優先してエコーされること。
  it('echoes a settled fallback whose bound row wins over a foreign in-flight submission', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      // The first admission lands only after its start and settle events.
      // 1 回目の受理は、その開始イベントと決着イベントの後でようやく届く。
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      // The second admission never lands within the test.
      // 2 回目の受理はテスト中に届かない。
      .mockImplementationOnce(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // A second image-only submission stays unbound with its admission in
      // flight: its blank row renders the same placeholder, so a text-match
      // guard cannot tell it apart from the first prompt's own — and it
      // predates the park below, so the settle cannot use the frontier to
      // rule it out.
      //
      // 日本語
      // 2 回目の画像のみの送信が、受理送信中のまま未紐付けで残る。その空の行は同じプレースホルダーで表示されるので、
      // テキスト一致のガードでは 1 回目のプロンプト自身のものと区別できない。しかも下の保留より前からあるので、
      // 決着処理は「境界（frontier）」でそれを除外することもできない。
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'c2Vjb25k', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The start outruns the admission: no stash exists yet, the unbound
      // row refuses the content-less event, and the raw-text branch is
      // suppressed by the row itself — so the start is parked, and the
      // follow-up refresh binds the row by content.
      //
      // 日本語
      // 開始が受理を追い越す: 退避はまだ無く、未紐付けの行は内容の無いイベントを拒否し、生テキストの分岐は行自身に抑止される。
      // そのため開始は保留され、続くリフレッシュが内容で行を紐付ける。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(
        harness
          .result()
          .queuedPrompts.some((row) => row.serverPromptId === 'prompt-1'),
      ).toBe(true);
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The first turn ends: the parked start must be echoed from the bound
      // row's payload, not skipped over the foreign in-flight row.
      //
      // 日本語
      // 1 回目のターンが終わる: 保留された開始は紐付け済み行のペイロードからエコーされなければならず、
      // 他の送信中の行を理由に飛ばされてはならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
      // The late admission must not echo a second time.
      // 遅れて届いた受理が 2 回目のエコーをしてはならない。
      await act(async () => {
        resolveFirst?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 確認に失敗したフォールバックが後で完了したら、コールバックを決着させること。
  it('settles the callback when a fallback whose confirmation failed later completes', async () => {
    const onComplete = vi.fn();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockRejectedValueOnce(new Error('pending snapshot unavailable'))
          .mockResolvedValue({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: 'confirm later',
                queuedAt: Date.now(),
                state: 'queued' as const,
                originatorClientId: CLIENT_ID,
              },
            ],
          });
        harness
          .result()
          .enqueuePrompt('confirm later', undefined, undefined, onComplete);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The confirmation failed, so the row is still submitting; the next
      // snapshot binds it by content, and its completion must fire the
      // callback the body registered.
      //
      // 日本語
      // 確認は失敗したので行はまだ送信中。次のスナップショットが内容で紐付け、その完了で本体が登録したコールバックが呼ばれなければならない。
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(onComplete).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 決着処理が、より新しい同テキストの送信の後ろに保留される、クリア済みテキストフォールバックをエコーすること。
  it('echoes a cleared text fallback whose settle parks behind a younger same-text submission', async () => {
    let rejectPending: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementation(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          .mockImplementationOnce(
            () =>
              new Promise((_resolve, reject) => {
                rejectPending = reject;
              }),
          )
          .mockResolvedValue({
            pendingPrompts: [
              {
                promptId: 'prompt-1',
                text: 'hello',
                queuedAt: Date.now(),
                state: 'running' as const,
              },
            ],
          });
        harness.result().enqueuePrompt('hello');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      // An unrelated unbound row is in flight, so the started event's raw
      // echo is suppressed and the start is parked.
      //
      // 日本語
      // 無関係な未紐付け行が送信中なので、started イベントの生エコーは抑止され、開始は保留される。
      await act(async () => {
        harness.result().enqueuePrompt('unrelated');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        rejectPending?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'hello',
            },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // A same-text submission younger than the park cannot be the parked
      // prompt's own in-flight admission, so the settle must not defer to it.
      //
      // 日本語
      // 保留より新しい同テキストの送信は、保留されたプロンプト自身の送信中の受理ではあり得ないので、決着処理はそれに譲ってはならない。
      await act(async () => {
        harness.result().enqueuePrompt('hello');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_error',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 3; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'hello',
        undefined,
        { promptId: 'prompt-1' },
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 一致するだけの表示済みプロンプトのために、同一画像の送信を横取りしないこと。
  it('does not claim an identical image submission for the displayed prompt it merely matches', async () => {
    let resolveSecond: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const image = { data: 'aGVsbG8=', media_type: 'image/png' } as const;
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // The first prompt starts and is displayed with its image.
      // 1 つ目のプロンプトが開始し、画像付きで表示される。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The user sends the identical image again; its admission is in flight
      // when a refresh's snapshot — taken before the second admission
      // registered — lists only the first prompt, whose content the second
      // row matches byte-for-byte.
      //
      // 日本語
      // ユーザーは同じ画像をもう一度送る。その受理が送信中の間に、2 回目の受理が登録される前に取られたリフレッシュの
      // スナップショットが 1 つ目のプロンプトだけを載せており、2 つ目の行はその内容とバイト単位で一致する。
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // A refresh resolving in this window lists only the displayed
      // prompt-1, whose content the second row matches byte-for-byte.
      //
      // 日本語
      // この時間帯に解決したリフレッシュは表示済みの prompt-1 だけを載せ、2 つ目の行はその内容とバイト単位で一致する。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The second row must survive: it is a different message, and its body
      // binds it to the id the daemon returned for it.
      //
      // 日本語
      // 2 つ目の行は残らなければならない: それは別メッセージであり、その本体がデーモンから返された ID に紐付ける。
      expect(
        harness
          .result()
          .queuedPrompts.filter((row) => row.serverPromptId !== 'prompt-1')
          .length,
      ).toBeGreaterThan(0);
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
            {
              promptId: 'prompt-2',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        resolveSecond?.({ promptId: 'prompt-2' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(
        harness
          .result()
          .queuedPrompts.some((row) => row.serverPromptId === 'prompt-2'),
      ).toBe(true);
      // And when the second prompt starts, the echo carries the image.
      // そして 2 つ目のプロンプトが開始したとき、エコーは画像を含む。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-2',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-2',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(2);
      expect(harness.store.appendLocalUserMessage).toHaveBeenLastCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-2' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 一致するだけの表示済みプロンプトのために、同一の注釈付き送信を横取りしないこと。
  it('does not claim an identical annotated submission for the displayed prompt it merely matches', async () => {
    let resolveSecond: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const fileText = '@docs/notes.txt';
    const text = `${fileText} explain this`;
    const annotation = {
      type: 'reference' as const,
      start: 0,
      end: fileText.length,
      text: fileText,
      reference: {
        id: 'file:docs/notes.txt',
        kind: 'file' as const,
        value: 'docs/notes.txt',
      },
    };
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text,
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        harness
          .result()
          .enqueuePrompt(text, undefined, undefined, undefined, [annotation]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // The first prompt starts and is displayed with its reference chip.
      // 1 つ目のプロンプトが開始し、参照チップ付きで表示される。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: { sessionId: 'session-a', promptId: 'prompt-1', text },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The user sends the identical annotated message again; its admission
      // is in flight when a refresh's snapshot — taken before the second
      // admission registered — lists only the first prompt, whose rendered
      // text the second row matches exactly.
      //
      // 日本語
      // ユーザーは同じ注釈付きメッセージをもう一度送る。その受理が送信中の間に、2 回目の受理が登録される前に取られた
      // リフレッシュのスナップショットが 1 つ目のプロンプトだけを載せ、2 つ目の行はその表示テキストと完全に一致する。
      await act(async () => {
        harness
          .result()
          .enqueuePrompt(text, undefined, undefined, undefined, [annotation]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The second row must survive unbound: it is a different message, and
      // its body binds it to the id the daemon returned for it.
      //
      // 日本語
      // 2 つ目の行は未紐付けのまま残らなければならない: それは別メッセージであり、その本体がデーモンから返された ID に紐付ける。
      expect(
        harness
          .result()
          .queuedPrompts.filter((row) => row.serverPromptId !== 'prompt-1')
          .length,
      ).toBeGreaterThan(0);
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text,
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
            {
              promptId: 'prompt-2',
              text,
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        resolveSecond?.({ promptId: 'prompt-2' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(
        harness
          .result()
          .queuedPrompts.some((row) => row.serverPromptId === 'prompt-2'),
      ).toBe(true);
      // And when the second prompt starts, the echo carries the reference
      // chip.
      //
      // 日本語
      // そして 2 つ目のプロンプトが開始したとき、エコーは参照チップを含む。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-2',
            originatorClientId: CLIENT_ID,
            data: { sessionId: 'session-a', promptId: 'prompt-2', text },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(2);
      expect(harness.store.appendLocalUserMessage).toHaveBeenLastCalledWith(
        text,
        undefined,
        { promptId: 'prompt-2', inputAnnotations: [annotation] },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同一の送信中の送信の背後で本体が未紐付けのまま戻った、決着済みの再送信をエコーすること。
  it('echoes a settled resubmission whose body returned unbound behind an identical in-flight submission', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementation(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      // Two identical text-only resubmissions in flight at once.
      // 同一のテキストのみ再送信が 2 つ同時に送信中。
      await act(async () => {
        harness.result().enqueuePrompt('same question');
        for (let i = 0; i < 4; i++) await Promise.resolve();
        harness.result().enqueuePrompt('same question');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // The first body's confirmation snapshot fails, so it returns with its
      // row still unbound — no echo is owed from it anymore.
      //
      // 日本語
      // 1 つ目の本体の確認スナップショットが失敗するので、行は未紐付けのまま戻る。もうそこからエコーされることはない。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockRejectedValueOnce(
          new Error('pending snapshot unavailable'),
        );
        resolveFirst?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The daemon starts the first prompt while both rows are unbound: the
      // rendered text is ambiguous, so the started handler parks the echo.
      //
      // 日本語
      // 両方の行が未紐付けのままデーモンが 1 つ目のプロンプトを開始する: 表示テキストが曖昧なので、started ハンドラーはエコーを保留する。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'same question',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The settle is the last chance: the matching rows are not admissions
      // that will still echo — the first prompt's own body already returned.
      //
      // 日本語
      // 決着が最後の機会: 一致する行は、まだエコーする予定の受理ではない（1 つ目のプロンプト自身の本体は既に戻っている）。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            promptId: 'prompt-1',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'same question',
        undefined,
        { promptId: 'prompt-1' },
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: クリアされた初回の画像送信が実際には実行され、その削除が %s の場合、本物のペイロードをエコーすること。
  it.each(['refused', 'failed'] as const)(
    'echoes the real payload when a cleared first-time image submission still runs and its removal is %s',
    async (mode) => {
      let resolveFirst: ((value: { promptId: string }) => void) | undefined;
      sdkMock.actions.submitPrompt
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockImplementation(() => new Promise(() => {}));
      if (mode === 'refused') {
        sdkMock.actions.removePendingPrompt.mockResolvedValue({
          removed: false,
        });
      } else {
        // A rejected DELETE is the same "the prompt may still run" case for
        // the echo: the stash must survive it too.
        //
        // 日本語
        // 拒否された DELETE も、エコーにとっては同じ「プロンプトはまだ実行され得る」ケース。退避はこれも生き延びなければならない。
        sdkMock.actions.removePendingPrompt.mockRejectedValue(
          new Error('delete lost'),
        );
      }
      const image = { data: 'aGVsbG8=', media_type: 'image/png' } as const;
      const harness = createHarness();
      try {
        await harness.render({ streamingState: 'idle' });
        // An image-only submission whose admission is still in flight.
        // 受理がまだ送信中の、画像のみの送信。
        await act(async () => {
          harness.result().enqueuePrompt('', [image]);
          for (let i = 0; i < 6; i++) await Promise.resolve();
        });
        expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
        // The user clears the queue before the admission lands: the row drops
        // locally, and the body can only hand the prompt to the daemon's
        // removal path once the id arrives.
        //
        // 日本語
        // 受理が届く前にユーザーがキューをクリアする: 行はローカルで除去され、本体は ID が届いて初めてプロンプトをデーモンの削除経路に渡せる。
        act(() => {
          harness.result().clearQueuedPrompts();
        });
        expect(harness.result().queuedPrompts).toEqual([]);
        // A turn is active by the time the admission resolves, and the
        // DELETE comes back not-removed — the daemon answers that only for
        // a prompt it no longer holds (absent, or already removed elsewhere
        // while the doomed prompt runs on), which the client cannot tell
        // from "still running", so the stash must survive it either way.
        //
        // 日本語
        // 受理が解決する時点ではターンがアクティブで、DELETE は「削除されなかった」で返る。デーモンがそう答えるのは
        // もう保持していないプロンプト（存在しない、または運命の決まったプロンプトが走り続ける間に他所で削除済み）の場合だけで、
        // クライアントはそれを「まだ実行中」と区別できない。どちらにせよ退避は生き延びなければならない。
        await harness.render({
          streamingState: 'responding',
          sessionHasActivePrompt: true,
        });
        await act(async () => {
          resolveFirst?.({ promptId: 'prompt-1' });
          for (let i = 0; i < 8; i++) await Promise.resolve();
        });
        expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
          'prompt-1',
          { sessionId: 'session-a' },
        );
        // An unrelated submission is in flight, so the started event's raw
        // echo is suppressed and the start parks — the payload must come from
        // the body's stash, not from the event's '[image]' rendering.
        //
        // 日本語
        // 無関係な送信が送信中なので、started イベントの生エコーは抑止されて開始は保留される。ペイロードはイベントの '[image]' 表示ではなく、本体の退避から来なければならない。
        await act(async () => {
          sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
            (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
              opts?.onAdmissionStarted?.();
              return Promise.resolve({
                accepted: false,
                reason: 'session_idle',
              });
            },
          );
          harness.result().enqueuePrompt('unrelated');
          for (let i = 0; i < 6; i++) await Promise.resolve();
        });
        expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
        await act(async () => {
          sdkMock.publishPendingEvents([
            {
              type: 'pending_prompt_started',
              promptId: 'prompt-1',
              originatorClientId: CLIENT_ID,
              data: {
                sessionId: 'session-a',
                promptId: 'prompt-1',
                text: '[image]',
              },
            },
          ]);
          for (let i = 0; i < 6; i++) await Promise.resolve();
        });
        expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
        expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
          '',
          [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
          { promptId: 'prompt-1' },
          undefined,
        );
        // The settle must not echo the placeholder a second time.
        // 決着処理がプレースホルダーを 2 回目にエコーしてはならない。
        await act(async () => {
          sdkMock.publishPendingEvents([
            {
              type: 'turn_complete',
              promptId: 'prompt-1',
              data: { sessionId: 'session-a', promptId: 'prompt-1' },
            },
          ]);
          for (let i = 0; i < 6; i++) await Promise.resolve();
        });
        expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      } finally {
        await harness.dispose();
      }
    },
  );

  // 【補足】検証内容: 受理開始前に送信が失敗したら、横取りされた下書きを復元すること。
  it('restores a claimed draft when the submission fails before admission starts', async () => {
    let rejectSecond: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSecond = reject;
          }),
      );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'same text',
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        harness.result().enqueuePrompt('same text');
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The identical resubmission is in flight when a sync whose snapshot
      // predates its admission claims the row for the displayed prompt.
      //
      // 日本語
      // 同一内容の再送信が送信中のとき、その受理より古いスナップショットを持つ同期が、表示済みプロンプトのために行を横取りする。
      await act(async () => {
        harness.result().enqueuePrompt('same text');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      // Nothing reached the daemon, so the failure path still owns the
      // claimed row: the draft is restored and the failure reported.
      //
      // 日本語
      // デーモンには何も届いていないので、横取りされた行は引き続き失敗処理の担当: 下書きが復元され、失敗が報告される。
      await act(async () => {
        rejectSecond?.(new Error('network lost'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.editor.setText).toHaveBeenCalledWith('same text');
      expect(harness.reportError).toHaveBeenCalledTimes(1);
      expect(harness.reportError).toHaveBeenCalledWith(
        expect.any(Error),
        'queue.queueFailed',
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: クリアされた初回送信の削除が %s でプロンプトが実行された場合、完了コールバックを呼ぶこと。
  it.each(['refused', 'failed'] as const)(
    'completes a cleared first-time submission whose removal is %s and the prompt runs',
    async (mode) => {
      let resolveFirst: ((value: { promptId: string }) => void) | undefined;
      sdkMock.actions.submitPrompt
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveFirst = resolve;
            }),
        )
        .mockImplementation(() => new Promise(() => {}));
      if (mode === 'refused') {
        sdkMock.actions.removePendingPrompt.mockResolvedValue({
          removed: false,
        });
      } else {
        sdkMock.actions.removePendingPrompt.mockRejectedValue(
          new Error('delete lost'),
        );
      }
      const onComplete = vi.fn();
      const harness = createHarness();
      try {
        await harness.render({ streamingState: 'idle' });
        await act(async () => {
          harness
            .result()
            .enqueuePrompt('first-time text', undefined, undefined, onComplete);
          for (let i = 0; i < 6; i++) await Promise.resolve();
        });
        expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
        // The user clears the row mid-admission; the body can only hand the
        // prompt to the daemon's removal path once the id lands.
        //
        // 日本語
        // 受理の途中でユーザーが行をクリアする。本体は ID が届いて初めてプロンプトをデーモンの削除経路に渡せる。
        act(() => {
          harness.result().clearQueuedPrompts();
        });
        await harness.render({
          streamingState: 'responding',
          sessionHasActivePrompt: true,
        });
        await act(async () => {
          resolveFirst?.({ promptId: 'prompt-1' });
          for (let i = 0; i < 8; i++) await Promise.resolve();
        });
        expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
          'prompt-1',
          { sessionId: 'session-a' },
        );
        // The removal fails, so the prompt really runs: the callback the
        // body captured must fire when the turn settles.
        //
        // 日本語
        // 削除が失敗するので、プロンプトは実際に実行される: 本体が捕まえたコールバックはターン決着時に呼ばれなければならない。
        await act(async () => {
          sdkMock.publishPendingEvents([
            {
              type: 'pending_prompt_started',
              promptId: 'prompt-1',
              originatorClientId: CLIENT_ID,
              data: {
                sessionId: 'session-a',
                promptId: 'prompt-1',
                text: 'first-time text',
              },
            },
          ]);
          for (let i = 0; i < 6; i++) await Promise.resolve();
        });
        expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
        await act(async () => {
          sdkMock.publishPendingEvents([
            {
              type: 'turn_complete',
              promptId: 'prompt-1',
              data: { sessionId: 'session-a', promptId: 'prompt-1' },
            },
          ]);
          for (let i = 0; i < 6; i++) await Promise.resolve();
        });
        expect(onComplete).toHaveBeenCalledTimes(1);
      } finally {
        await harness.dispose();
      }
    },
  );

  // 【補足】検証内容: 重複した終了イベントで、決着済みのコールバックを再登録しないこと。
  it('does not re-register a settled callback for a duplicate terminal event', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    let resolvePending:
      | ((value: {
          pendingPrompts: Array<{
            promptId: string;
            text: string;
            queuedAt: number;
            state: 'queued';
          }>;
        }) => void)
      | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementation(() => new Promise(() => {}));
    const onComplete = vi.fn();
    const image = { data: 'aGVsbG8=', media_type: 'image/png' } as const;
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolvePending = resolve;
            }),
        );
        harness.result().enqueuePrompt('', [image], undefined, onComplete);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // The admission lands but the confirmation snapshot is still in
      // flight; the started event echoes from the stash and registers the
      // callback.
      //
      // 日本語
      // 受理は届くが確認スナップショットはまだ送信中。started イベントが退避からエコーし、コールバックを登録する。
      await act(async () => {
        resolveFirst?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The settle fires the registered callback; the fired branch is
      // deliberately not remembered as completed.
      //
      // 日本語
      // 決着処理が登録済みのコールバックを呼ぶ。呼ばれた分岐は意図的に「完了済み」として記憶しない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            promptId: 'prompt-1',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(onComplete).toHaveBeenCalledTimes(1);
      // The body's late confirmation finds the prompt settled and drops the
      // row; it must not re-register the already-fired callback.
      //
      // 日本語
      // 本体の遅れた確認はプロンプトが決着済みであると見て行を除去する。既に呼ばれたコールバックを再登録してはならない。
      await act(async () => {
        resolvePending?.({ pendingPrompts: [] });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // A duplicate terminal event for the same prompt must not fire the
      // callback a second time.
      //
      // 日本語
      // 同じプロンプトの重複した終了イベントで、コールバックを 2 回呼んではならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_error',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 確認が届かなかったペイロード付き再送信を、後のスナップショットから再紐付けすること。
  it('rebinds a payload-bearing resubmission whose confirmation never landed from a later snapshot', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementation(() => new Promise(() => {}));
    const image = { data: 'aGVsbG8=', media_type: 'image/png' } as const;
    const queuedEntry = (
      promptId: string,
      text: string,
      content?: Array<{ type: string; data: string; mimeType: string }>,
    ) => ({
      promptId,
      text,
      ...(content ? { content } : {}),
      queuedAt: Date.now(),
      state: 'queued' as const,
      originatorClientId: CLIENT_ID,
    });
    // The unrelated prompt is listed first: while the orphan row below is
    // still an unbound attachment submission it counts as an in-flight
    // attachment submission and suppresses every other possibly-ours prompt
    // from materializing, so only a pass that rebinds the orphan first can
    // surface it.
    //
    // 日本語
    // 無関係なプロンプトが先頭に載っている。下の孤立した行（orphan row）が未紐付けの添付送信である間は、
    // それが送信中の添付送信として数えられ、自分のものかもしれない他のすべてのプロンプトの実体化を抑止する。
    // そのため、先に孤立行を再紐付けする処理だけがそれを表示できる。
    const snapshot = [
      queuedEntry('prompt-2', 'later question'),
      queuedEntry('prompt-1', 'describe this', [
        { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
      ]),
    ];
    let releaseSnapshot: ((value: unknown) => void) | undefined;
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts
          // The body's own confirmation refresh is the one that fails.
          // 失敗するのは本体自身の確認リフレッシュ。
          .mockRejectedValueOnce(new Error('pending snapshot unavailable'))
          // The later successful refresh: held open so the temporary orphan
          // state can be observed before it is reconciled.
          //
          // 日本語
          // 後の成功するリフレッシュ: 照合される前の一時的な孤立状態を観察できるよう、応答を保留しておく。
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                releaseSnapshot = resolve;
              }),
          )
          .mockResolvedValue({ pendingPrompts: snapshot });
        harness.result().enqueuePrompt('describe this', [image]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // The admission lands but the confirmation snapshot fails, so the row
      // is temporarily local: still submitting, still unbound.
      //
      // 日本語
      // 受理は届くが確認スナップショットが失敗するので、行は一時的にローカルのみ: 送信中のまま、未紐付けのまま。
      await act(async () => {
        resolveFirst?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({ serverState: 'submitting' }),
      ]);
      const orphanRowId = harness.result().queuedPrompts[0]?.id;
      expect(orphanRowId).toEqual(expect.any(Number));
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // A later successful snapshot carries the id the daemon returned for
      // this very row, so the row binds instead of staying a phantom.
      //
      // 日本語
      // 後の成功したスナップショットは、まさにこの行についてデーモンが返した ID を持っているので、行は幻のまま残らず紐付く。
      await act(async () => {
        releaseSnapshot?.({ pendingPrompts: snapshot });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      const rebound = harness
        .result()
        .queuedPrompts.find((row) => row.id === orphanRowId);
      expect(rebound).toEqual(
        expect.objectContaining({
          id: orphanRowId,
          text: 'describe this',
          serverPromptId: 'prompt-1',
          serverState: 'queued',
        }),
      );
      // A sync-performed binding is not a submit-body binding.
      // 同期による紐付けは、送信処理本体による紐付けではない。
      expect(rebound?.boundAtSeq).toBeUndefined();
      // No resubmission and no echo: the daemon already holds the message.
      // 再送信もエコーもしない: デーモンは既にメッセージを保持している。
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The orphan no longer suppresses it: prompt-2 materializes once, and
      // the rebound row is the only other row.
      //
      // 日本語
      // 孤立行はもうそれを抑止しないので、prompt-2 が 1 回実体化され、再紐付けされた行がもう 1 つの唯一の行になる。
      const serverRows = harness.result().queuedPrompts;
      expect(serverRows).toHaveLength(2);
      expect(
        serverRows.filter((row) => row.serverPromptId === 'prompt-2'),
      ).toHaveLength(1);
      expect(
        serverRows.filter((row) => row.serverPromptId === 'prompt-1'),
      ).toHaveLength(1);
      // The start/echo race: the started event echoes the message and marks
      // prompt-1 displayed through the ordinary path.
      //
      // 日本語
      // 開始とエコーの競合: started イベントがメッセージをエコーし、通常経路で prompt-1 を表示済みとしてマークする。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'describe this',
            },
          },
        ]);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'describe this',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
      // A stale snapshot that still lists prompt-1 as queued must not
      // resurrect it: the started event's own refresh reads this same
      // snapshot, and the displayed marker stays authoritative.
      //
      // 日本語
      // prompt-1 をまだキュー済みとする古いスナップショットがそれを復活させてはならない。started イベント自身のリフレッシュが
      // この同じスナップショットを読み、表示済みマーカーが優先される。
      expect(
        harness
          .result()
          .queuedPrompts.some((row) => row.serverPromptId === 'prompt-1'),
      ).toBe(false);
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'later question',
          serverPromptId: 'prompt-2',
        }),
      ]);
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 曖昧な開始が確認処理中に決着した再送信をエコーすること。
  it('echoes a resubmission whose ambiguous start settled inside its confirmation', async () => {
    let rejectConfirmation: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementation(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectConfirmation = reject;
            }),
        );
        harness.result().enqueuePrompt('same text');
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // An identical second resubmission is in flight, so the started
      // event's raw echo is suppressed and the start parks on ambiguity.
      //
      // 日本語
      // 同一の 2 回目の再送信が送信中なので、started イベントの生エコーは抑止され、曖昧さのため開始が保留される。
      await act(async () => {
        harness.result().enqueuePrompt('same text');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'same text',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The settle defers to the first body still in flight: its own row is
      // an unbound submission that renders the same text.
      //
      // 日本語
      // 決着処理はまだ送信中の 1 つ目の本体に譲る: その行は同じテキストで表示される未紐付けの送信である。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            promptId: 'prompt-1',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The body is the last echo path: its confirmation fails after the
      // settle, so it must consume the surviving park instead of dropping
      // the row in silence.
      //
      // 日本語
      // 本体が最後のエコー経路: その確認は決着の後に失敗するので、黙って行を除去するのではなく、残っている保留を消費しなければならない。
      await act(async () => {
        rejectConfirmation?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'same text',
        undefined,
        { promptId: 'prompt-1' },
        undefined,
      );
      // The settled prompt's row is gone; the second submission's row — a
      // different message whose body is still in flight — survives.
      //
      // 日本語
      // 決着したプロンプトの行は消える。2 回目の送信の行（本体がまだ送信中の別メッセージ）は残る。
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'same text',
          serverState: 'submitting',
        }),
      ]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 何も表示されないプロンプトが決着したとき、空の吹き出しをエコーしないこと。
  it('does not echo an empty bubble for a settled prompt that rendered as nothing', async () => {
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'responding' });
      // A files-only prompt from a client that declares no id renders as an
      // empty text: the started event cannot attribute it to any local row
      // or payload, so it parks with nothing to echo.
      //
      // 日本語
      // ID を宣言しないクライアントからのファイルのみのプロンプトは空のテキストとして表示される。started イベントは
      // それをどのローカル行やペイロードにも帰属できないので、エコーするもの無しで保留される。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-foreign',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-foreign',
              text: '',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // At settle there is still no payload source: silence beats an empty
      // user bubble for a message this client never sent.
      //
      // 日本語
      // 決着時にもまだペイロードの情報源が無い: このクライアントが送っていないメッセージについて空のユーザー吹き出しを出すより、何も出さない方がよい。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            promptId: 'prompt-foreign',
            data: { sessionId: 'session-a', promptId: 'prompt-foreign' },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: エコー済みで紐付け行が既に除去された実行中のプロンプトを削除しないこと。
  it('does not delete a running prompt whose echoed bound row already dropped', async () => {
    let resolveAdmission: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAdmission = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        harness.result().enqueuePrompt('hello');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // The daemon queues the prompt before the admission response lands,
      // and a refresh binds the still-unbound row by its exact text.
      //
      // 日本語
      // 受理の応答が届く前にデーモンがプロンプトをキューし、リフレッシュがまだ未紐付けの行を完全一致のテキストで紐付ける。
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'hello',
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(
        harness
          .result()
          .queuedPrompts.some((row) => row.serverPromptId === 'prompt-1'),
      ).toBe(true);
      // The prompt starts: the bound row echoes and is dropped, leaving the
      // body with no row — but the prompt is running, so the late admission
      // must not read the gap as a user cancellation.
      //
      // 日本語
      // プロンプトが開始する: 紐付け済みの行がエコーして除去され、本体の行は無くなる。しかしプロンプトは実行中なので、
      // 遅れて届く受理はその欠落をユーザーによる取り消しと読んではならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'hello',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.result().queuedPrompts).toEqual([]);
      await act(async () => {
        resolveAdmission?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: クリアされた初回送信が開始後に削除された場合、何もエコーしないこと。
  it('echoes nothing when a cleared first-time submission is removed after it started', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    let resolveDelete: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementation(() => new Promise(() => {}));
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const image = { data: 'aGVsbG8=', media_type: 'image/png' } as const;
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // The user clears the row mid-admission; the body can only hand the
      // prompt to the daemon's removal path once the id lands.
      //
      // 日本語
      // 受理の途中でユーザーが行をクリアする。本体は ID が届いて初めてプロンプトをデーモンの削除経路に渡せる。
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        resolveFirst?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
      // The daemon starts the prompt while the DELETE is in flight. The
      // removal is still undecided, so the start must park like every
      // sibling removal path — not echo a message the user cancelled.
      //
      // 日本語
      // DELETE の送信中にデーモンがプロンプトを開始する。削除の結果はまだ未定なので、開始は他の削除経路と同様に保留されなければならない。
      // ユーザーが取り消したメッセージをエコーしてはならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The removal succeeds — the daemon aborted the turn it had just
      // started — and the cancelled message stays out of the transcript.
      //
      // 日本語
      // 削除は成功する（デーモンは開始したばかりのターンを中断した）。取り消されたメッセージはトランスクリプトに入らない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_completed',
            promptId: 'prompt-1',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              state: 'removed' as const,
            },
          },
        ]);
        resolveDelete?.({ removed: true });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.result().queuedPrompts).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 同一画像の再送を、退避からエコーされた表示済みの双子に紐付けないこと。
  it('does not bind an identical image re-send to the displayed twin its stash echoed', async () => {
    let rejectAConfirmation: ((error: Error) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-a' })
      .mockImplementation(() => new Promise(() => {}));
    const image = { data: 'aGVsbG8=', media_type: 'image/png' } as const;
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      // Submission A: cleared while its confirmation is in flight, so the
      // row drops locally with no DELETE and the body records the deferred
      // clear — but its payload stays stashed under the daemon's id.
      //
      // 日本語
      // 送信 A: 確認の送信中にクリアされるので、行は DELETE なしでローカルで除去され、本体は遅延クリアを記録する。
      // ただしペイロードはデーモンの ID の下に退避されたまま。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectAConfirmation = reject;
            }),
        );
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        rejectAConfirmation?.(new Error('pending snapshot unavailable'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // Submission B: an identical image re-send whose admission is still in
      // flight.
      //
      // 日本語
      // 送信 B: 同一画像の再送で、受理はまだ送信中。
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // A's start echoes from the stash — B's unbound row cannot suppress an
      // id-keyed payload — which marks prompt-a displayed.
      //
      // 日本語
      // A の開始が退避からエコーされ（B の未紐付け行は ID をキーとするペイロードを抑止できない）、prompt-a が表示済みになる。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-a',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-a',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // A later snapshot lists only prompt-a, running, with the identical
      // bytes: B's row matches it by content, but the twin is displayed and
      // B's own body still holds the authoritative id — so B stays unbound
      // for its body to bind, and its Remove can never aim at A's turn.
      //
      // 日本語
      // 後のスナップショットは、同一バイトの prompt-a だけを実行中として載せる。B の行は内容で一致するが、双子は表示済みで、
      // B 自身の本体がまだ正式な ID を持っている。そのため B は本体が紐付けるまで未紐付けのままで、
      // その削除ボタンが A のターンを狙うことは決してない。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-a',
              text: '[image]',
              content: [
                { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' },
              ],
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      const rows = harness.result().queuedPrompts;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.serverPromptId).toBeUndefined();
      expect(rows[0]).toEqual(
        expect.objectContaining({ serverState: 'submitting' }),
      );
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 確認失敗後に未紐付けで戻った送信をユーザーがクリアしたら、デーモンからも取り消すこと。
  it('cancels a returned-unbound submission the user clears after its confirmation failed', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockResolvedValueOnce({
      promptId: 'prompt-1',
    });
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      // The admission lands but the confirmation snapshot fails: the body
      // returns with the row still unbound, holding the only record of the
      // daemon id the row was admitted under.
      //
      // 日本語
      // 受理は届くが確認スナップショットが失敗する: 本体は行を未紐付けのまま戻り、行が受理されたデーモン ID の唯一の記録を持つ。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockRejectedValueOnce(
          new Error('pending snapshot unavailable'),
        );
        harness.result().enqueuePrompt('doomed message');
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({
          text: 'doomed message',
          serverState: 'submitting',
        }),
      ]);
      // The daemon still lists the prompt queued, and nothing but the clear
      // itself asks for that snapshot: no event arrives, no other submission
      // is in flight. The row has no serverPromptId, so the clear path alone
      // would drop it locally and leave the daemon holding a message nobody
      // will ever cancel.
      //
      // 日本語
      // デーモンはまだプロンプトをキュー済みとしており、そのスナップショットを求めるのはクリア自体だけ（イベントは届かず、
      // 他の送信も送信中ではない）。行には serverPromptId が無いので、クリア経路だけではローカルで除去するだけになり、
      // 誰も取り消さないメッセージをデーモンが保持し続けてしまう。
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            text: 'doomed message',
            queuedAt: Date.now(),
            state: 'queued' as const,
            originatorClientId: CLIENT_ID,
          },
        ],
      });
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 決着処理がファイル付き送信に隠される、未紐付けで戻ったクリア済みフォールバックをエコーすること。
  it('echoes a cleared returned-unbound fallback whose settle a files submission shadows', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-x' })
      .mockImplementation(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      // A text-only fallback whose confirmation fails: the body returns
      // with the row unbound and records the id.
      //
      // 日本語
      // 確認が失敗するテキストのみのフォールバック: 本体は行を未紐付けのまま戻り、ID を記録する。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockRejectedValueOnce(
          new Error('pending snapshot unavailable'),
        );
        harness.result().enqueuePrompt('explain this');
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The user clears the queue; the clear hands the id to the deferred
      // clear but must not forget that this body already returned.
      //
      // 日本語
      // ユーザーがキューをクリアする。クリアは ID を遅延クリアに渡すが、この本体が既に戻ったことを忘れてはならない。
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      // An unrelated files-bearing submission with the same rendered text
      // stalls in flight.
      //
      // 日本語
      // 同じ表示テキストを持つ、無関係なファイル付き送信が送信中のまま止まる。
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('explain this', undefined, [
            { name: 'notes.md', media_type: 'text/markdown' },
          ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // prompt-x starts: the files row refuses the content-less event and
      // suppresses the raw echo, so the start parks.
      //
      // 日本語
      // prompt-x が開始する: ファイル行は内容の無いイベントを拒否し、生エコーを抑止するので、開始は保留される。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-x',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-x',
              text: 'explain this',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // At settle the shadowing row is not an in-flight admission — prompt-x's
      // own body returned long ago — so the last-chance echo must fire.
      //
      // 日本語
      // 決着時、それを覆い隠している行は送信中の受理ではない（prompt-x 自身の本体はとうに戻っている）ので、最後の機会のエコーが実行されなければならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            promptId: 'prompt-x',
            data: { sessionId: 'session-a', promptId: 'prompt-x' },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'explain this',
        undefined,
        { promptId: 'prompt-x' },
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 受理前に送出したリクエストが後で解決しても、新しく紐付けた行を残すこと。
  it('keeps a freshly bound row when a pre-admission flight resolves after it', async () => {
    let resolveAdmission: ((value: { promptId: string }) => void) | undefined;
    let resolveStaleFlight:
      | ((value: { pendingPrompts: [] }) => void)
      | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAdmission = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        harness.result().enqueuePrompt('bound late');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // A refresh dispatched BEFORE the admission resolves parks on a
      // deferred GET: its snapshot cannot possibly list the prompt.
      //
      // 日本語
      // 受理が解決する「前」に送出されたリフレッシュが遅延 GET で保留される: そのスナップショットがプロンプトを含むことはあり得ない。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveStaleFlight = resolve;
            }),
        );
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The session turns busy, the admission lands, and the body binds the
      // row by the daemon's id; its tail refresh waits the stale flight out.
      //
      // 日本語
      // セッションがビジーになり、受理が届き、本体がデーモンの ID で行を紐付ける。その末尾のリフレッシュは古いリクエストが終わるのを待つ。
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        resolveAdmission?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      const boundRow = harness
        .result()
        .queuedPrompts.find((row) => row.serverPromptId === 'prompt-1');
      expect(boundRow).toBeDefined();
      // The stale flight resolves with a snapshot that predates the
      // admission: it must not drop the row the body just bound — the
      // binding postdates the flight's dispatch, so the snapshot cannot
      // say anything about it. The waiter's fresh snapshot does list the
      // prompt, as the daemon would once the admission landed.
      //
      // 日本語
      // 古いリクエストが受理より古いスナップショットで解決する: 本体が紐付けたばかりの行を除去してはならない。
      // 紐付けはそのリクエストの送出より後なので、スナップショットはそれについて何も言えない。待機していた側の新しいスナップショットは、
      // 受理が届いた後のデーモンと同様に、プロンプトを含んでいる。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'bound late',
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        resolveStaleFlight?.({ pendingPrompts: [] });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The ORIGINAL row must survive — a drop-and-rematerialize would
      // rebuild it summary-only under a new local id, losing the payload
      // the body bound it with.
      //
      // 日本語
      // 「元の」行が残らなければならない。除去して再実体化すると、新しいローカル ID の要約のみ行として作り直され、
      // 本体が紐付けたペイロードが失われる。
      expect(
        harness
          .result()
          .queuedPrompts.some(
            (row) =>
              row.id === boundRow!.id && row.serverPromptId === 'prompt-1',
          ),
      ).toBe(true);
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 双子が表示済みのとき、横取りされた初回の再送を本体の退避からエコーすること。
  it('echoes a claimed first-time resend from the body stash when its twin is displayed', async () => {
    let resolveSecond: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      // The first 'continue' is admitted at idle: the body's tail echoes it
      // and drops the row, so prompt-1 is displayed with no local row left.
      //
      // 日本語
      // 1 回目の 'continue' はアイドル時に受理される: 本体の末尾がエコーして行を除去するので、prompt-1 は表示済みでローカル行は残らない。
      await act(async () => {
        harness.result().enqueuePrompt('continue');
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      expect(harness.result().queuedPrompts).toEqual([]);
      // The user sends 'continue' again; while its admission is in flight a
      // sync whose snapshot lists the displayed twin claims and splices the
      // row.
      //
      // 日本語
      // ユーザーがもう一度 'continue' を送る。その受理の送信中に、表示済みの双子を載せたスナップショットを持つ同期が行を横取りして除去する。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        harness.result().enqueuePrompt('continue');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      // The second admission lands on a row the sync already consumed: the
      // claim arm holds the prompt's only payload copy, and the refresh
      // materializes prompt-2 as a summary-only row the started event
      // cannot echo. A turn is active by now, so the body cannot take the
      // idle tail echo either.
      //
      // 日本語
      // 2 回目の受理は、既に同期に消費された行の上に届く。横取り分岐がプロンプトの唯一のペイロードを持ち、リフレッシュは
      // started イベントがエコーできない要約のみの行として prompt-2 を実体化する。この時点でターンはアクティブなので、
      // 本体はアイドル時の末尾エコーも使えない。
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
            {
              promptId: 'prompt-2',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        resolveSecond?.({ promptId: 'prompt-2' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-2',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-2',
              text: 'continue',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(2);
      expect(harness.store.appendLocalUserMessage).toHaveBeenLastCalledWith(
        'continue',
        undefined,
        { promptId: 'prompt-2' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 古い同期に行を消費された、横取りされたアイドル時フォールバックの再送をエコーすること。
  it('echoes a claimed idle-fallback resend whose row a stale sync consumed', async () => {
    // The daemon has already settled but the activity mirror still shows a
    // prompt, so the insert is refused with session_idle and the fallback
    // resubmits. While that admission is in flight a sync whose snapshot
    // lists the displayed twin claims and splices the row, so the body's
    // claim arm holds the message's only payload copy.
    //
    // 日本語
    // デーモンは既に決着しているが、アクティビティミラーはまだプロンプトを示しているので、挿入は session_idle で拒否され
    // フォールバックが再送信する。その受理の送信中に、表示済みの双子を載せたスナップショットを持つ同期が行を横取りして除去するので、
    // 本体の横取り分岐がメッセージの唯一のペイロードを持つ。
    const rejectInsert = deferred<void>();
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return new Promise((resolve) => {
          rejectInsert.resolve();
          resolve({ accepted: false, reason: 'session_idle' });
        });
      },
    );
    let resolveResubmit: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveResubmit = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-twin',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-twin',
              text: 'continue',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(1);
      await act(async () => {
        harness.result().enqueuePrompt('continue');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await rejectInsert.promise;
      await act(async () => {
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      const resubmitted = harness
        .result()
        .queuedPrompts.find(
          (p) => p.text === 'continue' && p.serverState === 'submitting',
        );
      expect(resubmitted?.resubmittedAfterIdleRejection).toBe(true);
      // A sync whose snapshot lists only the displayed twin claims the
      // identical unbound row and splices it.
      //
      // 日本語
      // 表示済みの双子だけを載せたスナップショットを持つ同期が、同一の未紐付け行を横取りして除去する。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-twin',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(
        harness
          .result()
          .queuedPrompts.some((p) => p.resubmittedAfterIdleRejection === true),
      ).toBe(false);
      // The body's confirming refresh lists the admitted prompt too, and the
      // row it materializes cannot echo: the started event's only source is
      // the payload this body still holds.
      //
      // 日本語
      // 本体の確認リフレッシュは受理されたプロンプトも載せるが、それが実体化する行はエコーできない。
      // started イベントの唯一の情報源は、この本体がまだ持っているペイロードである。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-twin',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'running' as const,
              originatorClientId: CLIENT_ID,
            },
            {
              promptId: 'prompt-1',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        resolveResubmit?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'continue',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledTimes(2);
      expect(harness.store.appendLocalUserMessage).toHaveBeenLastCalledWith(
        'continue',
        undefined,
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 開始が保留された、クリア済みの送信について画像プレースホルダーをエコーしないこと。
  it('does not echo an image placeholder for a cleared submission whose start parked', async () => {
    let rejectAdmission: ((error: Error) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise<{ promptId: string }>((_resolve, reject) => {
          rejectAdmission = reject;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The daemon starts the prompt while its admission is still in flight.
      // The event carries only the placeholder rendering, an attachment row
      // cannot match a content-less event, and this client's own unbound
      // submission suppresses the raw-text echo — so the handler parks it.
      //
      // 日本語
      // 受理がまだ送信中の間にデーモンがプロンプトを開始する。イベントはプレースホルダー表示しか持たず、添付行は内容の無い
      // イベントに一致できず、このクライアント自身の未紐付けの送信が生テキストのエコーを抑止する。だからハンドラーはそれを保留する。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The user clears the queue: the row is dropped locally and the
      // admission is aborted, so the body returns without stashing a payload
      // or consuming the park.
      //
      // 日本語
      // ユーザーがキューをクリアする: 行はローカルで除去され受理は中断されるので、本体はペイロードを退避することも保留を消費することもなく戻る。
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      await act(async () => {
        rejectAdmission?.(new Error('aborted'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The turn ends and the settle-time consume finds the parked
      // placeholder with no payload source left. A literal '[image]' bubble
      // is not the user's message, and the image is gone with the row: the
      // consume stays silent, as it does for an empty rendering.
      //
      // 日本語
      // ターンが終わり、決着時の消費処理は情報源の無い保留プレースホルダーを見つける。文字どおりの '[image]' の吹き出しは
      // ユーザーのメッセージではなく、画像は行とともに失われている。空の表示の場合と同様、消費処理は何も出さない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 決着が生の開始の後に来た場合、クリア済みフォールバックを 1 回だけエコーすること。
  it('echoes a cleared fallback once when its settle followed the raw start', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-1' })
      .mockImplementation(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      const confirmation = deferred<{ pendingPrompts: [] }>();
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockReturnValueOnce(
          confirmation.promise,
        );
        harness.result().enqueuePrompt('cleared text');
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // The user clears the still-unbound row while the confirming snapshot
      // is in flight, so the started event finds no in-flight submission to
      // defer to and echoes the rendered text itself.
      //
      // 日本語
      // 確認スナップショットの送信中にユーザーがまだ未紐付けの行をクリアするので、started イベントは譲る相手の送信中の送信を見つけられず、表示テキストを自分でエコーする。
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'cleared text',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The settle skips its own echo because the message is already
      // displayed. Clearing that marker used to leave the park behind as a
      // bare "already started" record; it now drops the park with it.
      //
      // 日本語
      // メッセージは既に表示済みなので、決着処理は自分のエコーをスキップする。以前はそのマーカーを消すと保留が単なる
      // 「開始済み」記録として残っていたが、今はマーカーとともに保留も破棄する。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            promptId: 'prompt-1',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The body is still in flight. A surviving park is what it reads as an
      // echo it owes, so the settle dropping it is what keeps this at one.
      //
      // 日本語
      // 本体はまだ送信中。残った保留は本体にとって「自分が負うエコー」と読まれるので、決着処理がそれを破棄することでエコーが 1 回に保たれる。
      await act(async () => {
        confirmation.resolve({ pendingPrompts: [] });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The surviving echo is the started event's own raw text: the row was
      // cleared, so no payload source outlived it.
      //
      // 日本語
      // 残るエコーは started イベント自身の生テキスト: 行はクリアされたので、それより長く生き残ったペイロードの情報源は無い。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'cleared text',
        undefined,
        { promptId: 'prompt-1' },
      );
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 開始後に削除が %s になったキュー済みプロンプトをエコーすること。
  it.each(['refused', 'failed'] as const)(
    'echoes a queued prompt whose delete is %s after it started',
    async (mode) => {
      let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
      let rejectRemoval: ((error: Error) => void) | undefined;
      sdkMock.actions.removePendingPrompt.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            resolveRemoval = resolve;
            rejectRemoval = reject;
          }),
      );
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            text: 'queued text',
            queuedAt: Date.now(),
            state: 'queued' as const,
          },
        ],
      });
      const harness = createHarness();
      try {
        await harness.render({
          streamingState: 'responding',
          sessionHasActivePrompt: true,
        });
        const row = harness.result().queuedPrompts[0]!;
        expect(row.serverPromptId).toBe('prompt-1');
        expect(row.serverState).toBe('queued');
        // The user deletes the bound row and a peer removes the same id
        // first, so the doomed prompt runs on and its start parks behind this
        // flight instead of echoing.
        //
        // 日本語
        // ユーザーが紐付け済みの行を削除し、他者が同じ ID を先に削除するので、運命の決まったプロンプトは走り続け、
        // その開始はエコーされずにこのリクエストの後ろに保留される。
        act(() => {
          harness.result().removeQueuedPrompt(row.id);
        });
        await act(async () => {
          sdkMock.publishPendingEvents([
            {
              type: 'pending_prompt_started',
              promptId: 'prompt-1',
              originatorClientId: CLIENT_ID,
              data: {
                sessionId: 'session-a',
                promptId: 'prompt-1',
                text: 'queued text',
              },
            },
          ]);
          for (let i = 0; i < 6; i++) await Promise.resolve();
        });
        expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
        // The DELETE comes back not-removed — the id is absent, or a peer
        // already removed it while the prompt ran on — so the parked start is
        // owed its echo instead of being retained with no consumer.
        //
        // 日本語
        // DELETE は「削除されなかった」で返る（ID が存在しないか、プロンプトが走る間に他者が既に削除した）ので、
        // 保留された開始は、消費者のないまま残されるのではなくエコーされるべきである。
        await act(async () => {
          if (mode === 'refused') resolveRemoval?.({ removed: false });
          else rejectRemoval?.(new Error('delete lost'));
          for (let i = 0; i < 8; i++) await Promise.resolve();
        });
        expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
        expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
          'queued text',
          undefined,
          { promptId: 'prompt-1' },
        );
        expect(harness.reportError).toHaveBeenCalledOnce();
      } finally {
        await harness.dispose();
      }
    },
  );

  // 【補足】検証内容: 失敗した削除が保留した開始について、デーモンのプレースホルダーをエコーしないこと。
  it('does not echo the daemon placeholder when a failed delete parked it', async () => {
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'prompt-1',
          text: '[image]',
          // What a real snapshot carries when the media could not be
          // hydrated: a loss placeholder instead of image blocks, so the row
          // rebuilds summary-only with no images to echo.
          //
          // 日本語
          // メディアを実体化できなかったときに本物のスナップショットが持つ内容: 画像ブロックの代わりに欠損プレースホルダーがあるので、
          // 行はエコーできる画像のない要約のみ行として作り直される。
          content: [
            { type: 'text', text: '[Attachment is no longer available]' },
          ],
          queuedAt: Date.now(),
          state: 'queued' as const,
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      const row = harness.result().queuedPrompts[0]!;
      expect(row.serverPromptId).toBe('prompt-1');
      act(() => {
        harness.result().removeQueuedPrompt(row.id);
      });
      // The replay consults the stash, a payload-complete bound row, and the
      // parked rendering. This row rebuilt summary-only because its media
      // hydrated to a loss placeholder, so the first two are out — the one
      // independently refused by `appendLocalQueuedPrompt` — and the third
      // is the daemon's placeholder for an image this client no longer
      // holds.
      //
      // 日本語
      // 再生は「退避」「ペイロードが完全な紐付け済み行」「保留された表示」を順に参照する。この行はメディアが欠損プレースホルダーに
      // 実体化されたため要約のみで作り直されたので、前の 2 つは使えない（`appendLocalQueuedPrompt` が独立に拒否するもの）。
      // 3 つ目は、このクライアントがもう持っていない画像に対するデーモンのプレースホルダーである。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The failure arm ran, and a literal '[image]' bubble is not the
      // user's message.
      //
      // 日本語
      // 失敗分岐は実行された。文字どおりの '[image]' の吹き出しはユーザーのメッセージではない。
      expect(harness.reportError).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 開始後に削除が負けた、クリア済みのキュー済みプロンプトをエコーすること。
  it('echoes a cleared queued prompt whose delete lost after it started', async () => {
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'prompt-1',
          text: 'queued text',
          queuedAt: Date.now(),
          state: 'queued' as const,
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      expect(harness.result().queuedPrompts[0]?.serverPromptId).toBe(
        'prompt-1',
      );
      // The user clears the queue and a peer removes the same id first, so
      // the doomed prompt runs on and its start parks behind this flight.
      //
      // 日本語
      // ユーザーがキューをクリアし、他者が同じ ID を先に削除するので、運命の決まったプロンプトは走り続け、その開始はこのリクエストの後ろに保留される。
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'queued text',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The clear did not take — the id is absent, or a peer already
      // removed it while the prompt ran on — so the parked start is owed its
      // echo instead of being retained with no consumer.
      //
      // 日本語
      // クリアは効かなかった（ID が存在しないか、プロンプトが走る間に他者が既に削除した）ので、
      // 保留された開始は、消費者のないまま残されるのではなくエコーされるべきである。
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'queued text',
        undefined,
        { promptId: 'prompt-1' },
      );
      expect(harness.reportError).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 自分の削除失敗中に開始した、共同利用中の別クライアントのプロンプトをエコーしないこと。
  it('does not echo a co-client prompt that started inside our failed delete', async () => {
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'prompt-1',
          text: 'someone else',
          queuedAt: Date.now(),
          state: 'queued' as const,
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      const row = harness.result().queuedPrompts[0]!;
      expect(row.serverPromptId).toBe('prompt-1');
      act(() => {
        harness.result().removeQueuedPrompt(row.id);
      });
      // The prompt this client is deleting was another client's: the
      // originator check runs before the removal guard parks anything, so
      // this start is refused a park and no replay can echo it.
      //
      // 日本語
      // このクライアントが削除しているプロンプトは別クライアントのものだった: 送信元のチェックが削除ガードの保留より前に走るので、
      // この開始は保留を拒否され、どの再生もそれをエコーできない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The failure arm ran, and the message belongs to the client that sent
      // it: this transcript gets it from the daemon's own stream, not from a
      // local echo that would duplicate it.
      //
      // 日本語
      // 失敗分岐は実行された。メッセージは送信したクライアントのもの: このトランスクリプトはデーモン自身のストリームからそれを受け取るので、
      // ローカルでエコーすると重複してしまう。
      expect(harness.reportError).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 同期が表示済みプロンプトに一致させた、まだ解放されていない保留行を除去しないこと。
  it('does not splice an unreleased held row the sync matched to a displayed prompt', async () => {
    const firstLink = deferred<{ promptId: string }>();
    sdkMock.actions.submitPrompt
      .mockResolvedValueOnce({ promptId: 'prompt-0' })
      .mockImplementationOnce(() => firstLink.promise)
      .mockResolvedValue({ promptId: 'prompt-2' });
    const harness = createHarness();
    try {
      // An earlier send of the same text ran and echoed, so the daemon's id
      // is in the displayed set while that prompt is still listed.
      //
      // 日本語
      // 同じテキストの以前の送信が実行されてエコーされたので、そのプロンプトがまだ載っている間、デーモンの ID は表示済みセットに入っている。
      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        harness.result().enqueuePrompt('second');
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      await harness.render({
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('first');
        harness.result().enqueuePrompt('second');
      });
      expect(harness.result().queuedPrompts).toHaveLength(2);
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The hold lifts: the drain stamps both rows `submitting`, marks both
      // unreleased, POSTs the first link, and dispatches its own reconcile
      // refresh — which is the sync that sees the second row stamped but not
      // yet handed to a body.
      //
      // 日本語
      // 保留が解除される: 排出処理が両方の行を `submitting` にし、両方を未解放とマークし、最初のリンクを POST して、自身の照合リフレッシュを送出する。
      // それが、2 つ目の行が「マーク済みだがまだ本体に渡されていない」状態を見る同期である。
      sdkMock.actions.getPendingPrompts.mockResolvedValue({
        pendingPrompts: [
          {
            promptId: 'prompt-0',
            text: 'second',
            queuedAt: Date.now(),
            state: 'running' as const,
            originatorClientId: CLIENT_ID,
          },
        ],
      });
      await harness.render({
        streamingState: 'idle',
        holdQueuedPromptsLocally: false,
      });
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(
        vi.mocked(sdkMock.actions.submitPrompt).mock.calls.map((c) => c[0]),
      ).toEqual(['second', 'first']);
      expect(harness.result().queuedPrompts).toEqual([
        expect.objectContaining({ text: 'first', serverState: 'submitting' }),
        expect.objectContaining({ text: 'second', serverState: 'submitting' }),
      ]);
      // The second link must still find its row: a splice here reads as a
      // user cancellation, so the message would never be POSTed, never
      // restored to the editor, and never reported.
      //
      // 日本語
      // 2 つ目のリンクも自分の行を見つけられなければならない。ここで除去するとユーザーの取り消しと読まれ、
      // メッセージは POST されず、入力欄にも戻らず、報告もされなくなる。
      await act(async () => {
        firstLink.resolve({ promptId: 'prompt-1' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(
        vi.mocked(sdkMock.actions.submitPrompt).mock.calls.map((c) => c[0]),
      ).toEqual(['second', 'first', 'second']);
      expect(harness.reportError).not.toHaveBeenCalled();
      expect(harness.editor.setText).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 開始時に要約のみ行しか見つからなかった再送信をエコーすること。
  it('echoes a resubmission whose start found only a summary-only row', async () => {
    let resolveFirst: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementation(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('continue');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      await act(async () => {
        harness.result().enqueuePrompt('continue');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // A foreign start brings a snapshot that lists both daemon prompts.
      // Neither local row can be told apart by text, so the sync binds
      // neither and materializes a summary-only row for each.
      //
      // 日本語
      // 他クライアントの開始によって、両方のデーモンプロンプトを載せたスナップショットが届く。どちらのローカル行もテキストで
      // 区別できないので、同期はどちらも紐付けず、それぞれについて要約のみの行を実体化する。
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
            {
              promptId: 'prompt-2',
              text: 'continue',
              queuedAt: Date.now(),
              state: 'queued' as const,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.result().queuedPrompts).toHaveLength(4);
      // The first prompt starts before its body has resolved: the handler's
      // only source is the summary-only row the sync materialized, which
      // cannot echo, so the start parks rather than leaving nothing behind.
      //
      // 日本語
      // 本体が解決する前に 1 つ目のプロンプトが開始する: ハンドラーの唯一の情報源は同期が実体化した要約のみ行で、
      // それはエコーできないので、何も残さないのではなく開始を保留する。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'continue',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The body reads that park as its own admission and echoes the payload
      // it still holds — the one source that can reproduce the message.
      //
      // 日本語
      // 本体はその保留を自分の受理として読み、まだ持っているペイロード（メッセージを再現できる唯一の情報源）をエコーする。
      await act(async () => {
        resolveFirst?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The turn ending must not add a second copy of it.
      // ターン終了で 2 つ目のコピーを追加してはならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            promptId: 'prompt-1',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'continue',
        undefined,
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 開始が保留された後に受理が失敗した添付ペイロードをエコーすること。
  it('echoes an attachment payload whose admission failed after its start parked', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    let rejectAdmission: ((error: Error) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      (
        _text: string,
        opts?: {
          onAdmissionStarted?: () => void;
        },
      ): Promise<{ promptId: string }> =>
        new Promise((_resolve, reject) => {
          opts?.onAdmissionStarted?.();
          rejectAdmission = reject;
        }),
    );
    const image = { data: 'aGVsbG8=', media_type: 'image/png' } as const;
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('', [image]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // The daemon renders this message as its placeholder, so the row it
      // could belong to is uncountable and the echo degrades to silence.
      //
      // 日本語
      // デーモンはこのメッセージをプレースホルダーとして表示するので、属し得る行を数えられず、エコーは何もしない方向に落ちる。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The admission then fails after the daemon had already started it.
      // That body holds the only copy of the payload, and the settle's last
      // chance refuses the placeholder it would be left with.
      //
      // 日本語
      // その後、デーモンが既に開始した後で受理が失敗する。その本体がペイロードの唯一のコピーを持ち、
      // 決着時の最後の機会は、残されるプレースホルダーを拒否する。
      await act(async () => {
        rejectAdmission?.(new Error('transport gone'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            promptId: 'prompt-1',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The message is in the transcript, so the transport failure is not a
      // queue failure and must not be reported as one beside it.
      //
      // 日本語
      // メッセージはトランスクリプトにあるので、通信失敗はキュー失敗ではなく、その横でキュー失敗として報告してはならない。
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 送信中の 2 つの行が同じ表示になる場合、抑止された開始は何もエコーしないこと。
  it('leaves a suppressed start silent when two in-flight rows render alike', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    let rejectFailing: ((error: Error) => void) | undefined;
    const surviving = deferred<{ promptId: string }>();
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        (_text: string, opts?: { onAdmissionStarted?: () => void }) => {
          opts?.onAdmissionStarted?.();
          return new Promise((_resolve, reject) => {
            rejectFailing = reject;
          });
        },
      )
      .mockImplementationOnce(
        (
          _text: string,
          opts?: { onAdmissionStarted?: () => void },
        ): Promise<{ promptId: string }> => {
          opts?.onAdmissionStarted?.();
          return surviving.promise;
        },
      );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      // Two attachment messages with the same caption: the daemon renders
      // both as that caption, so neither row can be told apart by a started
      // event, and neither POST has reported which id belongs to it.
      //
      // 日本語
      // 同じキャプションの添付メッセージが 2 つ: デーモンは両方をそのキャプションで表示するので、started イベントではどちらの行かを区別できず、
      // どちらの POST もどの ID が自分のものかをまだ報告していない。
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('continue', [
            { data: 'QUFB', media_type: 'image/png' },
          ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('continue', [
            { data: 'QkJC', media_type: 'image/png' },
          ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'continue',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        rejectFailing?.(new Error('transport gone'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            promptId: 'prompt-1',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // Echoing either row's image for prompt-1 would be a guess about which
      // message the daemon ran: silence beats a wrong-payload echo. The
      // surviving row keeps its own payload for its own id.
      //
      // 日本語
      // どちらかの行の画像を prompt-1 としてエコーするのは、デーモンがどのメッセージを実行したかの推測になる:
      // 誤ったペイロードのエコーより何もしない方がよい。残った行は自分の ID 用に自分のペイロードを保持する。
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        surviving.resolve({ promptId: 'prompt-2' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-2',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-2',
              text: 'continue',
            },
          },
        ]);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'continue',
        [{ data: 'QkJC', mimeType: 'image/png' }],
        { promptId: 'prompt-2' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 削除処理が残した、ペイロードが完全な行から、削除されたプロンプトをエコーすること。
  it('echoes a deleted prompt from the payload-complete row its removal kept', async () => {
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'prompt-1',
          text: 'look at this',
          content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
          queuedAt: Date.now(),
          state: 'queued' as const,
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      const row = harness.result().queuedPrompts[0]!;
      expect(row.serverPromptId).toBe('prompt-1');
      expect(row.payloadCompleteness).not.toBe('summary-only');
      act(() => {
        harness.result().removeQueuedPrompt(row.id);
      });
      // A peer removed the id first, so the prompt the daemon went on to run
      // parks its start behind this flight instead of echoing.
      //
      // 日本語
      // 他者が先に ID を削除したので、デーモンが走らせ続けたプロンプトは、エコーされずにこのリクエストの後ろに開始を保留する。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'look at this',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The row the failure arm keeps is the payload's only copy: the parked
      // rendering is a caption with no image, and there is no stash for a row
      // this client never submitted.
      //
      // 日本語
      // 失敗分岐が残す行がペイロードの唯一のコピー: 保留された表示は画像の無いキャプションであり、
      // このクライアントが送信していない行には退避も無い。
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'look at this',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 受理がデーモンに届かなかったペイロードはエコーしないこと。
  it('does not echo a payload whose admission never reached the daemon', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    let rejectAdmission: ((error: Error) => void) | undefined;
    // Deliberately never calls `onAdmissionStarted`: an attachment upload
    // that fails rejects before the POST, so nothing reached the daemon.
    //
    // 日本語
    // 意図的に `onAdmissionStarted` を呼ばない: 添付アップロードが失敗すると POST の前に reject されるので、デーモンには何も届いていない。
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectAdmission = reject;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // A start with no originator id fails open as possibly ours, renders
      // like this row, and names it as the only candidate.
      //
      // 日本語
      // 送信元 ID の無い開始は「自分のものかもしれない」として通され（fail open）、この行と同じ表示で、この行を唯一の候補に挙げる。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-9',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-9',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        rejectAdmission?.(new Error('upload failed'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // That park belongs to a prompt this client never sent: echoing our
      // payload under its id would both invent a message and suppress the
      // real one. The failure is reported, so this arm ran to its end rather
      // than returning early on a row that was already gone.
      //
      // 日本語
      // その保留はこのクライアントが送っていないプロンプトのもの: その ID で自分のペイロードをエコーすると、存在しないメッセージを
      // でっち上げ、しかも本物のメッセージを抑止してしまう。失敗は報告されるので、この分岐は既に消えた行で早期 return せず最後まで実行された。
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 未解放の双子と同じ表示になる、排出された添付行をエコーすること。
  it('echoes a drained attachment row its unreleased twin rendered alike', async () => {
    let rejectFirst: ((error: Error) => void) | undefined;
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        (_text: string, opts?: { onAdmissionStarted?: () => void }) => {
          opts?.onAdmissionStarted?.();
          return new Promise((_resolve, reject) => {
            rejectFirst = reject;
          });
        },
      )
      .mockResolvedValue({ promptId: 'prompt-2' });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'idle',
        holdQueuedPromptsLocally: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('look', [{ data: 'QUFB', media_type: 'image/png' }]);
        harness
          .result()
          .enqueuePrompt('look', [{ data: 'QkJC', media_type: 'image/png' }]);
      });
      expect(harness.result().queuedPrompts).toHaveLength(2);
      expect(sdkMock.actions.submitPrompt).not.toHaveBeenCalled();
      // The hold lifts: the drain stamps both rows `submitting`, marks both
      // unreleased, and POSTs the first link only — the second waits for it.
      //
      // 日本語
      // 保留が解除される: 排出処理が両方の行を `submitting` にし、両方を未解放とマークし、最初のリンクだけを POST する（2 つ目はそれを待つ）。
      await harness.render({
        streamingState: 'idle',
        holdQueuedPromptsLocally: false,
      });
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // The released row's start renders like both, but only a row that was
      // actually POSTed can own it: the unreleased twin must not turn a
      // unique candidate into an ambiguity.
      //
      // 日本語
      // 解放された行の開始は両方と同じ表示だが、それを所有できるのは実際に POST された行だけ。
      // 未解放の双子が、一意の候補を曖昧さに変えてはならない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'look',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        rejectFirst?.(new Error('transport gone'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // Each message keeps its own image: the released row's payload goes to
      // the id its own start parked, and the unreleased twin is POSTed next
      // and echoed under the id the daemon gives it.
      //
      // 日本語
      // 各メッセージは自分の画像を保持する: 解放された行のペイロードは自分の開始が保留した ID へ、
      // 未解放の双子は次に POST され、デーモンが与える ID でエコーされる。
      expect(
        harness.store.appendLocalUserMessage.mock.calls.map((call) => [
          call[2],
          call[1],
        ]),
      ).toEqual([
        [{ promptId: 'prompt-1' }, [{ data: 'QUFB', mimeType: 'image/png' }]],
        [{ promptId: 'prompt-2' }, [{ data: 'QkJC', mimeType: 'image/png' }]],
      ]);
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: テキスト行の保留を、その横で失敗した添付送信の本体に渡さないこと。
  it('does not hand a text row park to the attachment body that failed beside it', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    let rejectAttachment: ((error: Error) => void) | undefined;
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        (_text: string, opts?: { onAdmissionStarted?: () => void }) => {
          opts?.onAdmissionStarted?.();
          return new Promise(() => {});
        },
      )
      .mockImplementationOnce(
        (_text: string, opts?: { onAdmissionStarted?: () => void }) => {
          opts?.onAdmissionStarted?.();
          return new Promise((_resolve, reject) => {
            rejectAttachment = reject;
          });
        },
      );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('look');
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('look', [{ data: 'QUFB', media_type: 'image/png' }]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // The rendering matches both in-flight rows: the text row through the
      // matcher, the attachment row through the caption. Neither can be
      // ruled out, so the event parks without naming a candidate.
      //
      // 日本語
      // 表示は送信中の両方の行に一致する（テキスト行はマッチャーで、添付行はキャプションで）。どちらも除外できないので、
      // イベントは候補を挙げずに保留される。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'look',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      await act(async () => {
        rejectAttachment?.(new Error('transport gone'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            promptId: 'prompt-1',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // The failing body must not claim that park: prompt-1 may be the text
      // row's message, and echoing the attachment row's image under it would
      // put a picture in the transcript that the daemon never received. The
      // settle defers to the text row's body, still in flight, so nothing
      // echoes here at all.
      //
      // 日本語
      // 失敗した本体がその保留を横取りしてはならない: prompt-1 はテキスト行のメッセージかもしれず、その ID で添付行の画像をエコーすると、
      // デーモンが受け取っていない画像がトランスクリプトに入ってしまう。決着処理はまだ送信中のテキスト行の本体に譲るので、ここでは何もエコーしない。
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 決着が自分の受理より先に来た紐付け済み行を再エコーしないこと。
  it('does not re-echo a bound row whose settle beat its own admission', async () => {
    let resolveAdmission: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAdmission = resolve;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({ streamingState: 'idle' });
      await act(async () => {
        harness.result().enqueuePrompt('hello');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // A refresh binds the still-unbound row by its exact text before the
      // admission response lands.
      //
      // 日本語
      // 受理の応答が届く前に、リフレッシュがまだ未紐付けの行を完全一致のテキストで紐付ける。
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        sdkMock.actions.getPendingPrompts.mockResolvedValue({
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'hello',
              queuedAt: Date.now(),
              state: 'queued' as const,
              originatorClientId: CLIENT_ID,
            },
          ],
        });
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The prompt starts and the bound row echoes it. That route records the
      // echo in the displayed marker alone — no park, because the row is
      // bound, and no `appendedBeforeResponse` entry, because the marker is
      // only written for an unbound row.
      //
      // 日本語
      // プロンプトが開始し、紐付け済みの行がそれをエコーする。その経路はエコーを表示済みマーカーだけに記録する
      // （行が紐付け済みなので保留は無く、マーカーは未紐付け行の場合にだけ書かれるので `appendedBeforeResponse` のエントリも無い）。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'hello',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The turn ends before the admission response lands, and the settle
      // clears the displayed marker that was the echo's only record.
      //
      // 日本語
      // 受理の応答が届く前にターンが終わり、決着処理がエコーの唯一の記録だった表示済みマーカーを消す。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'turn_complete',
            promptId: 'prompt-1',
            data: { sessionId: 'session-a', promptId: 'prompt-1' },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      // The body reads the completion as a licence to echo, and the dedupe
      // that would have refused it is gone.
      //
      // 日本語
      // 本体は完了をエコーの許可と読み、それを拒否するはずだった重複防止はもう無い。
      await act(async () => {
        resolveAdmission?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'hello',
        undefined,
        { promptId: 'prompt-1' },
        undefined,
      );
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 実体化済みの画像行を、デーモンのプレースホルダーをキャプションとせずにエコーすること。
  it('echoes a hydrated image row without the daemon placeholder as a caption', async () => {
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'prompt-1',
          text: '[image]',
          content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }],
          queuedAt: Date.now(),
          state: 'queued' as const,
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      const row = harness.result().queuedPrompts[0]!;
      expect(row.serverPromptId).toBe('prompt-1');
      // The media hydrated, so the row is payload-complete and the replay can
      // source it — and its text is the daemon's rendering of an image-only
      // message, not a caption the user typed.
      //
      // 日本語
      // メディアは実体化されたので行はペイロードが完全で、再生の情報源にできる。そのテキストは画像のみメッセージに対する
      // デーモンの表示であり、ユーザーが入力したキャプションではない。
      expect(row.payloadCompleteness).not.toBe('summary-only');
      expect(row.text).toBe('[image]');
      act(() => {
        harness.result().removeQueuedPrompt(row.id);
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '',
        [{ data: 'aGVsbG8=', mimeType: 'image/png' }],
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 本文全体がデーモンの表示するプレースホルダーと同じメッセージをエコーすること。
  it('echoes a message whose whole text is the placeholder the daemon renders', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () => new Promise(() => {}),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('[image]');
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // The user really typed the seven characters the daemon renders an
      // attachment-only message as, and sent no attachment: the start beats
      // the admission response and matches the still-unbound row.
      //
      // 日本語
      // ユーザーは本当に、デーモンが添付のみメッセージを表示するときの 7 文字（'[image]'）を入力し、添付は送っていない。
      // 開始が受理の応答を追い越し、まだ未紐付けの行に一致する。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        '[image]',
        undefined,
        { promptId: 'prompt-1' },
        undefined,
      );
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 所有できない保留をエコーせず、明確な拒否として報告すること。
  it('reports a definite rejection instead of echoing a park it cannot own', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    let rejectAdmission: ((error: Error) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      (
        _text: string,
        opts?: { onAdmissionStarted?: () => void },
      ): Promise<{ promptId: string }> =>
        new Promise((_resolve, reject) => {
          opts?.onAdmissionStarted?.();
          rejectAdmission = reject;
        }),
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // A start this client owns, naming this row as its only candidate: the
      // park is attributable, so only the verdict below can stop the echo.
      //
      // 日本語
      // このクライアントが所有し、この行を唯一の候補に挙げる開始: 保留は帰属可能なので、エコーを止められるのは下の判定だけ。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-9',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-9',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The daemon then answers the POST itself: a 413 is its own verdict, so
      // it never accepted this message and that park belongs to another
      // prompt. `onAdmissionStarted` already fired, which only says the
      // request left.
      //
      // 日本語
      // その後デーモン自身が POST に応答する: 413 はデーモン自身の判定なので、このメッセージは受理されておらず、
      // その保留は別のプロンプトのもの。`onAdmissionStarted` は既に呼ばれたが、それはリクエストが送出されたことを示すだけ。
      await act(async () => {
        rejectAdmission?.(
          new DaemonHttpError(413, { code: 'too_large' }, 'payload too large'),
        );
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: エコーしたばかりの再生メッセージを、キューに戻さないこと。
  it('does not put a replayed message back into the queue it just echoed', async () => {
    let resolveRemoval: ((value: { removed: boolean }) => void) | undefined;
    sdkMock.actions.removePendingPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemoval = resolve;
        }),
    );
    sdkMock.actions.getPendingPrompts.mockResolvedValue({
      pendingPrompts: [
        {
          promptId: 'prompt-1',
          text: 'queued text',
          queuedAt: Date.now(),
          state: 'queued' as const,
        },
      ],
    });
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      expect(harness.result().queuedPrompts[0]?.serverPromptId).toBe(
        'prompt-1',
      );
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'queued text',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The clear did not take and the prompt ran. The confirming refresh
      // never lands, so nothing else can remove a row the failure path puts
      // back — the restore it builds from every failed DELETE is the only
      // route back into the visible queue.
      //
      // 日本語
      // クリアは効かず、プロンプトは実行された。確認リフレッシュは届かないので、失敗処理が戻した行を他に除去できるものは無い。
      // 失敗した DELETE ごとに作られる復元が、表示中のキューに戻る唯一の経路である。
      sdkMock.actions.getPendingPrompts.mockRejectedValue(
        new Error('snapshot lost'),
      );
      await act(async () => {
        resolveRemoval?.({ removed: false });
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'queued text',
        undefined,
        { promptId: 'prompt-1' },
      );
      // A row the transcript already shows as delivered must not offer a
      // cancel and an edit for it again.
      //
      // 日本語
      // トランスクリプトで既に配送済みと表示されている行に、再び取り消しや編集を提供してはならない。
      expect(harness.result().queuedPrompts).toEqual([]);
      expect(harness.reportError).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });

  // 【補足】検証内容: 所有者のリセットが記録を消す前に、記録されたクリアの削除を発行すること。
  it('issues a recorded clear removal before an owner reset wipes it', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementationOnce(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    let resolveResubmit: ((value: { promptId: string }) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveResubmit = resolve;
        }),
    );
    sdkMock.actions.removePendingPrompt.mockClear();
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('cancel me');
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledOnce();
      // A refresh dispatched before the admission, parked: its snapshot
      // cannot list a prompt the daemon has not been asked about yet.
      //
      // 日本語
      // 受理より前に送出され、保留されたリフレッシュ: デーモンにまだ問い合わせていないプロンプトを、そのスナップショットが含むことはあり得ない。
      await act(async () => {
        // A refresh dispatched before the admission, left in flight: its
        // snapshot cannot list a prompt the daemon has not been asked about.
        //
        // 日本語
        // 受理より前に送出され、送信中のまま残されたリフレッシュ: デーモンにまだ問い合わせていないプロンプトを、そのスナップショットは含み得ない。
        sdkMock.actions.getPendingPrompts.mockImplementationOnce(
          () => new Promise(() => {}),
        );
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-other',
            originatorClientId: 'client-other',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-other',
              text: 'someone else',
            },
          },
        ]);
        for (let i = 0; i < 4; i++) await Promise.resolve();
      });
      // The user clears the row, then the connection drops, so the body's
      // confirming refresh is skipped and it records the clear for the next
      // snapshot that can actually prove something.
      //
      // 日本語
      // ユーザーが行をクリアし、その後接続が切れる。送信処理本体の確認リフレッシュはスキップされ、
      // 本当に何かを証明できる次のスナップショットのためにクリアを記録しておく。
      act(() => {
        harness.result().clearQueuedPrompts();
      });
      expect(harness.result().queuedPrompts).toEqual([]);
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        connected: false,
      });
      await act(async () => {
        resolveResubmit?.({ promptId: 'prompt-1' });
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      // The clear is recorded, and nothing has removed the prompt yet: that
      // map entry is the only record the user cancelled this message.
      //
      // 日本語
      // クリアは記録され、まだ何もプロンプトを削除していない: その Map のエントリが、ユーザーがこのメッセージを取り消した唯一の記録である。
      expect(sdkMock.actions.removePendingPrompt).not.toHaveBeenCalled();
      // An owner change on the same session — here the workspace path
      // resolving — wipes every marker the hook keeps. The recorded
      // cancellation must be acted on first, or the next snapshot
      // re-materializes the row and the daemon runs a message the user
      // cancelled. It is issued against the session it was recorded in.
      //
      // 日本語
      // 同じセッションでの所有者変更（ここではワークスペースのパスの判明）は、フックが保持するすべてのマーカーを消す。
      // 記録された取り消しはその前に実行されなければならない。さもないと次のスナップショットが行を再実体化し、
      // デーモンはユーザーが取り消したメッセージを実行する。削除は、記録されたときのセッションに対して発行される。
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
        connected: false,
        workspaceCwd: '/workspace-2',
      });
      expect(sdkMock.actions.removePendingPrompt).toHaveBeenCalledWith(
        'prompt-1',
        { sessionId: 'session-a' },
      );
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 同一の双子のせいで保留が帰属不能になったテキスト行をエコーすること。
  it('echoes a text row whose identical twin left its park unattributable', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    let rejectFirst: ((error: Error) => void) | undefined;
    sdkMock.actions.submitPrompt
      .mockImplementationOnce(
        (
          _text: string,
          opts?: { onAdmissionStarted?: () => void },
        ): Promise<{ promptId: string }> => {
          opts?.onAdmissionStarted?.();
          return new Promise((_resolve, reject) => {
            rejectFirst = reject;
          });
        },
      )
      .mockImplementation(() => new Promise(() => {}));
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness.result().enqueuePrompt('continue');
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      await act(async () => {
        harness.result().enqueuePrompt('continue');
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(2);
      // Two identical text rows are in flight, so the start is refused at
      // event time and parks without naming either one: nothing can say
      // which of the two the daemon started.
      //
      // 日本語
      // 同一のテキスト行が 2 つ送信中なので、開始はイベント時点で拒否され、どちらの名前も挙げずに保留される:
      // デーモンがどちらを開始したかは何も言えない。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-1',
            originatorClientId: CLIENT_ID,
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-1',
              text: 'continue',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // The first admission is then lost in transit. The daemon ran something
      // under that id, and for a text-only message the parked rendering is
      // the whole payload — so echoing it cannot show the wrong content,
      // whichever row it belonged to.
      //
      // 日本語
      // その後 1 つ目の受理が通信途中で失われる。デーモンはその ID で何かを実行しており、テキストのみのメッセージでは
      // 保留された表示がペイロードの全体なので、どちらの行のものであっても、それをエコーして誤った内容を表示することはない。
      await act(async () => {
        rejectFirst?.(new Error('transport gone'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledOnce();
      expect(harness.store.appendLocalUserMessage).toHaveBeenCalledWith(
        'continue',
        undefined,
        { promptId: 'prompt-1' },
        undefined,
      );
      expect(harness.reportError).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });
  // 【補足】検証内容: 送信元の無い開始を、ローカルの添付行のものと見なさないこと。
  it('does not attribute an originator-less start to a local attachment row', async () => {
    sdkMock.actions.enqueueMidTurnMessage.mockImplementation(
      (_message: string, opts?: { onAdmissionStarted?: () => void }) => {
        opts?.onAdmissionStarted?.();
        return Promise.resolve({ accepted: false, reason: 'session_idle' });
      },
    );
    let rejectAdmission: ((error: Error) => void) | undefined;
    sdkMock.actions.submitPrompt.mockImplementationOnce(
      (
        _text: string,
        opts?: { onAdmissionStarted?: () => void },
      ): Promise<{ promptId: string }> => {
        opts?.onAdmissionStarted?.();
        return new Promise((_resolve, reject) => {
          rejectAdmission = reject;
        });
      },
    );
    const harness = createHarness();
    try {
      await harness.render({
        streamingState: 'responding',
        sessionHasActivePrompt: true,
      });
      await act(async () => {
        harness
          .result()
          .enqueuePrompt('', [{ data: 'aGVsbG8=', media_type: 'image/png' }]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(sdkMock.actions.submitPrompt).toHaveBeenCalledTimes(1);
      // The daemon omits the originator when the submitter had no client id,
      // which fails open for echoing but proves nothing about ownership. This
      // row is the only one that renders alike, so without an attribution
      // gate it would be stamped as this event's owner.
      //
      // 日本語
      // 送信者がクライアント ID を持たないとき、デーモンは送信元を省略する。これはエコーについては「通す」側に倒すが、
      // 所有については何も証明しない。同じ表示になるのはこの行だけなので、帰属のゲートが無いと、この行がイベントの所有者として刻印されてしまう。
      await act(async () => {
        sdkMock.publishPendingEvents([
          {
            type: 'pending_prompt_started',
            promptId: 'prompt-foreign',
            data: {
              sessionId: 'session-a',
              promptId: 'prompt-foreign',
              text: '[image]',
            },
          },
        ]);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      // Our own admission is then lost in transit — an indeterminate failure,
      // so the daemon may well hold this message under some other id.
      //
      // 日本語
      // その後、自分の受理が通信途中で失われる。結果が不確定な失敗なので、デーモンはこのメッセージを別の ID で保持している可能性が十分ある。
      await act(async () => {
        rejectAdmission?.(new Error('transport gone'));
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      // Echoing here would put our image in the transcript under a prompt id
      // this client never received, suppress the echo of that id's real
      // message, and drop the failure toast for ours.
      //
      // 日本語
      // ここでエコーすると、このクライアントが受け取っていないプロンプト ID で自分の画像がトランスクリプトに入り、
      // その ID の本当のメッセージのエコーを抑止し、自分の失敗通知も消してしまう。
      expect(harness.store.appendLocalUserMessage).not.toHaveBeenCalled();
      expect(harness.reportError).toHaveBeenCalledOnce();
    } finally {
      await harness.dispose();
    }
  });
});
