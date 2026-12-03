/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

// 【補足】このファイルの役割:
// - VS Code 拡張の Webview ルートコンポーネント EmbeddedApp（./EmbeddedApp.tsx）の結合テスト。
//   チャット UI 本体（@qwen-code/web-shell の WebShellWithProviders）と、デーモン接続用 SDK
//   （@qwen-code/sdk/daemon の DaemonClient）はモックに置き換え、EmbeddedApp が担う「VS Code 側の外枠」の配線を検証する。
// - 主な検証対象:
//   1. 拡張ホスト（webview/providers/WebViewProvider.ts）との postMessage のやり取り（認証・サブスクリプションログイン・ブートストラップ）
//   2. アクティブなエディタファイルの参照をプロンプトへ自動添付する処理
//   3. 権限確認（permission）時の差分（diff）を VS Code エディタで開く／閉じる連携と、その投票（allow/reject）の安全性
//   4. メッセージ編集時の巻き戻し（rewind）とエラー時の再試行の扱い
//   5. 選択テキストのコピーを保つためのフォーカス制御
// - jsdom（ブラウザ DOM のエミュレーション）上で React を実際に描画し、window に MessageEvent を
//   dispatch して拡張ホストからのメッセージを再現する。拡張ホストへの送信は mocks.vscode.postMessage で記録する。
import { act } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

// 【補足】React に「act() で囲んだテスト環境である」と伝えるフラグ。これが無いと act() 使用時に警告が出る。
// act() は state 更新や effect の実行を完了させてから検証へ進ませるための React テスト用ラッパー。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】テスト対象。beforeAll で document.body の data 属性を設定した後に動的 import するため、ここでは宣言だけする
// （EmbeddedApp はモジュール読み込み時に data 属性から初期値を読むため、import の順序が重要）。
let EmbeddedApp: ComponentType;

// 【補足】モックの WebShellWithProviders などが受け取った props を保存しておく型（任意のキーを持つ辞書）。
interface CapturedProps {
  [key: string]: unknown;
}

interface RenderedApp {
  container: HTMLElement;
  root: Root;
}

// 【補足】vi.mock() のファクトリから参照する共有モック。vi.hoisted() で import より先に作成する。
// - vscode: Webview から拡張ホストへの通信 API（acquireVsCodeApi() の戻り値）の偽物
// - embeddedProps / subscriptionProps: モックのチャット UI／サブスクリプションパネルが最後に受け取った props
// - connectionError / errorNotifications: 接続エラー通知（onError）の再現と、その通知回数のカウンター
// - shellMounted / shellUnmounted: チャット UI がマウント・アンマウントされた回数を数え、
//   「ログイン操作中にチャットセッションが作り直されていないか」を検証するために使う
const mocks = vi.hoisted(() => ({
  vscode: {
    postMessage: vi.fn(),
    getState: vi.fn(() => ({})),
    setState: vi.fn(),
  },
  embeddedProps: { current: null as CapturedProps | null },
  subscriptionProps: { current: null as CapturedProps | null },
  connectionError: { current: undefined as string | undefined },
  errorNotifications: { current: 0 },
  shellMounted: vi.fn(),
  shellUnmounted: vi.fn(),
}));

// 【補足】巻き戻し（rewind）用スナップショットのテストデータの型。turnIndex はデーモン上の生のターン番号、
// promptId / daemonPromptId は巻き戻し先を指定する ID。
interface RewindSnapshotStub {
  promptId: string;
  daemonPromptId?: string;
  turnIndex: number;
  timestamp: string;
  diffStats: { filesChanged: number; insertions: number; deletions: number };
}

// 【補足】@qwen-code/sdk/daemon（デーモンの HTTP クライアント）のメソッドのモック。
// 各テストが mockResolvedValue などで戻り値を切り替え、デーモン応答の成功・失敗・遅延を再現する。
const sdkMocks = vi.hoisted(() => ({
  listWorkspaceSessionsPage: vi.fn(),
  getSubscriptionConfig: vi.fn(),
  activateSubscription: vi.fn(),
  setSessionModel: vi.fn(),
  getRewindSnapshots: vi.fn<
    (sessionId: string) => Promise<{
      snapshots: Array<{
        turnIndex: number;
        promptId: string;
        daemonPromptId?: string;
      }>;
    }>
  >(async () => ({ snapshots: [] })),
  rewindSession: vi.fn<
    (
      sessionId: string,
      promptId: string,
      opts?: { clientId?: string; rewindFiles?: boolean },
    ) => Promise<unknown>
  >(async () => ({})),
  // Mirrors the real class from `@qwen-code/sdk/daemon`: the edit branch
  // branches on `status` to tell a transient daemon failure from a refusal.
  //
  // 日本語
  // `@qwen-code/sdk/daemon` の本物のクラスを模したもの。編集（edit）処理は `status` で分岐して、
  // デーモンの一時的な障害か、恒久的な拒否かを見分ける。
  DaemonHttpError: class DaemonHttpError extends Error {
    readonly status: number;
    constructor(status: number) {
      super(`HTTP ${status}`);
      this.status = status;
    }
  },
}));

// 【補足】SDK のモジュールを差し替える。巻き戻し対象ブロックの判定関数（find/isDaemonRewindUserBlock）は
// 純粋なロジックなので importOriginal() で本物を使い、HTTP 通信をする DaemonClient だけを偽物にする。
// workspaceByCwd() はワークスペース単位の API（セッション一覧・サブスクリプション有効化など）を返す。
vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => ({
  findDaemonRewindUserBlock: (
    await importOriginal<typeof import('@qwen-code/sdk/daemon')>()
  ).findDaemonRewindUserBlock,
  isDaemonRewindUserBlock: (
    await importOriginal<typeof import('@qwen-code/sdk/daemon')>()
  ).isDaemonRewindUserBlock,
  DaemonClient: class {
    workspaceByCwd() {
      return {
        listWorkspaceSessionsPage: sdkMocks.listWorkspaceSessionsPage,
        activateSubscription: sdkMocks.activateSubscription,
        updateSessionMetadata: vi.fn(async () => ({})),
        deleteSessionsData: vi.fn(async () => ({})),
      };
    }
    getSubscriptionConfig = sdkMocks.getSubscriptionConfig;
    startSubscriptionLogin = vi.fn();
    getSubscriptionLogin = vi.fn();
    cancelSubscriptionLogin = vi.fn();
    getSubscriptionUserInfo = vi.fn();
    signOutSubscription = vi.fn(async () => ({}));
    setSessionModel = sdkMocks.setSessionModel;
    getRewindSnapshots = sdkMocks.getRewindSnapshots;
    rewindSession = sdkMocks.rewindSession;
  },
  DaemonHttpError: sdkMocks.DaemonHttpError,
}));

// 【補足】チャット UI 本体（web-shell）のモック。実際の描画はせず、受け取った props を mocks に保存する。
// - QwenSubscriptionPanel: サブスクリプションログイン画面。data-testid で表示中かを判定できるようにする
// - WebShellWithProviders: マウント／アンマウントを記録し、さらに本物の App.tsx のエラー通知 effect を再現する
vi.mock('@qwen-code/web-shell', async () => {
  const { useEffect, useMemo, useRef, useState } = await import('react');
  return {
    QwenSubscriptionPanel: (props: CapturedProps) => {
      mocks.subscriptionProps.current = props;
      return <div data-testid="subscription-real" />;
    },
    WebShellWithProviders: (props: CapturedProps) => {
      mocks.embeddedProps.current = props;
      const initialSessionId = useRef(props.sessionId);
      useEffect(() => {
        const sessionId = initialSessionId.current;
        mocks.shellMounted(sessionId);
        return () => mocks.shellUnmounted(sessionId);
      }, []);
      // Mirror App.tsx's error-notification effect: while a connection error
      // persists, each distinct error value is reported once. Hosts may pass
      // an onError whose identity changes on every render, which re-runs the
      // effect without re-delivering the already-reported error.
      //
      // 日本語
      // App.tsx のエラー通知 effect を再現している: 接続エラーが続いている間、異なるエラー値ごとに 1 回だけ通知する。
      // ホストが描画のたびに同一性（identity）の変わる onError を渡すことがあり、そのたびに effect が再実行されるが、
      // 通知済みのエラーを再度届けてはならない。
      const onError = props.onError as ((error: Error) => void) | undefined;
      const lastReportedError = useRef<string | undefined>(undefined);
      const [churn, setChurn] = useState(0);
      // A fresh wrapper identity whenever the host's onError identity
      // changes mirrors a host passing an inline onError; the churn state
      // below additionally forces the effect to re-run after a delivery,
      // like the host re-render that delivering the error triggers.
      //
      // 日本語
      // ホストの onError の同一性が変わるたびにラッパー関数も新しく作るのは、ホストがインラインで onError を渡す
      // 状況の再現。下の churn という state は、エラーを届けた後に effect を追加でもう一度走らせる。
      // これはエラー通知がホスト側の再描画を引き起こす状況の再現。
      // 【補足】「同一性（identity）」は関数オブジェクトの参照が同じかどうか。React の依存配列は参照比較なので、
      // 毎回新しい関数を渡すと effect が毎回再実行される。その状況でも通知が無限ループしないことを確かめる仕掛け。
      const unstableOnError = useMemo(
        () => (onError ? (error: Error) => onError(error) : undefined),
        [onError],
      );
      useEffect(() => {
        const message = mocks.connectionError.current;
        if (!message) {
          lastReportedError.current = undefined;
          return;
        }
        if (lastReportedError.current === message) return;
        // App.tsx returns before stamping when no handler is attached, so a
        // handler that appears later still receives the persistent error.
        // （訳）App.tsx はハンドラーが無いときは「通知済み」の記録をする前に return する。そのため、
        // 後からハンドラーが付いた場合でも、続いているエラーを受け取れる。
        if (!unstableOnError) return;
        lastReportedError.current = message;
        mocks.errorNotifications.current += 1;
        if (mocks.errorNotifications.current > 3) {
          // Value-dedup makes a notify loop impossible; fail fast if this
          // mirror ever regresses instead of hanging.
          // （訳）値による重複排除があるので通知ループは起こり得ない。この再現コードが将来壊れた場合に
          // テストがハングせず即座に失敗するよう、上限を超えたら例外を投げる。
          throw new Error('onError notified in a loop');
        }
        unstableOnError(new Error(message));
        // Delivering an error re-renders the host; force one extra effect
        // run under a fresh callback identity to mirror that churn.
        // （訳）エラーを届けるとホストが再描画される。その揺れ（churn）を再現するため、
        // 新しいコールバックの同一性でもう一度だけ effect を走らせる。
        if (churn < 1) setChurn((count) => count + 1);
      }, [unstableOnError, churn]);
      return null;
    },
  };
});

// 【補足】Webview から VS Code API を取得するフックを、記録用の mocks.vscode を返すものに差し替える。
// これで EmbeddedApp が拡張ホストへ送ったメッセージを postMessage.mock.calls から検証できる。
vi.mock('./hooks/useVSCode.js', () => ({
  useVSCode: () => mocks.vscode,
}));

// 【補足】renderApp() で描画したアプリの一覧。afterEach で全てアンマウントし、DOM から取り除く。
const mounted: RenderedApp[] = [];

// 【補足】旧形式のサブスクリプション認証イベント（flowId 無しの qwenSubscriptionAuth）を拡張ホストから届いたように送る。
// 古い拡張ホストのメッセージでサイドバーにログイン画面が出てしまわないかを確認するために使う。
async function sendLegacySubscriptionEvent() {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', { data: { type: 'qwenSubscriptionAuth' } }),
    );
  });
}

// 【補足】EmbeddedApp を新しい DOM コンテナに描画し、モックのチャット UI が受け取った props を返すヘルパー。
// act() 内で Promise.resolve() を待つのは、マウント直後の非同期処理（マイクロタスク）を 1 段進めるため。
async function renderApp(): Promise<CapturedProps> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<EmbeddedApp />);
    await Promise.resolve();
  });
  mounted.push({ container, root });
  const props = mocks.embeddedProps.current;
  expect(props).not.toBeNull();
  return props as CapturedProps;
}

// 【補足】props から名前で関数を取り出し、関数であることを確認したうえで型 T として返すヘルパー。
// 例: callback<() => void>(props, 'onClose')() で、EmbeddedApp がチャット UI に渡したコールバックを直接呼べる。
function callback<T extends (...args: never[]) => unknown>(
  props: CapturedProps,
  name: string,
): T {
  const value = props[name];
  expect(typeof value).toBe('function');
  return value as T;
}

// 【補足】拡張ホストへ送られたメッセージのうち、指定した type のものだけを取り出す。
function postMessagesOfType(
  type: string,
): Array<{ type?: string; data?: unknown }> {
  return mocks.vscode.postMessage.mock.calls
    .map(([message]) => message as { type?: string })
    .filter((message) => message.type === type);
}

// 【補足】拡張ホストが Webview の HTML に埋め込む初期設定（data-qwen-* 属性）を再現してから EmbeddedApp を読み込む。
// デーモンの URL、ワークスペースのパス、復元するセッション ID、表示場所（panel: エディタ領域 / view: サイドバー）。
beforeAll(async () => {
  document.body.dataset.qwenDaemonBaseUrl = 'http://localhost:4141';
  document.body.dataset.qwenWorkspaceCwd = '/workspace';
  document.body.dataset.qwenSessionId = 'session-1';
  document.body.dataset.qwenHostKind = 'panel';
  ({ EmbeddedApp } = await import('./EmbeddedApp.js'));
});

// 【補足】各テスト前にモックの記録と戻り値を既定値へ戻す。既定ではサブスクリプション無効、
// サブスクリプション有効化は成功（qwen3.8-max）を返す。
beforeEach(() => {
  vi.clearAllMocks();
  sdkMocks.getSubscriptionConfig
    .mockReset()
    .mockResolvedValue({ enabled: false });
  sdkMocks.activateSubscription.mockReset().mockResolvedValue({
    authType: 'qwen-subscription',
    modelId: 'qwen3.8-max',
    runtimeSync: { status: 'applied' },
  });
  sdkMocks.setSessionModel.mockReset().mockResolvedValue({});
  mocks.embeddedProps.current = null;
  mocks.connectionError.current = undefined;
  mocks.errorNotifications.current = 0;
});

// 【補足】各テスト後に、スタブした環境変数を戻し、描画したアプリをすべてアンマウントして DOM を片付ける。
afterEach(() => {
  vi.unstubAllEnvs();
  for (const { container, root } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

// 【補足】EmbeddedApp と拡張ホスト・チャット UI の間の配線（メッセージ・コールバック・props）を広く検証するテスト群。
describe('EmbeddedApp host wiring', () => {
  // 【補足】拡張ホストから authSuccess（ログイン成功）が届いたら、成功メッセージを表示し、
  // チャット UI の refreshModels() を 1 回呼んでモデル一覧を更新することを確認する。
  // shellRef はチャット UI の命令的 API（Java でいうインターフェース参照）への ref。テストで偽物を差し込んでいる。
  it('refreshes models automatically after successful native subscription sign-in', async () => {
    const props = await renderApp();
    const refreshModels = vi.fn().mockResolvedValue(undefined);
    const shellRef = props.shellRef as {
      current: { refreshModels: typeof refreshModels } | null;
    };
    shellRef.current = { refreshModels };

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'authSuccess',
            data: {
              message: 'Qwen Code is ready. Model: qwen3.8-max.',
            },
          },
        }),
      );
    });

    expect(document.body.textContent).toContain(
      'Qwen Code is ready. Model: qwen3.8-max.',
    );
    expect(refreshModels).toHaveBeenCalledOnce();
  });

  // 【補足】ログイン後のモデル一覧更新が失敗しても、ログイン自体は成功扱いのまま（エラーはログに出すだけで、
  // 「Get Started」のオンボーディングに戻らない）ことを確認する。
  it('keeps sign-in successful when refreshing models fails', async () => {
    const props = await renderApp();
    const error = new Error('Model readback failed');
    const refreshModels = vi.fn().mockRejectedValue(error);
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const shellRef = props.shellRef as { current: unknown };
    shellRef.current = { refreshModels };
    try {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'authSuccess',
              data: { message: 'Signed in successfully.' },
            },
          }),
        );
      });
      expect(consoleError).toHaveBeenCalledWith(
        'Unable to refresh models after sign-in',
        error,
      );
      expect(document.body.textContent).toContain('Signed in successfully.');
      expect(document.body.textContent).not.toContain('Get Started');
    } finally {
      consoleError.mockRestore();
    }
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest に相当）。
  // ログイン成功以外のイベントではモデル一覧を更新しないことを確認する。
  it.each(['agentConnected', 'authCancelled'])(
    'does not refresh models on %s',
    async (type) => {
      const props = await renderApp();
      const refreshModels = vi.fn().mockResolvedValue(undefined);
      const shellRef = props.shellRef as { current: unknown };
      shellRef.current = { refreshModels };
      await act(async () => {
        window.dispatchEvent(new MessageEvent('message', { data: { type } }));
      });
      expect(refreshModels).not.toHaveBeenCalled();
    },
  );

  // 【補足】チャット UI でモデル（とその認証方式）が切り替わったら webShellModelChanged を拡張ホストへ転送する。
  // 拡張ホストはこれを受けて、古い接続を前提にしたアカウント操作（ログイン画面など）を取り消す。
  it('forwards model connection changes so the native host can cancel stale account actions', async () => {
    const props = await renderApp();
    callback<(modelId: string, authType: string) => void>(
      props,
      'onModelChange',
    )('same-model', 'openai');
    expect(mocks.vscode.postMessage).toHaveBeenCalledWith({
      type: 'webShellModelChanged',
      data: {
        workspaceCwd: '/workspace',
        modelId: 'same-model',
        authType: 'openai',
      },
    });
  });
  // 【補足】ブートストラップ情報（webShellBootstrap）の subscriptionEnabled に応じて、
  // スラッシュコマンド /logout と /upgrade を出し分けることを確認する。
  it.each([true, false])(
    'shows subscription slash entries only when bootstrap capability is %s',
    async (subscriptionEnabled) => {
      await renderApp();
      await act(async () =>
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'webShellBootstrap',
              data: {
                baseUrl: 'http://localhost:4141',
                workspaceCwd: '/workspace',
                sessionId: 'session-1',
                hostKind: 'panel',
                subscriptionEnabled,
              },
            },
          }),
        ),
      );
      const commands = mocks.embeddedProps.current![
        'additionalSlashCommands'
      ] as Array<{ name: string }>;
      for (const name of ['logout', 'upgrade']) {
        expect(commands.some((command) => command.name === name)).toBe(
          subscriptionEnabled,
        );
      }
    },
  );

  // 【補足】/logout と /upgrade はチャット UI ではなく拡張ホスト（ネイティブ側）が処理する。
  // onSlashCommand が true（処理済み）を返し、同名のメッセージを拡張ホストへ送ることを確認する。
  it.each(['logout', 'upgrade'])(
    'handles subscription /%s in the native host',
    async (command) => {
      const props = await renderApp();
      let handled: boolean | undefined;
      await act(async () => {
        handled = callback<
          (input: { command: string; input: string }) => boolean
        >(
          props,
          'onSlashCommand',
        )({ command, input: '' });
      });
      expect(handled).toBe(true);
      expect(mocks.vscode.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: command }),
      );
    },
  );
  // 【補足】/auth を実行した後に旧形式のサブスクリプション認証イベントが届いても、
  // サイドバーにサブスクリプションのログイン画面を出さない（認証は拡張ホスト側の UI で行う）ことを確認する。
  it('keeps subscription authorization out of the sidebar on a legacy selection event', async () => {
    sdkMocks.getSubscriptionConfig.mockResolvedValue({ enabled: true });
    const props = await renderApp();
    await act(async () =>
      callback<(command: { command: string; input: string }) => boolean>(
        props,
        'onSlashCommand',
      )({ command: 'auth', input: '' }),
    );
    await sendLegacySubscriptionEvent();
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
  });

  // 【補足】ログイン画面内でのサインアウト（アカウント切り替えの途中）では拡張ホストに通知せず、
  // パネルが onSignedOut を呼んだ「最終的なサインアウト」のときだけ qwenSubscriptionSignedOut を送ることを確認する。
  it('keeps account switching in the native flow and only announces final sign-out explicitly', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      );
    });
    const panel = mocks.subscriptionProps.current!;
    const transport = panel.transport as {
      signOutSubscription: () => Promise<void>;
    };
    await act(async () => transport.signOutSubscription());
    expect(postMessagesOfType('qwenSubscriptionSignedOut')).toHaveLength(0);
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).not.toBeNull();
    act(() => callback<() => void>(panel, 'onSignedOut')());
    expect(postMessagesOfType('qwenSubscriptionSignedOut')).toEqual([
      { type: 'qwenSubscriptionSignedOut', data: { flowId: 'flow-a' } },
    ]);
  });

  // 【補足】ログイン済みでサブスクリプションのログイン画面を開き、完了またはキャンセルして閉じるまでの間、
  // チャット UI をアンマウントせず（viewHidden で隠すだけ）、同じセッション session-1 を保ち続けることを確認する。
  // アンマウントすると進行中の会話の接続や入力途中の内容が失われるため。
  // 完了の流れ: onActivate → 拡張ホストへ qwenSubscriptionActivate → 拡張ホストから結果 → onActivated → qwenSubscriptionComplete。
  // expect.soft は失敗しても即中断せず、残りの検証も実行して最後にまとめて報告する。
  it.each(['complete', 'cancel'] as const)(
    'preserves the live chat session throughout subscription %s',
    async (outcome) => {
      const props = await renderApp();
      expect(props.sessionId).toBe('session-1');
      expect(mocks.shellMounted).toHaveBeenCalledOnce();
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'authState', data: { authenticated: true } },
          }),
        );
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'qwenSubscriptionAuth',
              data: { flowId: 'flow-a' },
            },
          }),
        );
      });
      expect.soft(mocks.shellUnmounted).not.toHaveBeenCalled();
      expect(mocks.embeddedProps.current?.viewHidden).toBe(true);
      const panel = mocks.subscriptionProps.current!;
      if (outcome === 'complete') {
        let activation!: Promise<string>;
        await act(async () => {
          activation = callback<(signal: AbortSignal) => Promise<string>>(
            panel,
            'onActivate',
          )(new AbortController().signal);
        });
        const request = postMessagesOfType('qwenSubscriptionActivate')[0]!
          .data as { flowId: string; requestId: string };
        await act(async () => {
          window.dispatchEvent(
            new MessageEvent('message', {
              data: {
                type: 'qwenSubscriptionActivationResult',
                data: { ...request, modelId: 'qwen3.8-max' },
              },
            }),
          );
          await activation;
          callback<(message: string) => void>(
            panel,
            'onActivated',
          )('Qwen connected');
        });
        expect(postMessagesOfType('qwenSubscriptionComplete')).toHaveLength(1);
      } else {
        act(() => callback<() => void>(panel, 'onClose')());
        expect(postMessagesOfType('qwenSubscriptionCancel')).toHaveLength(1);
      }
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'qwenSubscriptionClosed',
              data: { flowId: 'flow-a' },
            },
          }),
        );
      });
      expect.soft(mocks.shellUnmounted).not.toHaveBeenCalled();
      expect(mocks.shellMounted).toHaveBeenCalledOnce();
      expect(mocks.embeddedProps.current?.sessionId).toBe('session-1');
      expect(mocks.embeddedProps.current?.viewHidden).toBe(false);
    },
  );

  // 【補足】サブスクリプション認証が失敗（authError）した後も、元のセッションを保ったままエラーを表示し、
  // 再試行（flow-b）でも同じチャット UI を使い回すことを確認する。サインアウト済みの状態から始めた場合も同様。
  it.each(['authenticated', 'signed-out'] as const)(
    'preserves the %s session after authorization fails and is retried',
    async (initialState) => {
      await renderApp();
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'authState', data: { authenticated: true } },
          }),
        );
      });
      if (initialState === 'signed-out') {
        await act(async () => {
          window.dispatchEvent(
            new MessageEvent('message', { data: { type: 'authSignedOut' } }),
          );
        });
      }
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
          }),
        );
      });
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'qwenSubscriptionClosed',
              data: { flowId: 'flow-a' },
            },
          }),
        );
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'authError',
              data: { message: 'Authorization failed' },
            },
          }),
        );
      });
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        'Authorization failed',
      );
      expect(document.body.textContent).not.toContain('Get Started');
      expect(mocks.embeddedProps.current?.viewHidden).toBe(false);
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-b' } },
          }),
        );
      });
      expect(mocks.shellMounted).toHaveBeenCalledOnce();
      expect(mocks.shellUnmounted).not.toHaveBeenCalled();
      expect(mocks.embeddedProps.current?.sessionId).toBe('session-1');
      expect(mocks.embeddedProps.current?.viewHidden).toBe(true);
    },
  );

  // 【補足】未ログイン状態でのサブスクリプションログイン中は、隠したチャット UI をマウントしない
  // （認証が無いままデーモンへ接続しに行くのを避ける）。閉じたら「Get Started」画面に戻ることを確認する。
  it('does not mount a hidden chat during unauthenticated subscription login', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'authState', data: { authenticated: false } },
        }),
      );
    });
    expect(mocks.shellUnmounted).toHaveBeenCalledOnce();
    mocks.shellMounted.mockClear();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      );
    });
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).not.toBeNull();
    expect(document.body.textContent).not.toContain('Get Started');
    expect(mocks.shellMounted).not.toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionClosed', data: { flowId: 'flow-a' } },
        }),
      );
    });
    expect(document.body.textContent).toContain('Get Started');
    expect(mocks.shellMounted).not.toHaveBeenCalled();
  });

  // 【補足】サイドバーにサブスクリプションのパネルを表示する際の見た目と動作を確認する。
  // - ロゴと案内文を表示し、「Get Started」ボタンは出さない
  // - CSS 変数 --background を VS Code のテーマ色（--vscode-sideBar-background）に合わせる
  // - 有効化（activate）は Webview から SDK を直接呼ばず、拡張ホストに依頼して結果を受け取る（host-owned）
  it('shows selected Qwen in the sidebar with VS Code theme tokens and host-owned activation', async () => {
    await renderApp();
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      ),
    );
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).not.toBeNull();
    expect(document.querySelector('img[alt="Qwen Code"]')).not.toBeNull();
    expect(document.body.textContent).toContain(
      'Connect a model provider to start coding with Qwen.',
    );
    expect(
      [...document.querySelectorAll('button')].some(
        (button) => button.textContent === 'Get Started',
      ),
    ).toBe(false);
    expect(document.body.textContent).not.toContain(
      'Supports Coding Plan, ModelStudio API Key, and OpenAI-compatible providers.',
    );
    const panel = mocks.subscriptionProps.current!;
    expect(panel.style).toMatchObject({
      '--background': 'var(--vscode-sideBar-background)',
    });
    const controller = new AbortController();
    let activation!: Promise<string>;
    await act(async () => {
      activation = callback<(signal: AbortSignal) => Promise<string>>(
        panel,
        'onActivate',
      )(controller.signal);
    });
    const request = postMessagesOfType('qwenSubscriptionActivate')[0]!.data as {
      flowId: string;
      requestId: string;
    };
    expect(request.flowId).toBe('flow-a');
    expect(sdkMocks.activateSubscription).not.toHaveBeenCalled();
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'qwenSubscriptionActivationResult',
            data: { ...request, modelId: 'qwen3.8-max' },
          },
        }),
      ),
    );
    await expect(activation).resolves.toBe('qwen3.8-max');
  });

  // 【補足】ログイン画面が閉じられた後に認証済みになった場合、エラーや成功トーストを出さず、既存の入力欄（composer）へ戻ること、
  // またモデルの自動切り替え（setSessionModel）をしないことを確認する。
  it('returns a signed-in account to the existing composer after the host closes a model failure', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'authState', data: { authenticated: false } },
        }),
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      );
    });
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).not.toBeNull();
    expect(
      mocks.subscriptionProps.current?.onModelSelectionRequired,
    ).toBeUndefined();
    mocks.embeddedProps.current = null;
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionClosed', data: { flowId: 'flow-a' } },
        }),
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'authState', data: { authenticated: true } },
        }),
      );
    });
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(mocks.embeddedProps.current).not.toBeNull();
    expect(document.body.textContent).not.toContain('Signed in successfully');
    expect(sdkMocks.setSessionModel).not.toHaveBeenCalled();
  });

  // 【補足】ログインエラー（onAuthError）は拡張ホストへ qwenSubscriptionError として伝え、
  // パネルが閉じた後は「Get Started」ボタンの直後にエラーメッセージを残して表示することを確認する。
  it('returns a Qwen login error to the Get Started button without clearing it', async () => {
    await renderApp();
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      ),
    );
    await act(async () =>
      callback<(message: string) => void>(
        mocks.subscriptionProps.current!,
        'onAuthError',
      )('Could not authorize Qwen.'),
    );
    expect(postMessagesOfType('qwenSubscriptionError')).toEqual([
      {
        type: 'qwenSubscriptionError',
        data: { flowId: 'flow-a', message: 'Could not authorize Qwen.' },
      },
    ]);
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionClosed', data: { flowId: 'flow-a' } },
        }),
      );
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'authError',
            data: { message: 'Could not authorize Qwen.' },
          },
        }),
      );
    });
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe('Could not authorize Qwen.');
    expect(alert?.previousElementSibling?.textContent).toBe('Get Started');
  });

  // 【補足】flowId が現在のフローと異なる古い close イベントは無視し、表示中のログイン画面を閉じないことを確認する。
  // flowId はログイン操作 1 回ごとの識別子で、前回の操作の遅れて届いたイベントを見分けるために使う。
  it('ignores stale close events and keeps the current sidebar flow', async () => {
    await renderApp();
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionAuth', data: { flowId: 'flow-a' } },
        }),
      ),
    );
    await act(async () =>
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'qwenSubscriptionClosed', data: { flowId: 'stale' } },
        }),
      ),
    );
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).not.toBeNull();
    await act(async () =>
      callback<() => void>(
        mocks.subscriptionProps.current!,
        'onOtherProviders',
      )(),
    );
    expect(postMessagesOfType('qwenSubscriptionOtherProviders')).toEqual([
      { type: 'qwenSubscriptionOtherProviders', data: { flowId: 'flow-a' } },
    ]);
  });

  // 【補足】サブスクリプション OAuth が有効でも、/auth と「Get Started」ボタンはどちらも
  // 拡張ホスト側のプロバイダー選択画面（auth メッセージ）を開き、サイドバー内のパネルは出さないことを確認する。
  it.each(['auth', 'Get Started'])(
    'opens the native provider picker from %s even when subscription OAuth is enabled',
    async (entry) => {
      sdkMocks.getSubscriptionConfig.mockResolvedValue({ enabled: true });
      const props = await renderApp();
      if (entry === 'auth') {
        await act(async () =>
          callback<(command: { command: string; input: string }) => boolean>(
            props,
            'onSlashCommand',
          )({ command: 'auth', input: '' }),
        );
      } else {
        await act(async () =>
          window.dispatchEvent(
            new MessageEvent('message', {
              data: { type: 'authState', data: { authenticated: false } },
            }),
          ),
        );
        const button = [...document.querySelectorAll('button')].find(
          (item) => item.textContent === 'Get Started',
        );
        expect(button).toBeDefined();
        expect(document.body.textContent).not.toContain(
          'Supports Coding Plan, ModelStudio API Key, and OpenAI-compatible providers.',
        );
        await act(async () => button!.click());
      }
      expect(postMessagesOfType('auth')).toEqual([
        { type: 'auth', data: { subscriptionEnabled: true } },
      ]);
      expect(
        document.querySelector('[data-testid="subscription-real"]'),
      ).toBeNull();
      expect(sdkMocks.activateSubscription).not.toHaveBeenCalled();
    },
  );

  // 【補足】サブスクリプション機能の有無（getSubscriptionConfig）の取得が終わるまでは auth メッセージを送らず、
  // 取得後に 1 回だけ送ることを確認する。Promise の resolve 関数を外に取り出して、応答のタイミングをテストが制御している。
  it('waits for capability before opening auth and never falls back to a preview', async () => {
    let resolve!: (value: { enabled: boolean }) => void;
    sdkMocks.getSubscriptionConfig.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const props = await renderApp();
    await act(async () => {
      callback<(command: { command: string; input: string }) => boolean>(
        props,
        'onSlashCommand',
      )({ command: 'auth', input: '' });
    });
    expect(postMessagesOfType('auth')).toHaveLength(0);
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    await act(async () => resolve({ enabled: true }));
    expect(postMessagesOfType('auth')).toHaveLength(1);
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    await sendLegacySubscriptionEvent();
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    expect(postMessagesOfType('auth')).toHaveLength(1);
  });

  // 【補足】機能の取得に失敗したらエラーを表示し、再度 /auth を実行すると取得し直して成功できること、
  // 成功時にエラー表示が消えることを確認する。
  it('shows the existing error on capability failure and allows another attempt', async () => {
    sdkMocks.getSubscriptionConfig.mockRejectedValueOnce(new Error('offline'));
    const props = await renderApp();
    await act(async () => {
      callback<(command: { command: string; input: string }) => boolean>(
        props,
        'onSlashCommand',
      )({ command: 'auth', input: '' });
    });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    expect(postMessagesOfType('auth')).toHaveLength(0);
    sdkMocks.getSubscriptionConfig.mockResolvedValue({ enabled: true });
    await act(async () => {
      callback<(command: { command: string; input: string }) => boolean>(
        mocks.embeddedProps.current!,
        'onSlashCommand',
      )({ command: 'auth', input: '' });
    });
    expect(postMessagesOfType('auth')).toHaveLength(1);
    await sendLegacySubscriptionEvent();
    expect(
      document.querySelector('[data-testid="subscription-real"]'),
    ).toBeNull();
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });

  // 【補足】入力欄のツールバーに Workflow モード切り替えと追加メニューを表示する設定になっていることを確認する。
  it('allows the shared Workflow mode control in the modern webview', async () => {
    const props = await renderApp();
    expect(props.composerToolbarActions).toContain('workflowMode');
    expect(props.composerToolbarActions).toContain('addMenu');
  });

  // 【補足】復元するセッション ID が無い（新規セッション）場合、作成元（sessionSourceType）を 'vscode' にすることを確認する。
  // セッション履歴で「どこで作られた会話か」を区別するため。
  it('attributes new sessions to the VS Code channel', async () => {
    const initialSessionId = document.body.dataset.qwenSessionId;
    delete document.body.dataset.qwenSessionId;
    try {
      const props = await renderApp();
      expect(props['sessionSourceType']).toBe('vscode');
    } finally {
      document.body.dataset.qwenSessionId = initialSessionId;
    }
  });

  it('never passes a language prop, so the shell resolves its own UI language', async () => {
    // The shell resolves the UI language from its own sources (daemon setting,
    // then browser locale). A language prop would pin the value read at mount
    // and reset the pick back to the entry's stale readLanguage reading when
    // the setting changes later; readLanguage still feeds the chrome copy.
    //
    // 日本語
    // チャット UI は UI 言語を自分の情報源（デーモンの設定、次にブラウザのロケール）から決める。
    // language prop を渡すとマウント時に読んだ値で固定されてしまい、後で設定が変わったときに、
    // 起動時の古い readLanguage の値へ選択が戻ってしまう。readLanguage は引き続き外枠（chrome）の文言には使われる。
    const previousLang = document.documentElement.lang;
    try {
      document.documentElement.lang = 'ru';
      const props = await renderApp();
      expect(props.language).toBeUndefined();
    } finally {
      document.documentElement.lang = previousLang;
    }
  });

  // 【補足】ブートストラップで既存セッション（例: CLI で作った cli-1）を復元するときは、作成元を上書きしないことを確認する。
  it('restores an existing session without setting its source', async () => {
    const props = await renderApp();
    expect(props.sessionSourceType).toBeUndefined();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://localhost:4141',
              workspaceCwd: '/workspace',
              sessionId: 'cli-1',
              hostKind: 'view',
            },
          },
        }),
      );
    });
    expect(mocks.embeddedProps.current?.sessionId).toBe('cli-1');
    expect(mocks.embeddedProps.current?.sessionSourceType).toBeUndefined();
  });

  // 【補足】現在のセッションがセッション一覧の 1 ページ目に含まれない場合でも、履歴ダイアログに表示されることを確認する。
  // vi.waitFor() は条件が満たされるまで繰り返し検証する（非同期の一覧読み込みを待つため）。
  it('keeps a persisted VS Code current session visible outside the first page', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [],
      nextCursor: 'next-page',
    });
    await renderApp();
    const { container } = mounted[mounted.length - 1];

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://localhost:4141',
              workspaceCwd: '/workspace',
              sessionId: 'vscode-current',
              hostKind: 'view',
            },
          },
        }),
      );
      await Promise.resolve();
    });

    expect(
      (mocks.embeddedProps.current as CapturedProps).sessionSourceType,
    ).toBeUndefined();
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-session-id="vscode-current"]'),
      ).not.toBeNull();
    });
  });

  // 【補足】履歴ダイアログを開いたまま拡張ホストから再ブートストラップされたら、古い内容のダイアログを閉じることを確認する。
  it('closes stale history when the host bootstraps again', async () => {
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(container.querySelector('#qwen-session-history')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://localhost:4141',
              workspaceCwd: '/workspace',
              hostKind: 'view',
            },
          },
        }),
      );
    });
    expect(container.querySelector('#qwen-session-history')).toBeNull();
  });

  // 【補足】デーモンの Host ヘッダー検査（認証前のホスト名チェック）で接続が拒否された場合、
  // ポート転送の設定例（4170:localhost:4170）など、対処方法の案内を表示することを確認する。
  it('renders the Host-gate guidance for a daemonPreAuthHostGate bootstrap error', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrapError',
            data: { reason: 'daemonPreAuthHostGate' },
          },
        }),
      );
    });
    // Runtime came from the dataset, so the error surfaces as the over-
    // transcript notice rather than the pre-bootstrap full-panel state.
    // （訳）接続先（runtime）はデータ属性から既に得ているので、エラーはブートストラップ前の全画面表示ではなく、
    // 会話ログの上に重ねる通知として表示される。
    const notice = document.querySelector('[role="alert"]');
    expect(notice?.textContent).toMatch(/4170:localhost:4170/);
    expect(notice?.textContent).toMatch(/same port number/i);
  });

  // 【補足】reason が無い普通のブートストラップエラーは、メッセージをそのまま表示することを確認する。
  it('still renders a plain bootstrap error message', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrapError',
            data: { message: 'daemon exploded' },
          },
        }),
      );
    });
    const notice = document.querySelector('[role="alert"]');
    expect(notice?.textContent).toContain('daemon exploded');
  });

  // 【補足】CLI で作られたセッションを開いた後、チャット UI 内で /clear などにより新規セッションに切り替わった
  // （onSessionIdChange(undefined)）場合、その新しいセッションの作成元は 'vscode' になることを確認する。
  it('attributes an internal new session to VS Code after a foreign clear', async () => {
    await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://localhost:4141',
              workspaceCwd: '/workspace',
              sessionId: 'cli-1',
              hostKind: 'view',
            },
          },
        }),
      );
      await Promise.resolve();
    });
    expect(
      (mocks.embeddedProps.current as CapturedProps).sessionSourceType,
    ).toBeUndefined();

    await act(async () => {
      callback<(sessionId: string | undefined) => void>(
        mocks.embeddedProps.current as CapturedProps,
        'onSessionIdChange',
      )(undefined);
      await Promise.resolve();
    });

    expect(
      (mocks.embeddedProps.current as CapturedProps).sessionSourceType,
    ).toBe('vscode');
  });

  // 【補足】エディタで開いているファイル（と選択範囲）の参照を、送信前のプロンプト先頭に自動で付けることを確認する。
  // 流れ: 拡張ホストから activeEditorChanged が届く → チャット UI が送信前に prepareSubmit() を呼ぶ →
  // プロンプトに "@editor.ts (selected lines 3-5)" を前置し、その位置を参照アノテーション（inputAnnotations）として追加する。
  // アノテーションは「プロンプト中のこの範囲はファイル参照」という付加情報で、UI でのチップ表示や重複検出に使われる。
  it('injects the active editor reference into prepared submissions', async () => {
    await renderApp();

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'activeEditorChanged',
            data: {
              fileName: 'editor.ts',
              filePath: '/workspace/editor.ts',
              selection: { startLine: 3, endLine: 5 },
            },
          },
        }),
      );
      await Promise.resolve();
    });

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        sessionId?: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    await expect(
      prepareSubmit({ prompt: 'Explain this', inputAnnotations: [] }),
    ).resolves.toEqual({
      prompt: '@editor.ts (selected lines 3-5) Explain this',
      inputAnnotations: [
        expect.objectContaining({
          type: 'reference',
          start: 0,
          end: '@editor.ts'.length,
          reference: expect.objectContaining({
            kind: 'file',
            label: 'editor.ts',
            value: '/workspace/editor.ts',
          }),
        }),
      ],
    });
  });

  // 【補足】ワークスペースがシンボリックリンク経由で開かれている場合でも、アクティブファイルのパスを
  // ワークスペース相対（@nested/editor.ts）に正しく変換し、ファイル選択で既に付けた参照と重複させないことを確認する。
  it('relativizes the active file across a symlinked workspace', async () => {
    await renderApp();

    // The daemon matches workspaces by canonical path while every
    // `activeEditorChanged` sender posts VS Code's raw `uri.fsPath`, so the
    // bootstrap carries both spellings of a symlinked folder.
    //
    // 日本語
    // デーモンは正規化した実パス（canonical path）でワークスペースを照合するが、`activeEditorChanged` の送り手は
    // どれも VS Code の生の `uri.fsPath` を送ってくる。そのためブートストラップ情報には、シンボリックリンクの
    // フォルダーの両方の表記（workspaceCwd と editorWorkspaceCwd）が入っている。
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellBootstrap',
            data: {
              baseUrl: 'http://localhost:4141',
              clientId: 'client-1',
              workspaceCwd: '/private/workspace',
              editorWorkspaceCwd: '/workspace',
              hostKind: 'view',
            },
          },
        }),
      );
      await Promise.resolve();
    });

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'activeEditorChanged',
            data: {
              fileName: 'editor.ts',
              filePath: '/workspace/nested/editor.ts',
            },
          },
        }),
      );
      await Promise.resolve();
    });

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        sessionId?: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    // A bare `@editor.ts` is what the prefix strip degrades to when the two
    // sides sit in different path spaces; the agent then resolves it against
    // the workspace root and finds nothing, or the wrong sibling.
    //
    // 日本語
    // パスの表記体系が両者で食い違うと、接頭辞の除去がうまくいかず、ただの `@editor.ts` に劣化してしまう。
    // するとエージェントはそれをワークスペースのルート基準で解決し、何も見つけられないか、別階層の同名ファイルを掴んでしまう。
    await expect(
      prepareSubmit({ prompt: 'Explain this', inputAnnotations: [] }),
    ).resolves.toEqual({
      prompt: '@nested/editor.ts Explain this',
      inputAnnotations: [
        expect.objectContaining({
          type: 'reference',
          reference: expect.objectContaining({
            value: '/workspace/nested/editor.ts',
            serialized: '@nested/editor.ts',
          }),
        }),
      ],
    });

    // The file picker produces a true workspace-relative annotation value, so
    // the dedup has to see the same string or it attaches the file twice.
    // （訳）ファイル選択（file picker）は本当にワークスペース相対のアノテーション値を作る。重複排除がそれと同じ文字列を
    // 見なければ、同じファイルが二重に添付されてしまう。
    const pickerAnnotation = {
      type: 'reference',
      start: 0,
      end: '@nested/editor.ts'.length,
      text: '@nested/editor.ts',
      reference: {
        id: 'picker:nested/editor.ts',
        kind: 'file',
        label: 'editor.ts',
        value: 'nested/editor.ts',
        serialized: '@nested/editor.ts',
      },
    };
    await expect(
      prepareSubmit({
        prompt: 'Explain this',
        inputAnnotations: [pickerAnnotation],
      }),
    ).resolves.toEqual({
      prompt: 'Explain this',
      inputAnnotations: [pickerAnnotation],
    });
  });

  // 【補足】ログイン済みの状態で認証操作がキャンセルされても、「Get Started」画面に切り替えないことを確認する。
  it('keeps an authenticated session visible when auth is cancelled', async () => {
    await renderApp();
    const { container } = mounted[mounted.length - 1];

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'authState', data: { authenticated: true } },
        }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', { data: { type: 'authCancelled' } }),
      );
      await Promise.resolve();
    });

    // The live session must not be swapped for the onboarding screen.
    // （訳）進行中のセッションをオンボーディング画面に置き換えてはならない。
    expect(container.textContent).not.toContain('Get Started');
  });

  // 【補足】未ログイン状態では「Get Started」のオンボーディング画面を表示することを確認する（前のテストとの対比）。
  it('still shows onboarding when an unauthenticated flow is cancelled', async () => {
    await renderApp();
    const { container } = mounted[mounted.length - 1];

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'authState', data: { authenticated: false } },
        }),
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Get Started');
  });

  // 【補足】ログアウト後もチャット入力欄（composer）を表示したまま、勝手にログイン画面を開かず、
  // ユーザーが明示的に /auth を実行したときだけ auth メッセージを送ることを確認する。
  // サイドバーのログインフロー中にログアウトした場合（sidebarFlow: true）も同じ。ログアウト時にモデル一覧は 1 回更新する。
  it.each([false, true])(
    'keeps the composer after logout and waits for explicit /auth (sidebar flow: %s)',
    async (sidebarFlow) => {
      await renderApp();
      const refreshModels = vi.fn().mockResolvedValue(undefined);
      const shellRef = mocks.embeddedProps.current?.shellRef as {
        current: unknown;
      };
      shellRef.current = { refreshModels };
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'authState', data: { authenticated: true } },
          }),
        );
        if (sidebarFlow)
          window.dispatchEvent(
            new MessageEvent('message', {
              data: {
                type: 'qwenSubscriptionAuth',
                data: { flowId: 'flow-a' },
              },
            }),
          );
      });
      mocks.embeddedProps.current = null;
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', { data: { type: 'authSignedOut' } }),
        );
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { type: 'authState', data: { authenticated: false } },
          }),
        );
        window.dispatchEvent(
          new MessageEvent('message', { data: { type: 'authCancelled' } }),
        );
      });
      expect(mocks.embeddedProps.current).not.toBeNull();
      expect(document.body.textContent).not.toContain('Get Started');
      expect(
        document.querySelector('[data-testid="subscription-real"]'),
      ).toBeNull();
      expect(document.body.textContent).not.toContain(
        'Signed out of Qwen. Use /auth to sign in again.',
      );
      expect(postMessagesOfType('auth')).toHaveLength(0);
      expect(refreshModels).toHaveBeenCalledOnce();
      await act(async () => {
        callback<(sessionId: string) => void>(
          mocks.embeddedProps.current!,
          'onSessionIdChange',
        )('session-after-logout');
      });
      expect(mocks.embeddedProps.current).not.toBeNull();
      expect(document.body.textContent).not.toContain('Get Started');
      await act(async () => {
        callback<(command: { command: string; input: string }) => boolean>(
          mocks.embeddedProps.current!,
          'onSlashCommand',
        )({ command: 'auth', input: '/auth' });
      });
      expect(postMessagesOfType('auth')).toHaveLength(1);
    },
  );

  // 【補足】ユーザーがアクティブファイルのチップをクリックして「添付しない」にした選択が、
  // 同じファイル内の選択範囲変更でも、別ファイルへの切り替えでも維持されることを確認する。
  // prepareSubmit が undefined を返す ＝ 何も付け加えずそのまま送信する、という意味。
  it('keeps an explicit active-file exclusion across editor changes', async () => {
    await renderApp();

    const dispatchEditorChanged = (fileName: string, filePath: string) =>
      act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            data: {
              type: 'activeEditorChanged',
              data: { fileName, filePath },
            },
          }),
        );
        await Promise.resolve();
      });

    await dispatchEditorChanged('editor.ts', '/workspace/editor.ts');

    // The composer chip lives in a render prop consumed by the (mocked)
    // shell, so render it standalone to click it.
    // （訳）入力欄のチップは（モック化された）チャット UI が使う render prop の中にあるので、
    // 単独で描画してクリックする。
    // 【補足】render prop は「描画内容を返す関数」を props として渡す React のパターン。
    const renderToolbar = callback<
      (args: { disabled: boolean; currentModel?: string }) => ReactNode
    >(
      mocks.embeddedProps.current as CapturedProps,
      'renderComposerToolbarStart',
    );
    const toolbarContainer = document.createElement('div');
    document.body.appendChild(toolbarContainer);
    const toolbarRoot = createRoot(toolbarContainer);

    try {
      await act(async () => {
        toolbarRoot.render(
          renderToolbar({ disabled: false, currentModel: 'm' }),
        );
        await Promise.resolve();
      });
      const chip = toolbarContainer.querySelector('.qwen-vscode-active-file');
      if (!chip) throw new Error('active-file chip did not render');
      await act(async () => {
        chip.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });

      // A selection-only change for the same file must not re-arm inclusion.
      // （訳）同じファイルで選択範囲だけが変わっても、添付を再び有効にしてはならない。
      await dispatchEditorChanged('editor.ts', '/workspace/editor.ts');
      const prepareSubmitAfterSameFile = callback<
        (submission: {
          prompt: string;
          inputAnnotations: unknown[];
        }) => Promise<
          { prompt: string; inputAnnotations: unknown[] } | undefined
        >
      >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
      await expect(
        prepareSubmitAfterSameFile({ prompt: 'hi', inputAnnotations: [] }),
      ).resolves.toBeUndefined();

      // Switching to a different file must preserve the explicit exclusion.
      // （訳）別のファイルに切り替えても、明示的な除外は維持しなければならない。
      await dispatchEditorChanged('other.ts', '/workspace/other.ts');
      const prepareSubmitAfterSwitch = callback<
        (submission: {
          prompt: string;
          inputAnnotations: unknown[];
        }) => Promise<
          { prompt: string; inputAnnotations: unknown[] } | undefined
        >
      >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
      await expect(
        prepareSubmitAfterSwitch({ prompt: 'hi', inputAnnotations: [] }),
      ).resolves.toBeUndefined();
    } finally {
      act(() => toolbarRoot.unmount());
      toolbarContainer.remove();
    }
  });

  // 【補足】ユーザーが自分で "@editor.ts" とメンション済み（ワークスペース相対の値）なら、
  // アクティブファイルを重複して前置しないことを確認する。
  it('treats a workspace-relative mention annotation as already included', async () => {
    await renderApp();

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'activeEditorChanged',
            data: { fileName: 'editor.ts', filePath: '/workspace/editor.ts' },
          },
        }),
      );
      await Promise.resolve();
    });

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    const mention = {
      type: 'reference',
      start: 8,
      end: 18,
      text: '@editor.ts',
      reference: {
        id: 'mention-1',
        kind: 'file',
        label: 'editor.ts',
        value: 'editor.ts',
        serialized: '@editor.ts',
      },
    };

    await expect(
      prepareSubmit({
        prompt: 'Explain @editor.ts',
        inputAnnotations: [mention],
      }),
    ).resolves.toEqual({
      prompt: 'Explain @editor.ts',
      inputAnnotations: [expect.objectContaining({ start: 8, end: 18 })],
    });
  });

  // 【補足】手入力された参照との一致判定が、文字列の前方一致ではなく参照全体の境界で行われることを確認する。
  // 例: "@editor.tsx" は "@editor.ts" と一致しない（別ファイル）ので前置する。"@editor.ts" ちょうどなら重複させない。
  it('matches typed active-file references on a whole-reference boundary', async () => {
    await renderApp();

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'activeEditorChanged',
            data: { fileName: 'editor.ts', filePath: '/workspace/editor.ts' },
          },
        }),
      );
      await Promise.resolve();
    });

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    // A sibling-file mention must not suppress the active-file injection.
    // （訳）似た名前の別ファイルへのメンションで、アクティブファイルの自動添付を止めてはならない。
    await expect(
      prepareSubmit({ prompt: '@editor.tsx hi', inputAnnotations: [] }),
    ).resolves.toMatchObject({ prompt: '@editor.ts @editor.tsx hi' });

    // An exact mention is recognized and annotated, not duplicated.
    // （訳）完全一致のメンションは認識してアノテーションを付け、重複して前置しない。
    const prepared = await prepareSubmit({
      prompt: '@editor.ts hi',
      inputAnnotations: [],
    });
    expect(prepared).toMatchObject({ prompt: '@editor.ts hi' });
    expect(prepared?.inputAnnotations).toHaveLength(1);
    expect(prepared?.inputAnnotations[0]).toMatchObject({
      start: 0,
      end: '@editor.ts'.length,
    });
  });

  // 【補足】ツール実行の権限確認（permission）ブロックのうち、ACP 標準の toolCall.content にある diff だけを根拠に
  // VS Code の差分エディタを開く（openDiff）ことを確認する。toolCall のその他のフィールド（file_path / new_content 等）から
  // 推測して開くことはしない。信頼できない情報から差分を作ると、実際の変更と違う内容をユーザーに見せる恐れがあるため。
  // 併せて、拡張ホストへ「承認待ちがあり、その requestId はこれ」と webShellPermissionState で伝えることも確認する。
  it('opens permission diffs only from authoritative tool-call content', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([
        {
          id: 'perm-write',
          kind: 'permission',
          requestId: 'req-write',
          title: 'Write new.ts',
          options: [],
          preview: { kind: 'key_value', rows: [] },
          toolCall: {
            content: [
              {
                type: 'diff',
                path: '/workspace/new.ts',
                oldText: 'header\nconst value = 1;\nfooter',
                newText: 'header\nconst value = 2;\nfooter',
              },
            ],
          },
        },
        {
          id: 'perm-mined',
          kind: 'permission',
          requestId: 'req-mined',
          title: 'update a.txt',
          options: [],
          preview: { kind: 'key_value', rows: [] },
          toolCall: {
            _meta: { toolName: 'edit_file' },
            file_path: 'a.txt',
            original_content: 'X',
            new_content: 'Y',
          },
        },
      ]);
      await Promise.resolve();
    });

    const openDiffs = postMessagesOfType('openDiff');
    expect(openDiffs).toHaveLength(1);
    expect(openDiffs[0]).toEqual({
      type: 'openDiff',
      data: {
        path: '/workspace/new.ts',
        oldText: 'header\nconst value = 1;\nfooter',
        newText: 'header\nconst value = 2;\nfooter',
        source: 'web-shell',
        requestId: 'req-write',
      },
    });
    expect(postMessagesOfType('webShellPermissionState').at(-1)).toEqual({
      type: 'webShellPermissionState',
      data: { pending: true, requestId: 'req-write' },
    });
  });

  // 【補足】承認待ちが複数あるとき、先頭の要求（req-a）が解決されたら、拡張ホストが把握する
  // 「投票先の requestId」を残った要求（req-b）へ更新することを確認する。
  it('keeps host permission ownership in sync while pending stays true', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );
    const permissionBlock = (id: string, path: string) => ({
      id,
      kind: 'permission',
      requestId: id,
      title: path,
      options: [],
      preview: { kind: 'key_value', rows: [] },
      toolCall: {
        content: [{ type: 'diff', path, oldText: 'old', newText: 'new' }],
      },
    });

    await act(async () => {
      onTranscriptChange([
        permissionBlock('req-a', '/workspace/a.ts'),
        permissionBlock('req-b', '/workspace/b.ts'),
      ]);
      await Promise.resolve();
    });

    expect(postMessagesOfType('webShellPermissionState').at(-1)).toEqual({
      type: 'webShellPermissionState',
      data: { pending: true, requestId: 'req-a' },
    });

    await act(async () => {
      onTranscriptChange([
        { ...permissionBlock('req-a', '/workspace/a.ts'), resolved: true },
        permissionBlock('req-b', '/workspace/b.ts'),
      ]);
      await Promise.resolve();
    });

    // Pending stays true, but ownership moves to the remaining request so a
    // stale accept cannot vote on the wrong approval.
    // （訳）pending は true のままだが、所有権は残った要求に移る。これにより、古い「承認」操作が
    // 別の承認要求に投票してしまうのを防ぐ。
    expect(postMessagesOfType('webShellPermissionState').at(-1)).toEqual({
      type: 'webShellPermissionState',
      data: { pending: true, requestId: 'req-b' },
    });
  });

  // 【補足】Webview がアンマウントされる（タブ・ビューを閉じる）とき、拡張ホストへ「承認待ちなし」を通知し、
  // 開いていた差分エディタも閉じる（closeDiff）ことを確認する。
  it('posts pending: false when pending permission diffs are torn down', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([
        {
          id: 'perm-a',
          kind: 'permission',
          requestId: 'req-a',
          title: 'update a.ts',
          options: [],
          preview: { kind: 'key_value', rows: [] },
          toolCall: {
            content: [
              {
                type: 'diff',
                path: '/workspace/a.ts',
                oldText: 'old',
                newText: 'new',
              },
            ],
          },
        },
      ]);
      await Promise.resolve();
    });

    expect(postMessagesOfType('webShellPermissionState').at(-1)).toEqual({
      type: 'webShellPermissionState',
      data: { pending: true, requestId: 'req-a' },
    });

    // Closing the host tab/view unmounts the app. The teardown must tell
    // the extension the pending set is gone; otherwise the vote gate stays
    // open for an approval the user can no longer see.
    //
    // 日本語
    // ホストのタブ／ビューを閉じるとアプリはアンマウントされる。その後始末で、承認待ちが無くなったことを
    // 拡張側に伝えなければならない。さもないと、ユーザーがもう見られない承認に対して投票の受付口が開いたままになる。
    const { container, root } = mounted.splice(mounted.length - 1, 1)[0];
    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
    container.remove();

    expect(postMessagesOfType('webShellPermissionState').at(-1)).toEqual({
      type: 'webShellPermissionState',
      data: { pending: false },
    });
    expect(postMessagesOfType('closeDiff')).toEqual([
      {
        type: 'closeDiff',
        data: { path: '/workspace/a.ts', requestId: 'req-a' },
      },
    ]);
  });

  // 【補足】/auth・/account コマンドと、セッション ID・セッション名の変更を拡張ホストへ転送することを確認する
  // （それぞれ auth / getAccountInfo / webShellSessionChanged / updatePanelTitle）。
  // NODE_ENV を production にスタブし、本番ビルドでの分岐でも動くことを確かめている。
  it('routes auth and session-change host actions to the extension', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const props = await renderApp();

    const onSlashCommand = callback<
      (command: { command: string; input: string }) => boolean | void
    >(props, 'onSlashCommand');
    await act(async () => {
      expect(onSlashCommand({ command: 'auth', input: '' })).toBe(true);
      expect(onSlashCommand({ command: 'account', input: '' })).toBe(true);
    });

    act(() => {
      callback<(sessionId: string | undefined) => void>(
        props,
        'onSessionIdChange',
      )('session-2');
      callback<(session: { sessionId?: string; sessionName?: string }) => void>(
        props,
        'onSessionInfoChange',
      )({ sessionId: 'session-2', sessionName: 'My Title' });
    });

    expect(postMessagesOfType('auth')).toHaveLength(1);
    expect(postMessagesOfType('getAccountInfo')).toHaveLength(1);
    expect(postMessagesOfType('webShellSessionChanged').at(-1)).toEqual({
      type: 'webShellSessionChanged',
      data: {
        sessionId: 'session-2',
        workspaceCwd: '/workspace',
      },
    });
    expect(postMessagesOfType('updatePanelTitle').at(-1)).toEqual({
      type: 'updatePanelTitle',
      data: { title: 'My Title' },
    });
  });

  // 【補足】接続エラーが続く間、エラー通知（onError）が無限ループせず 1 回だけ行われ、警告表示も 1 つだけになることを確認する。
  it('notifies once when a connection error persists instead of looping', async () => {
    mocks.connectionError.current = 'daemon connection lost';

    // The mirrored effect re-runs under a fresh onError identity on every
    // re-render (like a host passing an inline onError); the value-dedup
    // must still deliver the persistent error exactly once. The mock trips
    // after three notifications instead of hanging if that ever regresses.
    //
    // 日本語
    // 再現用の effect は、再描画のたびに新しい onError の同一性で再実行される（ホストがインラインで onError を渡す状況と同じ）。
    // それでも値による重複排除により、続いているエラーはちょうど 1 回だけ届けられなければならない。
    // もしこれが退行した場合、モックはハングせずに 3 回目の通知を超えた時点で失敗する。
    await renderApp();
    const { container } = mounted[mounted.length - 1];

    expect(mocks.errorNotifications.current).toBe(1);
    const alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toContain('daemon connection lost');
  });

  // 【補足】これは EmbeddedApp ではなく、上で作った WebShellWithProviders モック自体（App.tsx の再現）の正しさを確認するテスト。
  // onError ハンドラーが無いうちはエラーを「通知済み」にせず、後でハンドラーが付いたときに 1 回だけ届けることを確認する。
  it('does not report or stamp an error while no onError handler is attached', async () => {
    mocks.connectionError.current = 'daemon connection lost';
    const { WebShellWithProviders } = await import('@qwen-code/web-shell');
    const WebShell =
      WebShellWithProviders as unknown as ComponentType<CapturedProps>;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ container, root });

    await act(async () => {
      root.render(<WebShell />);
      await Promise.resolve();
    });
    // App.tsx returns before stamping when no handler exists; the mirror must
    // leave the error unreported and unstamped here.
    // （訳）App.tsx はハンドラーが無いときは「通知済み」の記録をする前に return する。再現コードも同様に、
    // ここではエラーを通知も記録もしないままにしなければならない。
    expect(mocks.errorNotifications.current).toBe(0);

    // Because nothing was stamped, a handler attached later still receives
    // the persistent error exactly once.
    // （訳）何も記録していないので、後から付いたハンドラーは続いているエラーをちょうど 1 回受け取る。
    await act(async () => {
      root.render(<WebShell onError={() => {}} />);
      await Promise.resolve();
    });
    expect(mocks.errorNotifications.current).toBe(1);
  });

  // 【補足】履歴から別セッションへ切り替えたまま応答が来ない場合、15 秒（SESSION_SWITCH_TIMEOUT_MS）で
  // 「読み込み中」表示を解除し、タイムアウトのメッセージを出すことを確認する。
  // vi.useFakeTimers() で時計を偽物にし、advanceTimersByTimeAsync で 15 秒を一瞬で進めている。
  // その後、遅れて切り替えが完了（onSessionIdChange）した場合は通常どおり拡張ホストへ通知する。
  it('releases the panel when a session switch times out', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'session-2',
          workspaceCwd: '/workspace',
          displayName: 'Other session',
        },
      ],
    });
    vi.useFakeTimers();
    try {
      await renderApp();
      const { container } = mounted[mounted.length - 1];

      const historyButton = container.querySelector(
        'button[aria-haspopup="dialog"]',
      ) as HTMLButtonElement;
      expect(historyButton).not.toBeNull();
      await act(async () => {
        historyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });

      const row = await vi.waitFor(() => {
        const session = document.querySelector(
          '[data-session-id="session-2"]',
        ) as HTMLElement;
        expect(session).not.toBeNull();
        return session;
      });
      await act(async () => {
        row.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(
        (mocks.embeddedProps.current as CapturedProps).sessionSourceType,
      ).toBeUndefined();

      expect(
        container.querySelector(
          '[role="status"][aria-label="Loading conversation…"]',
        ),
      ).not.toBeNull();

      // A retriable connection failure that never settles must not leave the
      // header loading state active forever.
      // （訳）再試行可能な接続失敗がいつまでも決着しない場合でも、ヘッダーの読み込み中表示を永遠に残してはならない。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });

      expect(
        container.querySelector(
          '[role="status"][aria-label="Loading conversation…"]',
        ),
      ).toBeNull();
      expect(container.textContent).toContain(
        'The conversation switch timed out. Try again.',
      );
      expect(
        (mocks.embeddedProps.current as CapturedProps).sessionSourceType,
      ).toBeUndefined();
      expect((mocks.embeddedProps.current as CapturedProps).sessionId).toBe(
        'session-2',
      );

      await act(async () => {
        callback<(sessionId: string | undefined) => void>(
          mocks.embeddedProps.current as CapturedProps,
          'onSessionIdChange',
        )('session-2');
        await Promise.resolve();
      });
      expect(postMessagesOfType('webShellSessionChanged').at(-1)).toEqual({
        type: 'webShellSessionChanged',
        data: {
          sessionId: 'session-2',
          workspaceCwd: '/workspace',
        },
      });
      expect((mocks.embeddedProps.current as CapturedProps).sessionId).toBe(
        'session-2',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】履歴ダイアログで、作成元（VS Code・ターミナル・ブラウザ・旧形式）を問わずワークスペースの会話を
  // 1 つの一覧にまとめて表示し、作成元の切り替えタブを出さないことを確認する。
  // サブエージェントの子セッション（parentSessionId あり）、スケジュール実行、リアルタイム音声通話のセッションは一覧から除外する。
  // CLI の会話を開いても作成元を上書きしないことも確認する。
  it('lists and opens workspace conversations together without a source switch', async () => {
    sdkMocks.listWorkspaceSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'vscode-1',
          sourceType: 'vscode',
          displayName: 'VS Code chat',
        },
        { sessionId: 'cli-1', displayName: 'Terminal chat' },
        {
          sessionId: 'web-1',
          sourceType: 'default',
          displayName: 'Browser chat',
        },
        { sessionId: 'legacy-1', displayName: 'Pre-upgrade chat' },
        { sessionId: 'child-1', parentSessionId: 'cli-1' },
        { sessionId: 'scheduled-1', sourceType: 'scheduled_task' },
        {
          sessionId: 'live-1',
          sourceType: 'default',
          sourceId: 'realtime_voice:call-1',
        },
      ].map((session) => ({ ...session, workspaceCwd: '/workspace' })),
    });
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(sdkMocks.listWorkspaceSessionsPage).toHaveBeenCalledExactlyOnceWith({
      pageSize: 20,
      cursor: undefined,
      archiveState: 'active',
      view: 'organized',
      group: 'all',
    });
    expect(container.querySelector('[data-session-source]')).toBeNull();
    for (const id of ['vscode-1', 'cli-1', 'web-1', 'legacy-1']) {
      const row = container.querySelector('[data-session-id="' + id + '"]');
      expect(row).not.toBeNull();
      expect(
        row?.querySelectorAll('.qwen-session-row-actions button'),
      ).toHaveLength(2);
    }
    expect(container.querySelector('[data-session-id="child-1"]')).toBeNull();
    expect(container.querySelector('[data-session-id="live-1"]')).toBeNull();
    expect(
      container.querySelector('[data-session-id="scheduled-1"]'),
    ).toBeNull();
    await act(async () => {
      (
        container.querySelector('[data-session-id="cli-1"]') as HTMLElement
      ).click();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    expect(mocks.embeddedProps.current?.sessionId).toBe('cli-1');
    expect(mocks.embeddedProps.current?.sessionSourceType).toBeUndefined();
    await act(async () => {
      callback<(sessionId: string | undefined) => void>(
        mocks.embeddedProps.current as CapturedProps,
        'onSessionIdChange',
      )('cli-1');
    });
    expect(postMessagesOfType('webShellSessionChanged').at(-1)).toEqual({
      type: 'webShellSessionChanged',
      data: { sessionId: 'cli-1', workspaceCwd: '/workspace' },
    });
  });

  // 【補足】ページング（カーソル方式）の挙動を確認する:
  // 1. 1 ページ目が除外対象（子セッション）だけでも「Load more」を表示する
  // 2. 2 ページ目の取得が失敗したらエラーを表示し、カーソル（opaque-page-2）を保持したまま再試行できる
  // 3. 再試行で取得できたら一覧に追加し、truncated（一部読み込めなかった）なら注意文を出し、次ページが無いので「Load more」を消す
  it('loads past a filtered page and retains the cursor after a failed request', async () => {
    sdkMocks.listWorkspaceSessionsPage
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'child-1',
            parentSessionId: 'parent-1',
            workspaceCwd: '/workspace',
          },
        ],
        nextCursor: 'opaque-page-2',
      })
      .mockRejectedValueOnce(new Error('Temporary catalog failure'))
      .mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 'cli-2',
            workspaceCwd: '/workspace',
            displayName: 'Older terminal chat',
          },
        ],
        truncated: true,
      });
    await renderApp();
    const { container } = mounted[mounted.length - 1];
    await act(async () => {
      (
        container.querySelector(
          'button[aria-haspopup="dialog"]',
        ) as HTMLButtonElement
      ).click();
    });
    const loadMore = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Load more',
      );
    expect(loadMore()).toBeDefined();
    expect(container.querySelector('[data-session-id="child-1"]')).toBeNull();
    await act(async () => loadMore()!.click());
    expect(container.textContent).toContain('Temporary catalog failure');
    expect(
      container.querySelector('[data-session-id="session-1"]'),
    ).not.toBeNull();
    expect(loadMore()).toBeDefined();
    await act(async () => loadMore()!.click());
    expect(sdkMocks.listWorkspaceSessionsPage).toHaveBeenLastCalledWith({
      pageSize: 20,
      cursor: 'opaque-page-2',
      archiveState: 'active',
      view: 'organized',
      group: 'all',
    });
    expect(container.querySelector('[data-session-id="cli-2"]')).not.toBeNull();
    expect(container.textContent).toContain(
      'Some conversations could not be loaded.',
    );
    expect(loadMore()).toBeUndefined();
  });
});

// 【補足】VS Code 側の差分エディタ上の「承認／拒否」ボタンなど、拡張ホストから中継される権限の決定
// （webShellPermissionDecision）を、チャット UI の respondToPendingPermission() へ安全に転送するかを検証するテスト群。
// セキュリティ上の要点: メッセージの送信元（MessageEvent.source）が拡張ホスト側の親フレーム（window.parent）であるときだけ受け付け、
// Webview 内の iframe（MCP アプリやプレビュー）から偽の承認を送れないようにする。
describe('web shell permission decision messages', () => {
  // 【補足】チャット UI の命令的 API（shellRef.current）に、テスト用の偽 API を差し込むヘルパー。
  function installShellApi(
    api: Record<string, unknown>,
  ): Record<string, unknown> {
    const props = mocks.embeddedProps.current;
    expect(props).not.toBeNull();
    const shellRef = (props as CapturedProps)['shellRef'] as {
      current: unknown;
    };
    expect(shellRef).toBeTruthy();
    shellRef.current = api;
    return api;
  }

  // 【補足】会話ログ（transcript）に未解決の権限確認ブロックを 1 件流し込み、「承認待ち」状態を作るヘルパー。
  async function setPendingPermission(
    props: CapturedProps,
    requestId = 'req-1',
  ) {
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );
    await act(async () => {
      onTranscriptChange([
        {
          id: 'permission-1',
          kind: 'permission',
          requestId,
          title: 'Edit fixture.txt',
          resolved: false,
          options: [],
          preview: { kind: 'key_value', rows: [] },
          toolCall: {
            content: [
              {
                type: 'diff',
                path: '/workspace/fixture.txt',
                oldText: 'before',
                newText: 'after',
              },
            ],
          },
        },
      ]);
      await Promise.resolve();
    });
  }

  // 【補足】拡張ホストから決定メッセージが届いたことを再現する。source で送信元ウィンドウを指定できる。
  async function dispatchDecision(
    decision: string,
    source: Window | null,
    requestId = 'req-1',
  ) {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'webShellPermissionDecision',
            data: { decision, requestId },
          },
          source,
        }),
      );
      await Promise.resolve();
    });
  }

  // 【補足】正規の送信元（window.parent）からの allow は、requestId 付きでチャット UI へ転送されることを確認する。
  it('forwards host-relayed decisions to the web shell', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(true);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props);

    // Extension-host messages arrive via the webview preload frame, i.e.
    // with this frame's parent as their source.
    // （訳）拡張ホストからのメッセージは Webview のプリロード用フレーム経由で届く。つまり送信元（source）は
    // このフレームの親（window.parent）になる。
    await dispatchDecision('allow', window.parent);

    expect(respondToPendingPermission).toHaveBeenCalledWith('req-1', 'allow');
  });

  // 【補足】Webview 内の iframe から送られた決定は、allow／reject とも無視することを確認する。
  it('ignores decisions posted by a nested iframe window', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(true);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props);

    // MCP apps and artifact previews run in scriptable sandboxed iframes
    // inside this webview; they can postMessage to this window and must
    // not be able to vote on the pending approval, even when they know the
    // active request id. Their source is their own child window, not the
    // preload parent frame.
    //
    // 日本語
    // MCP アプリや成果物（artifact）のプレビューは、この Webview 内のスクリプト実行可能なサンドボックス iframe で動く。
    // それらはこのウィンドウへ postMessage できるが、たとえ有効な requestId を知っていても、承認待ちに投票できてはならない。
    // それらの送信元は自分自身の子ウィンドウであり、プリロード用の親フレームではない。
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    try {
      const childWindow = iframe.contentWindow;
      expect(childWindow).not.toBeNull();
      await dispatchDecision('allow', childWindow as Window);
      await dispatchDecision('reject', childWindow as Window);
    } finally {
      iframe.remove();
    }

    expect(respondToPendingPermission).not.toHaveBeenCalled();
  });

  // 【補足】送信元が null（合成されたイベント）の決定も無視することを確認する。
  it('ignores decisions delivered without a source window', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(true);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props);

    // Fail closed on synthetic deliveries: real host messages always carry
    // the preload frame as their source.
    // （訳）合成された配送は安全側に倒して拒否する（fail closed）。本物のホストからのメッセージには必ず
    // プリロード用フレームが送信元として付いている。
    await dispatchDecision('allow', null);

    expect(respondToPendingPermission).not.toHaveBeenCalled();
  });

  // R3-5: the host-side binding gates the vote on the id the host believes is
  // pending. Only the matching-id path was exercised, so a regression that
  // dropped the comparison would have gone unnoticed.
  //
  // 日本語
  // R3-5: ホスト側の紐付けは、ホストが「承認待ち」と認識している requestId で投票を制限している。
  // これまで ID が一致する経路しか試していなかったので、比較が消える退行があっても気付けなかった。
  // 【補足】「R3-5」などはレビュー指摘の番号と思われる（【推測】）。
  // 【補足】承認待ちの requestId（req-1）と異なる ID（req-stale）の決定は転送しないことを確認する。
  it('ignores a decision bound to a different request id', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(true);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props, 'req-1');

    await dispatchDecision('allow', window.parent, 'req-stale');

    expect(respondToPendingPermission).not.toHaveBeenCalled();
  });

  // R3-6: 'reject' is half the decision vocabulary and had no forwarding
  // witness; the guard admits exactly 'allow' and 'reject'.
  // （訳）R3-6: 'reject' は決定の語彙の半分なのに、転送されることを確かめるテストが無かった。
  // ガードが受け付けるのは 'allow' と 'reject' の 2 つだけ。
  it('forwards a host-relayed reject', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(true);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props);

    await dispatchDecision('reject', window.parent);

    expect(respondToPendingPermission).toHaveBeenCalledWith('req-1', 'reject');
  });

  // 【補足】チャット UI が投票を適用できなかった（false を返した）とき、黙って無視せず通知を表示することを確認する。
  it('surfaces a notice when the shell resolves the vote to false', async () => {
    const props = await renderApp();
    const respondToPendingPermission = vi.fn().mockResolvedValue(false);
    installShellApi({ respondToPendingPermission });
    await setPendingPermission(props);
    const { container } = mounted[mounted.length - 1];

    await dispatchDecision('allow', window.parent);
    await act(async () => {
      await Promise.resolve();
    });

    expect(respondToPendingPermission).toHaveBeenCalledWith('req-1', 'allow');
    // A resolved `false` must not die silently: it covers both the benign
    // race (the approval was resolved elsewhere one tick earlier) and hung
    // votes (e.g. while catching up after a session switch). Notify the
    // user without the hard-error state reset of `handleShellError`.
    //
    // 日本語
    // false で解決された場合も黙って消えてはならない。これは無害な競合（承認が 1 tick 前に別の場所で解決された）と、
    // 投票が宙に浮いた場合（例: セッション切り替え後の追いつき処理中）の両方を含む。
    // `handleShellError` のような重大エラー時の状態リセットはせずに、ユーザーへ通知だけする。
    expect(container.textContent).toContain(
      'The approval decision could not be applied.',
    );
  });
});

// 【補足】ユーザーが承認・拒否をせずに VS Code の差分タブを閉じた（permissionDiffClosed）ときの扱いを検証するテスト群。
// hostOwnsEditDiffPreview は「編集内容のプレビューを VS Code の差分エディタ（ホスト）側が担当しているか」を
// チャット UI に伝えるフラグ。true の間はチャット UI 側の差分表示を抑止し、false になるとチャット UI 内に差分を表示する。
describe('EmbeddedApp permission diff dismissal', () => {
  const permissionBlock = {
    id: 'perm-write',
    kind: 'permission',
    requestId: 'req-write',
    title: 'Write new.ts',
    options: [],
    preview: { kind: 'key_value', rows: [] },
    toolCall: {
      content: [
        {
          type: 'diff',
          path: '/workspace/new.ts',
          oldText: 'old',
          newText: 'new',
        },
      ],
    },
  };

  // 【補足】チャット UI が最後に受け取った props を返す（state 変更後の再描画で props が新しくなるため）。
  function latestProps(): CapturedProps {
    const props = mocks.embeddedProps.current;
    expect(props).not.toBeNull();
    return props as CapturedProps;
  }

  // 【補足】拡張ホストから「差分タブが閉じられた」通知が届いたことを再現する（既定の送信元は正規の window.parent）。
  async function dismiss(
    requestId: string,
    source: Window | null = window.parent,
  ): Promise<void> {
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'permissionDiffClosed', data: { requestId } },
          source,
        }),
      );
      await Promise.resolve();
    });
  }

  // 【補足】差分タブを投票せずに閉じたら、プレビューの担当をチャット UI に戻し（false）、
  // 同じ要求について差分タブを再度開かないことを確認する。
  it('hands the edit preview back when the user closes the diff unvoted', async () => {
    const props = await renderApp();
    expect(props['hostOwnsEditDiffPreview']).toBe(true);
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    expect(postMessagesOfType('openDiff')).toHaveLength(1);

    await dismiss('req-write');

    // The row unlocks and the web shell renders the diff inline, so the user
    // can still see what they are approving (#10557).
    // （訳）行のロックが外れ、チャット UI が差分をインラインで表示するので、ユーザーは何を承認しようとしているかを引き続き確認できる（#10557）。
    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(false);

    // ...and the host does not reopen the tab the user just closed.
    // （訳）……そして、ユーザーが閉じたばかりのタブをホストが再び開くことはない。
    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    expect(postMessagesOfType('openDiff')).toHaveLength(1);
  });

  // 【補足】次の別の権限要求が来たら、再びホスト側が差分タブを開いてプレビューを担当する（true に戻る）ことを確認する。
  it('takes the preview back for the next permission request', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    await dismiss('req-write');
    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(false);

    await act(async () => {
      onTranscriptChange([
        {
          ...permissionBlock,
          id: 'perm-second',
          requestId: 'req-second',
          toolCall: {
            content: [
              {
                type: 'diff',
                path: '/workspace/other.ts',
                oldText: 'x',
                newText: 'y',
              },
            ],
          },
        },
      ]);
      await Promise.resolve();
    });

    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(true);
    const opened = postMessagesOfType('openDiff');
    expect(opened).toHaveLength(2);
    expect((opened[1]?.data as { requestId?: string })?.requestId).toBe(
      'req-second',
    );
  });

  // R5-3/R5-4: the teardown half of the recovery path the Risk & Scope section
  // rests on. `closeOpenPermissionDiffs` hands the preview back and forgets the
  // dismissed id, and the dismissal handler drops the request from the
  // open-diff map — reverting any of the three lines left every test green.
  //
  // 日本語
  // R5-3/R5-4: 「Risk & Scope」節が前提にしている復旧経路のうち、後始末（teardown）の側。
  // `closeOpenPermissionDiffs` はプレビューの担当を戻して閉じた ID を忘れ、閉じたときのハンドラーは
  // 開いている差分の対応表（open-diff map）からその要求を取り除く。これら 3 行のどれを元に戻しても、以前はテストがすべて通ってしまっていた。
  // 【補足】自動承認モード（yolo）に切り替わって承認待ちが全て片付けられると、プレビュー担当がホストに戻り、
  // ユーザーが既に閉じたタブを二重に閉じず、同じ要求が後で再び差分タブを持てることを確認する。
  it('returns preview ownership to the host when the pending diffs are torn down', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    expect(postMessagesOfType('openDiff')).toHaveLength(1);

    await dismiss('req-write');
    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(false);

    // Moving to an automatic approval mode tears every pending diff down.
    // （訳）自動承認モードに移ると、承認待ちの差分はすべて片付けられる。
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'modeChanged', data: { modeId: 'yolo' } },
        }),
      );
      await Promise.resolve();
    });

    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(true);
    // The tab the user already closed is not closed a second time: the
    // dismissal dropped it from the open-diff map, so the teardown loop has
    // nothing left to post for that request.
    // （訳）ユーザーが既に閉じたタブを二度閉じることはない。閉じたときに open-diff map から外しているので、
    // 後始末のループにはその要求について送るものが残っていない。
    expect(postMessagesOfType('closeDiff')).toEqual([]);

    // With the dismissed id forgotten, the same request can own a native diff
    // again once the mode allows approvals.
    // （訳）閉じた ID を忘れているので、モードが承認を求める状態に戻れば、同じ要求が再びネイティブの差分タブを持てる。
    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    expect(postMessagesOfType('openDiff')).toHaveLength(2);
  });

  // 【補足】iframe や送信元 null からの「閉じた」通知は無視し、プレビュー担当を変えないことを確認する。
  it('ignores a dismissal posted by a nested iframe window', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });

    // MCP apps and artifact previews run in scriptable sandboxed iframes inside
    // this webview. Handing the edit preview back is not a vote, but it is a
    // state flip they must not be able to trigger.
    // （訳）MCP アプリや成果物のプレビューは、この Webview 内のスクリプト実行可能なサンドボックス iframe で動く。
    // 編集プレビューの担当を戻すことは投票ではないが、それらに起こさせてはならない状態の切り替えである。
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    try {
      await dismiss('req-write', iframe.contentWindow);
      await dismiss('req-write', null);
    } finally {
      iframe.remove();
    }

    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(true);
  });

  // 【補足】承認待ちではない requestId の「閉じた」通知は無視することを確認する。
  it('ignores a dismissal for a request that is not the pending one', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permissionBlock]);
      await Promise.resolve();
    });
    await dismiss('req-stale');

    expect(latestProps()['hostOwnsEditDiffPreview']).toBe(true);
  });
});

// 【補足】差分タブの開閉を requestId 単位で正しく紐付けているかを検証するテスト群。
describe('EmbeddedApp permission diff request-id wiring', () => {
  // 【補足】指定した requestId とパスを持つ、未解決の権限確認ブロックを作るヘルパー。
  function permission(requestId: string, path: string) {
    return {
      id: `block-${requestId}`,
      kind: 'permission',
      requestId,
      title: `Edit ${path}`,
      resolved: false,
      options: [],
      preview: { kind: 'key_value', rows: [] },
      toolCall: {
        content: [{ type: 'diff', path, oldText: 'before', newText: 'after' }],
      },
    };
  }

  // R3-16: the host used to open a native diff for every pending permission.
  // Only the first one gets a tab now, and nothing asserted the count.
  // （訳）R3-16: 以前はホストが承認待ちの権限ごとにネイティブの差分タブを開いていた。今は最初の 1 件だけがタブを持つが、
  // その件数を検証するテストが無かった。
  it('opens a native diff only for the first pending permission', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([
        permission('req-a', '/workspace/a.txt'),
        permission('req-b', '/workspace/b.txt'),
      ]);
      await Promise.resolve();
    });

    const opened = postMessagesOfType('openDiff');
    expect(opened).toHaveLength(1);
    expect((opened[0]?.data as { requestId?: string })?.requestId).toBe(
      'req-a',
    );
  });

  // R3-13: the host file-open hand-off had zero coverage in either package.
  // It is what makes a workspace file open in a real VS Code editor instead of
  // the web shell's own attachment panel.
  //
  // 日本語
  // R3-13: ホストにファイルを開かせる受け渡しは、どちらのパッケージでもテストされていなかった。
  // これがあるおかげで、ワークスペースのファイルがチャット UI 独自の添付パネルではなく、本物の VS Code エディタで開かれる。
  // 【補足】チャット UI からのファイルを開く要求を openFile メッセージとして拡張ホストへ送ることを確認する。
  it('routes a workspace file open to the extension host', async () => {
    const props = await renderApp();
    const onWorkspaceFileOpen = callback<(path: string) => void>(
      props,
      'onWorkspaceFileOpen',
    );

    await act(async () => {
      onWorkspaceFileOpen('src/app.ts');
      await Promise.resolve();
    });

    expect(postMessagesOfType('openFile')).toEqual([
      { type: 'openFile', data: { path: 'src/app.ts' } },
    ]);
  });

  // R3-4: the cleanup loop closes by (path, requestId) rather than by path, so
  // a resolved approval cannot close a diff another request owns.
  // （訳）R3-4: 後始末のループはパスだけでなく (パス, requestId) の組で閉じる。そのため、解決済みの承認が
  // 別の要求が持つ差分を閉じてしまうことはない。
  // 【補足】要求が解決（resolved: true）されたら、その requestId 付きで closeDiff を送ることを確認する。
  it('closes the diff scoped to the request that no longer needs it', async () => {
    const props = await renderApp();
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );

    await act(async () => {
      onTranscriptChange([permission('req-a', '/workspace/a.txt')]);
      await Promise.resolve();
    });
    expect(postMessagesOfType('openDiff')).toHaveLength(1);

    await act(async () => {
      onTranscriptChange([
        { ...permission('req-a', '/workspace/a.txt'), resolved: true },
      ]);
      await Promise.resolve();
    });

    const closed = postMessagesOfType('closeDiff');
    expect(closed).toHaveLength(1);
    expect(closed[0]).toEqual({
      type: 'closeDiff',
      data: { path: '/workspace/a.txt', requestId: 'req-a' },
    });
  });
});

// 【補足】過去のユーザーメッセージを編集して再送信する機能（edit → rewind）を検証するテスト群。
// 仕組み:
// 1. チャット UI が onUserMessageEditRequest(何番目のユーザーメッセージか, 本文) を呼び、編集モードに入る
// 2. 送信時に prepareSubmit() が呼ばれ、デーモンから巻き戻し用スナップショット一覧（getRewindSnapshots）を取得する
// 3. 編集対象のターンに対応するスナップショットへ rewindSession() で巻き戻す（その後の会話は破棄される）
// 4. デーモンが session.rewound イベントで会話ログを切り詰めたのを確認してから、編集後の本文を新しいプロンプトとして送る
// エラー時は「一時的な失敗なら編集モードを保って再試行可能」「恒久的な拒否なら編集モードを解除」と使い分ける。
describe('EmbeddedApp message edit rewind', () => {
  interface PrepareSubmission {
    sessionId?: string;
    prompt: string;
    inputAnnotations: unknown[];
    source?: 'mcp-app';
  }

  // 【補足】指定したターン番号のスナップショットのテストデータを作る。
  function snapshot(turnIndex: number): RewindSnapshotStub {
    return {
      promptId: `prompt-${turnIndex}`,
      daemonPromptId: `daemon-${turnIndex}`,
      turnIndex,
      timestamp: '2026-09-06T00:00:00.000Z',
      diffStats: { filesChanged: 0, insertions: 0, deletions: 0 },
    };
  }

  // 【補足】指定した順番のユーザーメッセージについて編集を開始し、その後の最新の prepareSubmit を返すヘルパー。
  async function startEditing(
    props: CapturedProps,
    turnIndex: number,
  ): Promise<(submission: PrepareSubmission) => Promise<unknown>> {
    const onEdit = callback<(turnIndex: number, content: string) => boolean>(
      props,
      'onUserMessageEditRequest',
    );
    await act(async () => {
      onEdit(turnIndex, 'original text');
      await Promise.resolve();
    });
    const latest = mocks.embeddedProps.current;
    expect(latest).not.toBeNull();
    return callback<(submission: PrepareSubmission) => Promise<unknown>>(
      latest as CapturedProps,
      'prepareSubmit',
    );
  }

  beforeEach(() => {
    // 【補足】既定ではスナップショット無し・巻き戻し成功とする。
    sdkMocks.getRewindSnapshots.mockResolvedValue({ snapshots: [] });
    sdkMocks.rewindSession.mockResolvedValue({});
  });

  // 【補足】会話ログのユーザーメッセージブロックを作る。promptId は id の番号から "daemon-<番号>" を作り、snapshot() と対応させる。
  function userBlock(id: string, text: string): Record<string, unknown> {
    return { id, kind: 'user', text, promptId: `daemon-${id.slice(1)}` };
  }

  // 【補足】会話ログ（ブロックの配列）をチャット UI から EmbeddedApp に通知したことを再現するヘルパー。
  async function deliverTranscript(
    props: CapturedProps,
    blocks: Array<Record<string, unknown>>,
  ): Promise<void> {
    const onTranscriptChange = callback<(blocks: unknown[]) => void>(
      props,
      'onTranscriptChange',
    );
    await act(async () => {
      onTranscriptChange(blocks);
      await Promise.resolve();
    });
  }

  // Mirrors the shell's `prepareSubmitRef.current = prepareSubmit`: a real send
  // invokes the latest closure, so assertions must not reuse one captured
  // before the state change they are checking.
  //
  // 日本語
  // チャット UI の `prepareSubmitRef.current = prepareSubmit` を再現している: 実際の送信は常に最新のクロージャを呼ぶので、
  // 検証したい state 変更より前に取得したクロージャを使い回してはならない。
  // 【補足】この関数は「次の送信が巻き戻しを伴わない普通のプロンプトとして扱われる（prepareSubmit が undefined を返し、
  // SDK の巻き戻し API を呼ばない）」ことを確認する。
  async function expectNextSubmitIsOrdinary(
    sessionId = 'session-1',
  ): Promise<void> {
    sdkMocks.getRewindSnapshots.mockClear();
    sdkMocks.rewindSession.mockClear();
    const nextSubmit = callback<
      (submission: PrepareSubmission) => Promise<unknown>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
    await act(async () => {
      await expect(
        nextSubmit({
          sessionId,
          prompt: 'unrelated',
          inputAnnotations: [],
        }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.getRewindSnapshots).not.toHaveBeenCalled();
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();
  }

  // The daemon-backed edit/rewind shipped with the cutover but nothing ever
  // exercised it: getRewindSnapshots and rewindSession appeared in this file
  // only as mock stubs (#9911).
  // （訳）デーモンを使った編集・巻き戻しは移行（cutover）と同時に出荷されたが、実際に動かすテストが無かった。
  // getRewindSnapshots と rewindSession はこのファイルにモックのスタブとしてしか登場していなかった（#9911）。
  // 【補足】上の #9911 のコメントは巻き戻しテスト群全体の経緯で、直下のこのテストは MCP アプリ由来の送信に関するもの（【推測】後からテストが挿入された）。
  // 編集モード中に MCP アプリ（source: 'mcp-app'）からメッセージが送られても、それは巻き戻しをせず素通しし、
  // 編集モードを消費しないことを確認する。その後ユーザーが入力欄から送信したときに、初めてアクティブファイル参照の前置と巻き戻しが行われる。
  it('keeps a pending composer edit intact when preparing an MCP App message', async () => {
    const props = await renderApp();
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'activeEditorChanged',
            data: {
              fileName: 'editor.ts',
              filePath: '/workspace/editor.ts',
              selection: { startLine: 3, endLine: 5 },
            },
          },
        }),
      );
    });
    await deliverTranscript(props, [userBlock('u3', 'original text')]);
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, []);
    });
    sdkMocks.getRewindSnapshots.mockResolvedValue({ snapshots: [snapshot(3)] });
    const prepareSubmit = await startEditing(props, 0);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'Analyze selected failures',
          inputAnnotations: [],
          source: 'mcp-app',
        }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.getRewindSnapshots).not.toHaveBeenCalled();
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();

    const prepareComposer = callback<
      (submission: PrepareSubmission) => Promise<unknown>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
    await act(async () => {
      await expect(
        prepareComposer({
          sessionId: 'session-1',
          prompt: 'Edited composer message',
          inputAnnotations: [],
        }),
      ).resolves.toEqual({
        prompt: '@editor.ts (selected lines 3-5) Edited composer message',
        inputAnnotations: [
          expect.objectContaining({
            type: 'reference',
            reference: expect.objectContaining({
              id: 'vscode-active-file:/workspace/editor.ts',
              value: '/workspace/editor.ts',
            }),
          }),
        ],
      });
    });
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-3',
      { rewindFiles: false },
    );
  });

  // 【補足】編集対象のターンに対応するスナップショット（prompt-3）へ巻き戻し、最新のスナップショット（5）は使わないこと、
  // また巻き戻しに clientId を付けないことを確認する。rewindFiles: false は「ファイルの変更は戻さず会話だけ戻す」指定。
  it('rewinds to the snapshot for the edited turn, not the newest one', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [
      userBlock('u2', 'earlier'),
      userBlock('u3', 'original text'),
    ]);
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, [userBlock('u2', 'earlier')]);
    });
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(2), snapshot(5), snapshot(3)],
    });
    const prepareSubmit = await startEditing(props, 1);

    await act(async () => {
      await prepareSubmit({
        sessionId: 'session-1',
        prompt: 'edited text',
        inputAnnotations: [],
      });
    });

    expect(sdkMocks.getRewindSnapshots).toHaveBeenCalledWith('session-1');
    // Visible turn 1 maps to raw snapshot 3, not the newer snapshot 5.
    // （訳）画面上の 1 番目（0 始まり）のターンは生のスナップショット 3 に対応し、より新しいスナップショット 5 ではない。
    // 【補足】対応付けはユーザーブロックの promptId（daemon-3）とスナップショットの daemonPromptId の一致で行われる。
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-3',
      expect.objectContaining({ rewindFiles: false }),
    );
    // The rewind must be unattributed: the daemon only accepts the client id
    // it registered for the session at create/load (`client_<uuid>`), which a
    // raw DaemonClient never learns — the host's own `vscode-<uuid>` is not
    // registered, and passing it makes the daemon reject the rewind with 400
    // `invalid_client_id`, surfacing as the localized "Failed to edit the
    // message" toast on every edit attempt.
    //
    // 日本語
    // 巻き戻しは送信元クライアントを指定せずに行わなければならない。デーモンが受け付けるのは、セッションの作成・読み込み時に
    // 登録したクライアント ID（`client_<uuid>`）だけであり、素の DaemonClient はそれを知る手段が無い。ホスト独自の
    // `vscode-<uuid>` は登録されていないので、それを渡すとデーモンは 400 `invalid_client_id` で巻き戻しを拒否し、
    // 編集するたびにローカライズされた「メッセージの編集に失敗しました」というトーストが出てしまう。
    expect(sdkMocks.rewindSession.mock.lastCall?.[2]).not.toHaveProperty(
      'clientId',
    );
  });

  // 【補足】存在しない順番（5 番目。ユーザーメッセージは 2 件しかない）の編集要求は false を返して拒否し、
  // 入力欄（composer）を書き換えず、編集モードにも入らないことを確認する。
  it('refuses a stale edit ordinal without touching the composer or arming rewind', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [
      userBlock('u0', 'first'),
      userBlock('u1', 'second'),
    ]);
    const composer = { clear: vi.fn(), setText: vi.fn(), focus: vi.fn() };
    (props.composerRef as { current: typeof composer | null }).current =
      composer;
    const onEdit = callback<(turnIndex: number, content: string) => boolean>(
      props,
      'onUserMessageEditRequest',
    );
    await act(async () => {
      expect(onEdit(5, 'stale target')).toBe(false);
    });
    expect(composer.clear).not.toHaveBeenCalled();
    expect(composer.setText).not.toHaveBeenCalled();
    expect(composer.focus).not.toHaveBeenCalled();
    await expectNextSubmitIsOrdinary();
  });

  // 【補足】旧形式のスナップショット（daemonPromptId が無い）しか無い場合は、巻き戻しせずに理由を説明するエラーを投げることを確認する。
  it('explains a legacy checkpoint with no daemon identity before refusing the edit', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u0', 'original text')]);
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [{ promptId: 'legacy-prompt', turnIndex: 0 }],
    });
    const prepareSubmit = await startEditing(props, 0);
    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).rejects.toThrow('This checkpoint has no prompt identity to rewind to.');
    });
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();
  });

  // 【補足】編集対象のターン（7 番目）に対応するスナップショットが無い場合は、別のターンへ巻き戻さず拒否することを確認する。
  it('refuses the edit when the turn no longer has a snapshot', async () => {
    const props = await renderApp();
    await deliverTranscript(
      props,
      Array.from({ length: 8 }, (_, index) =>
        userBlock(`u${index}`, `turn ${index}`),
      ),
    );
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(2)],
    });
    const prepareSubmit = await startEditing(props, 7);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).rejects.toThrow('The original message can no longer be edited.');
    });

    // The rejection is what the web shell now surfaces to the user; rewinding
    // to some other turn would silently discard different work.
    // （訳）この拒否が、いまチャット UI がユーザーに表示するもの。別のターンへ巻き戻すと、無関係な作業を黙って捨ててしまう。
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();
  });

  // 【補足】会話の途中で注入されたメッセージ（mid_turn_message_injected）はチャット UI ではユーザー行として数えられない。
  // その数え方に合わせて、編集対象の順番を正しくユーザーブロックへ対応付けることを確認する。
  it('edits the turn the web shell numbered, skipping an injected row', async () => {
    const props = await renderApp();
    const injectedRow = {
      id: 'n1',
      kind: 'user',
      text: 'injected note',
      promptId: 'daemon-1',
      meta: { source: 'mid_turn_message_injected' },
    };
    await deliverTranscript(props, [
      userBlock('u0', 'first'),
      injectedRow,
      userBlock('u1', 'original text'),
    ]);
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(1)],
    });
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, [userBlock('u0', 'first'), injectedRow]);
    });
    // The web shell numbers only `role === 'user'` rows and the injected row
    // renders as `role: 'system'`, so ordinal 1 is u1, not n1.
    // （訳）チャット UI は `role === 'user'` の行だけに番号を振り、注入された行は `role: 'system'` として描画される。
    // そのため順番 1 は u1 であり、n1 ではない。
    const prepareSubmit = await startEditing(props, 1);

    await act(async () => {
      await prepareSubmit({
        sessionId: 'session-1',
        prompt: 'edited text',
        inputAnnotations: [],
      });
    });

    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-1',
      expect.objectContaining({ rewindFiles: false }),
    );
  });

  // The clear has to happen before the branch can throw, not after the
  // snapshot fetch: with no session there is no rewind to retry, so a refused
  // send must leave edit mode instead of re-entering the branch every time.
  //
  // 日本語
  // 編集モードの解除は、スナップショット取得の後ではなく、分岐内で例外が出る前に行わなければならない。
  // セッションが無ければ再試行すべき巻き戻しも無いので、拒否された送信は毎回この分岐に再突入するのではなく、編集モードを抜けるべき。
  // 【補足】セッションがまだ無い状態で編集送信したらエラーにし、次の送信は普通のプロンプトとして扱うことを確認する。
  it('leaves edit mode when the submission has no session to rewind', async () => {
    const initialSessionId = document.body.dataset.qwenSessionId;
    delete document.body.dataset.qwenSessionId;
    try {
      const props = await renderApp();
      await deliverTranscript(props, [userBlock('u0', 'original text')]);
      const prepareSubmit = await startEditing(props, 0);

      await act(async () => {
        await expect(
          prepareSubmit({ prompt: 'edited text', inputAnnotations: [] }),
        ).rejects.toThrow(
          'The message cannot be edited before the session is ready.',
        );
      });
      expect(sdkMocks.getRewindSnapshots).not.toHaveBeenCalled();

      await expectNextSubmitIsOrdinary('session-1');
    } finally {
      document.body.dataset.qwenSessionId = initialSessionId;
    }
  });

  // 【補足】編集が拒否された（スナップショットが無い）後は編集モードを抜け、次の送信が巻き戻し処理に引っかからないことを確認する。
  it('leaves edit mode after a refused edit so the next send is not stuck', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u0', 'original text')]);
    const prepareSubmit = await startEditing(props, 0);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).rejects.toThrow('The original message can no longer be edited.');
    });
    expect(sdkMocks.getRewindSnapshots).toHaveBeenCalledOnce();
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();

    sdkMocks.getRewindSnapshots.mockClear();
    const nextSubmit = callback<
      (submission: PrepareSubmission) => Promise<unknown>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
    await act(async () => {
      await expect(
        nextSubmit({
          sessionId: 'session-1',
          prompt: 'unrelated',
          inputAnnotations: [],
        }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.getRewindSnapshots).not.toHaveBeenCalled();
    expect(sdkMocks.rewindSession).not.toHaveBeenCalled();
  });

  // The localized toast says "Please try again", so a transient daemon failure
  // must leave the edit armed: a retry that skipped the rewind would append
  // the edited text as a new turn instead of replacing the original.
  //
  // 日本語
  // ローカライズされたトーストは「もう一度お試しください」と表示するので、デーモンの一時的な失敗では編集モードを維持しなければならない。
  // 巻き戻しを飛ばして再試行すると、元のメッセージを置き換えずに、編集後の本文が新しいターンとして追加されてしまう。
  // 【補足】HTTP 503（一時的なサーバー障害）でスナップショット取得に失敗したら編集モードを維持し、再試行で巻き戻すことを確認する。
  it('re-arms the edit after a transient snapshot failure so the retry rewinds', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u3', 'original text')]);
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, []);
    });
    sdkMocks.getRewindSnapshots.mockRejectedValueOnce(
      new sdkMocks.DaemonHttpError(503),
    );
    const prepareSubmit = await startEditing(props, 0);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).rejects.toThrow('Failed to edit the message. Please try again.');
    });

    sdkMocks.getRewindSnapshots.mockClear();
    sdkMocks.rewindSession.mockClear();
    sdkMocks.getRewindSnapshots.mockResolvedValue({ snapshots: [snapshot(3)] });
    // The shell always invokes the latest closure, so the retry has to come
    // from the re-rendered props, not the one captured before the failure.
    // （訳）チャット UI は常に最新のクロージャを呼ぶので、再試行は失敗前に取得したものではなく、再描画後の props から取る必要がある。
    const retry = callback<(submission: PrepareSubmission) => Promise<unknown>>(
      mocks.embeddedProps.current as CapturedProps,
      'prepareSubmit',
    );
    await act(async () => {
      await expect(
        retry({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).resolves.toBeUndefined();
    });

    expect(sdkMocks.getRewindSnapshots).toHaveBeenCalledWith('session-1');
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-3',
      expect.objectContaining({ rewindFiles: false }),
    );
  });

  // The 400 `invalid_client_id` documented above is a permanent refusal: if it
  // re-armed the edit, every later send would retry a rewind that can never
  // succeed — the wedged composer this change exists to remove.
  //
  // 日本語
  // 上で説明した 400 `invalid_client_id` は恒久的な拒否である。もしこれで編集モードを再び有効にすると、以後の送信はすべて
  // 決して成功しない巻き戻しを再試行することになる。それこそが、この変更で取り除こうとしている「入力欄が詰まる」状態である。
  // 【補足】巻き戻しが HTTP 400 で拒否されたら編集モードを解除し、次の送信を普通のプロンプトとして扱うことを確認する。
  it('keeps edit mode cleared when the rewind is refused permanently', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u3', 'original text')]);
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(3)],
    });
    sdkMocks.rewindSession.mockRejectedValueOnce(
      new sdkMocks.DaemonHttpError(400),
    );
    const prepareSubmit = await startEditing(props, 0);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).rejects.toThrow('Failed to edit the message. Please try again.');
    });

    await expectNextSubmitIsOrdinary();
  });

  // A failure that lands after the user switched sessions must not re-arm the
  // edit: the retry would rewind the session they are now looking at back to a
  // turn index that belongs to the one they left.
  //
  // 日本語
  // ユーザーがセッションを切り替えた後に届いた失敗では、編集モードを再び有効にしてはならない。
  // 再試行すると、いま見ているセッションを、離れた方のセッションのターン番号まで巻き戻してしまう。
  // 【補足】スナップショット取得中にセッションを切り替え、その後取得が失敗した場合、編集モードを復活させないことを確認する。
  // Promise の reject 関数を外に取り出して、失敗のタイミングをテストが制御している。
  it('does not re-arm the edit when the session switched during the failed fetch', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u3', 'original text')]);
    let rejectSnapshots!: (error: unknown) => void;
    sdkMocks.getRewindSnapshots.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSnapshots = reject;
        }),
    );
    const prepareSubmit = await startEditing(props, 0);
    let submission!: Promise<unknown>;
    await act(async () => {
      submission = prepareSubmit({
        sessionId: 'session-1',
        prompt: 'edited text',
        inputAnnotations: [],
      });
    });

    await act(async () => {
      callback<(sessionId: string | undefined) => void>(
        props,
        'onSessionIdChange',
      )('session-2');
      await Promise.resolve();
    });

    await act(async () => {
      rejectSnapshots(new Error('network down'));
      await expect(submission).rejects.toThrow(
        'Failed to edit the message. Please try again.',
      );
    });

    await expectNextSubmitIsOrdinary('session-2');
  });

  // The other half of the invariant: a successful edit must not leave the next
  // send inside the branch, or every later prompt would rewind the session.
  // （訳）不変条件のもう半分: 編集が成功した後、次の送信を巻き戻しの分岐に残してはならない。
  // さもないと以後のプロンプトすべてがセッションを巻き戻してしまう。
  // 【補足】編集送信が成功した後の送信は、普通のプロンプトとして扱われる（巻き戻しをしない）ことを確認する。
  it('treats the send after a successful edit as an ordinary prompt', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u0', 'original text')]);
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, []);
    });
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(0)],
    });
    const prepareSubmit = await startEditing(props, 0);

    await act(async () => {
      await expect(
        prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-0',
      expect.objectContaining({ rewindFiles: false }),
    );

    await expectNextSubmitIsOrdinary();
  });

  // 【補足】スナップショット取得中にユーザーが別セッションへ移動しても、巻き戻しは送信時点のセッション（session-1）に対して行うことを確認する。
  it('rewinds the session captured before the snapshot fetch, not the one navigated to', async () => {
    const props = await renderApp();
    await deliverTranscript(props, [userBlock('u3', 'original text')]);
    sdkMocks.rewindSession.mockImplementation(async () => {
      await deliverTranscript(props, []);
    });

    // Hold the snapshot fetch open so the session can switch while it is in
    // flight.
    // （訳）スナップショットの取得を保留したままにして、取得中にセッションを切り替えられるようにする。
    let resolveSnapshots!: (value: { snapshots: RewindSnapshotStub[] }) => void;
    sdkMocks.getRewindSnapshots.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSnapshots = resolve;
        }),
    );

    const prepareSubmit = await startEditing(props, 0);
    let submission!: Promise<unknown>;
    await act(async () => {
      submission = prepareSubmit({
        sessionId: 'session-1',
        prompt: 'edited text',
        inputAnnotations: [],
      });
    });

    // The user navigates to another session before the fetch resolves; the
    // rewind must still target the session the submission was captured for.
    // （訳）取得が完了する前にユーザーが別のセッションへ移動する。それでも巻き戻しは、送信時に記録したセッションを対象にしなければならない。
    await act(async () => {
      callback<(sessionId: string | undefined) => void>(
        props,
        'onSessionIdChange',
      )('session-2');
      await Promise.resolve();
    });

    await act(async () => {
      resolveSnapshots({ snapshots: [snapshot(2), snapshot(3), snapshot(5)] });
      await submission;
    });

    expect(sdkMocks.getRewindSnapshots).toHaveBeenCalledWith('session-1');
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'prompt-3',
      expect.objectContaining({ rewindFiles: false }),
    );
  });

  // The daemon delivers `session.rewound` on the session stream after the
  // rewind HTTP response resolves. Returning from prepareSubmit before the
  // event lands lets the web shell add its optimistic user message, and the
  // late truncation then wipes that message from the view while the turn
  // itself proceeds correctly — the message only reappears after a reload.
  //
  // 日本語
  // デーモンは、巻き戻しの HTTP 応答が返った後で、セッションのストリーム上に `session.rewound` イベントを送る。
  // そのイベントが届く前に prepareSubmit から戻ると、チャット UI は楽観的に（optimistic に）ユーザーメッセージを追加し、
  // 遅れて届いた切り詰めがそのメッセージを画面から消してしまう。ターン自体は正しく進むが、メッセージは再読み込みするまで表示されない。
  // 【補足】巻き戻し API の呼び出し後も、会話ログが対象ターンまで切り詰められる（session.rewound が反映される）までは
  // prepareSubmit を完了させないことを確認する。settled フラグで Promise がまだ解決していないことを見ている。
  it('holds the submit until the rewind lands in the transcript', async () => {
    const props = await renderApp();
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(3)],
    });
    await deliverTranscript(props, [
      userBlock('u0', 'first'),
      userBlock('u1', 'second'),
      userBlock('u2', 'third'),
      userBlock('u3', 'original text'),
    ]);
    const prepareSubmit = await startEditing(props, 3);

    let settled = false;
    let submission!: Promise<void>;
    await act(async () => {
      submission = prepareSubmit({
        sessionId: 'session-1',
        prompt: 'edited text',
        inputAnnotations: [],
      }).then(() => {
        settled = true;
      });
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sdkMocks.rewindSession).toHaveBeenCalledOnce();
    expect(settled).toBe(false);

    // The `session.rewound` event truncates the transcript to the target turn.
    // （訳）`session.rewound` イベントにより、会話ログが対象のターンまで切り詰められる。
    await act(async () => {
      await deliverTranscript(props, [
        userBlock('u0', 'first'),
        userBlock('u1', 'second'),
        userBlock('u2', 'third'),
      ]);
      await submission;
    });
    expect(settled).toBe(true);
  });

  // 【補足】巻き戻しが会話ログに反映されないまま 2 秒（REWIND_APPLIED_TIMEOUT_MS）を過ぎたら、
  // 送信を中止してエラーにすることを確認する。偽タイマーで 2.1 秒進めている。
  it('aborts the submit when the rewind does not land in the transcript', async () => {
    const props = await renderApp();
    sdkMocks.getRewindSnapshots.mockResolvedValue({
      snapshots: [snapshot(3)],
    });
    await deliverTranscript(props, [
      userBlock('u0', 'first'),
      userBlock('u1', 'second'),
      userBlock('u2', 'third'),
      userBlock('u3', 'original text'),
    ]);
    const prepareSubmit = await startEditing(props, 3);

    vi.useFakeTimers();
    try {
      let rejection: unknown;
      let submission!: Promise<unknown>;
      await act(async () => {
        submission = prepareSubmit({
          sessionId: 'session-1',
          prompt: 'edited text',
          inputAnnotations: [],
        }).catch((error) => {
          rejection = error;
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2100);
        await submission;
      });
      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).message).toContain(
        'Could not confirm the rewind.',
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

// 【補足】巻き戻しの事前処理（スナップショット取得・巻き戻し API）が失敗したとき、ユーザー向けのローカライズ済みメッセージで
// エラーを投げ直し、HTTP ステータスの無い失敗（ネットワークの一時的な不調）では再試行できることを検証する。
describe('EmbeddedApp rewind preflight localization', () => {
  // 【補足】スナップショット取得の失敗をローカライズ済みメッセージに変換し、再試行で巻き戻しが成功することを確認する。
  it('rethrows a localized error when getRewindSnapshots rejects', async () => {
    await renderApp();
    const props = mocks.embeddedProps.current as CapturedProps;
    await act(async () => {
      callback<(blocks: unknown[]) => void>(
        props,
        'onTranscriptChange',
      )([
        {
          id: 'u0',
          kind: 'user',
          text: 'original text',
          promptId: 'daemon-localized',
        },
      ]);
    });

    const onUserMessageEditRequest = callback<
      (turnIndex: number, content: string) => boolean
    >(props, 'onUserMessageEditRequest');
    await act(async () => {
      onUserMessageEditRequest(0, 'original text');
      await Promise.resolve();
    });

    sdkMocks.getRewindSnapshots.mockRejectedValueOnce(new Error('HTTP 503'));

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    await act(async () => {
      await expect(
        prepareSubmit({ prompt: 'edited text', inputAnnotations: [] }),
      ).rejects.toThrow('Failed to edit the message. Please try again.');
    });

    // A failure without an HTTP status is a network blip, not a refusal: the
    // edit stays armed, so the retry re-enters the branch and rewinds instead
    // of appending the edited text as a new turn.
    //
    // 日本語
    // HTTP ステータスの無い失敗はネットワークの一時的な不調であり、拒否ではない。編集モードは維持されるので、
    // 再試行はこの分岐に再び入って巻き戻しを行い、編集後の本文を新しいターンとして追加することはない。
    sdkMocks.getRewindSnapshots.mockClear();
    sdkMocks.getRewindSnapshots.mockResolvedValueOnce({
      snapshots: [
        { turnIndex: 0, promptId: 'p-1', daemonPromptId: 'daemon-localized' },
      ],
    });
    sdkMocks.rewindSession.mockImplementationOnce(async () => {
      callback<(blocks: unknown[]) => void>(props, 'onTranscriptChange')([]);
    });
    const retry = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
    await act(async () => {
      await expect(
        retry({ prompt: 'edited text', inputAnnotations: [] }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.rewindSession).toHaveBeenCalledWith(
      'session-1',
      'p-1',
      expect.objectContaining({ rewindFiles: false }),
    );
  });

  // 【補足】巻き戻し API 自体の失敗も同様にローカライズし、再試行では巻き戻しをもう一度行う（合計 2 回呼ばれる）ことを確認する。
  it('rethrows a localized error when rewindSession rejects', async () => {
    await renderApp();
    const props = mocks.embeddedProps.current as CapturedProps;
    await act(async () => {
      callback<(blocks: unknown[]) => void>(
        props,
        'onTranscriptChange',
      )([
        {
          id: 'u0',
          kind: 'user',
          text: 'original text',
          promptId: 'daemon-localized',
        },
      ]);
    });

    const onUserMessageEditRequest = callback<
      (turnIndex: number, content: string) => boolean
    >(props, 'onUserMessageEditRequest');
    await act(async () => {
      onUserMessageEditRequest(0, 'original text');
      await Promise.resolve();
    });

    sdkMocks.getRewindSnapshots.mockResolvedValueOnce({
      snapshots: [
        { turnIndex: 0, promptId: 'p-1', daemonPromptId: 'daemon-localized' },
      ],
    });
    sdkMocks.rewindSession.mockRejectedValueOnce(new Error('HTTP 503'));

    const prepareSubmit = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');

    await act(async () => {
      await expect(
        prepareSubmit({ prompt: 'edited text', inputAnnotations: [] }),
      ).rejects.toThrow('Failed to edit the message. Please try again.');
    });

    // Same transient contract at the rewind call site: the retry must rewind
    // again rather than send the edited text as a new prompt.
    // （訳）巻き戻しを呼ぶ箇所でも同じ「一時的な失敗」の約束を守る: 再試行では編集後の本文を新しいプロンプトとして送るのではなく、再び巻き戻さなければならない。
    sdkMocks.getRewindSnapshots.mockClear();
    sdkMocks.getRewindSnapshots.mockResolvedValueOnce({
      snapshots: [
        { turnIndex: 0, promptId: 'p-1', daemonPromptId: 'daemon-localized' },
      ],
    });
    sdkMocks.rewindSession.mockImplementationOnce(async () => {
      callback<(blocks: unknown[]) => void>(props, 'onTranscriptChange')([]);
    });
    const retry = callback<
      (submission: {
        prompt: string;
        inputAnnotations: unknown[];
      }) => Promise<{ prompt: string; inputAnnotations: unknown[] } | undefined>
    >(mocks.embeddedProps.current as CapturedProps, 'prepareSubmit');
    await act(async () => {
      await expect(
        retry({ prompt: 'edited text', inputAnnotations: [] }),
      ).resolves.toBeUndefined();
    });
    expect(sdkMocks.getRewindSnapshots).toHaveBeenCalledOnce();
    expect(sdkMocks.rewindSession).toHaveBeenCalledTimes(2);
    expect(sdkMocks.rewindSession).toHaveBeenLastCalledWith(
      'session-1',
      'p-1',
      expect.objectContaining({ rewindFiles: false }),
    );
  });
});

// 【補足】会話ログのテキストを選択して VS Code のコピー（Ctrl+C）をしたときに選択が消えないよう、
// クリック時にアプリのルート要素（tabindex="-1" でフォーカス可能）へフォーカスを移す処理を検証する。
// 【推測】Webview にフォーカスが無いと、コピー操作が Webview に届かず選択内容をコピーできないため。
describe('EmbeddedApp selection copy keep-focus', () => {
  // 【補足】ボタン等の操作部品以外（会話ログの段落など）を押したら、ルート要素にフォーカスが移ることを確認する。
  it('focuses the app root on pointerdown outside controls so a transcript selection survives VS Code copy', async () => {
    await renderApp();
    const appRoot = document.querySelector<HTMLElement>(
      '[data-vscode-context]',
    );
    expect(appRoot).not.toBeNull();
    expect(appRoot!.getAttribute('tabindex')).toBe('-1');

    const transcriptRow = document.createElement('p');
    appRoot!.appendChild(transcriptRow);
    transcriptRow.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true }),
    );
    expect(document.activeElement).toBe(appRoot);
  });

  // 【補足】ボタンなどの操作部品を押した場合は、その部品のフォーカスを奪わないことを確認する。
  it('does not move focus away from a control the pointer pressed', async () => {
    await renderApp();
    const appRoot = document.querySelector<HTMLElement>(
      '[data-vscode-context]',
    );
    const button = document.createElement('button');
    appRoot!.appendChild(button);
    button.focus();
    button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(document.activeElement).toBe(button);
  });
});
