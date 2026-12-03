/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: エージェント（チームメイト/サブエージェント）タブ下部の入力欄 AgentComposer.tsx のテスト。
// 検証観点:
//   1. アンマウント時に親（AgentViewContext）の入力バッファ状態を消さないこと
//   2. フッターに表示するコンテキストウィンドウサイズ（getAgentContextWindowSize）の決定ルール
//      （エージェント独自のモデル・プロバイダー・エンドポイントに合わせて、モデルレジストリ → セッション設定 →
//       モデルの既知の上限 tokenLimit() の順に解決する）
//   3. フッターのレイアウトキー（高さ再計測のトリガー）の同期
//   4. Shift+Tab による承認モード（approval mode）の切り替え
//   5. 右クリックのコンテキストメニュー表示中はキー入力を受け取らない（メニュー操作がエージェントに漏れない）こと
import { render } from 'ink-testing-library';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentStatus,
  ApprovalMode,
  getRuntimeContentGenerator,
  runWithRuntimeContentGenerator,
  tokenLimit,
} from '@qwen-code/qwen-code-core';
import {
  useAgentViewActions,
  useAgentViewState,
} from '../../contexts/AgentViewContext.js';
import {
  ContextMenuProvider,
  useContextMenu,
  type ContextMenuContextValue,
} from '../../context-menu/ContextMenuContext.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import { useAgentStreamingState } from '../../hooks/useAgentStreamingState.js';
import { useKeypress, type Key } from '../../hooks/useKeypress.js';
import { usePreferredEditor } from '../../hooks/usePreferredEditor.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { StreamingState } from '../../types.js';
import { useTextBuffer } from '../shared/text-buffer.js';
import { AgentComposer, getAgentContextWindowSize } from './AgentComposer.js';

// 【補足】依存する Context/Hook はすべて自動モックにし、beforeEach で戻り値を設定する。
vi.mock('../../contexts/AgentViewContext.js');
vi.mock('../../contexts/ConfigContext.js');
vi.mock('../../hooks/useAgentStreamingState.js');
vi.mock('../../hooks/useKeypress.js');
vi.mock('../../hooks/usePreferredEditor.js');
vi.mock('../../hooks/useTerminalSize.js');
vi.mock('../shared/text-buffer.js');
// Capture the props instead of dropping them: `onKeypress` is the seam where
// the composer decides whether BaseTextInput may act on a key.
//
// 日本語
// props を捨てずに捕まえておく: `onKeypress` は、BaseTextInput がそのキーを処理してよいかを
// composer が判断する接点（seam）だから。
// 【補足】onKeypress が true を返すと「このキーは消費済み（BaseTextInput は処理しない）」という意味になる。
const { baseTextInputProps } = vi.hoisted(() => ({
  baseTextInputProps: {} as {
    onKeypress?: (key: Key) => boolean;
    onSubmit?: (text: string) => void;
  },
}));
vi.mock('../BaseTextInput.js', () => ({
  BaseTextInput: (props: {
    onKeypress?: (key: Key) => boolean;
    onSubmit?: (text: string) => void;
  }) => {
    baseTextInputProps.onKeypress = props.onKeypress;
    baseTextInputProps.onSubmit = props.onSubmit;
    return null;
  },
}));
vi.mock('../LoadingIndicator.js', () => ({ LoadingIndicator: () => null }));
vi.mock('../QueuedMessageDisplay.js', () => ({
  QueuedMessageDisplay: () => null,
}));
// 【補足】AgentFooter の偽物。受け取った contextWindowSize を記録し、フッター表示値の検証に使う。
const { agentFooterProps } = vi.hoisted(() => ({
  agentFooterProps: {} as { contextWindowSize?: number },
}));
vi.mock('./AgentFooter.js', () => ({
  AgentFooter: (props: { contextWindowSize?: number }) => {
    agentFooterProps.contextWindowSize = props.contextWindowSize;
    return null;
  },
}));

type KeypressHandler = (key: Key) => void;

// `AgentComposer` calls useKeypress twice per render, in a fixed order:
// [0] Escape-to-cancel, [1] Shift+Tab approval-mode cycler.
//
// 日本語
// `AgentComposer` は 1 回の描画で useKeypress を決まった順序で 2 回呼ぶ:
// [0] Escape によるキャンセル、[1] Shift+Tab による承認モードの切り替え。
const ESCAPE_CANCEL = 0;
const SHIFT_TAB_CYCLE = 1;

// 【補足】useContextMenu() の API を外から使えるよう捕まえておく部品。テストから右クリックメニューを開くのに使う。
// （menuApi は直後で let 宣言されているが、MenuProbe が実行されるのは描画時なので問題ない）
const MenuProbe = () => {
  menuApi = useContextMenu();
  return null;
};
let menuApi: ContextMenuContextValue | null = null;

// 【補足】本物の ContextMenuProvider で包んで AgentComposer を描画する（メニュー関連のテスト用）。
const renderWithMenu = () =>
  render(
    <ContextMenuProvider>
      <AgentComposer agentId="agent-1" />
      <MenuProbe />
    </ContextMenuProvider>,
  );

describe('AgentComposer', () => {
  // 【補足】AgentViewContext の操作関数のスパイと、各テストで書き換える入力値（エージェントのモデル、
  // エージェント固有の接続設定 runtimeView、モデルレジストリ、セッション設定）を宣言する。
  const setAgentInputBufferText = vi.fn();
  const setAgentComposerLayoutKey = vi.fn();
  const setAgentTabBarFocused = vi.fn();
  const setAgentApprovalMode = vi.fn();
  let capturedKeypressHandlers: KeypressHandler[];
  let capturedKeypressOptions: Array<{ isActive: boolean }>;
  let agentModel: string | undefined;
  let agentRuntimeView:
    | {
        contentGeneratorConfig: {
          authType?: string;
          baseUrl?: string;
          contextWindowSize?: number;
        };
      }
    | undefined;
  // Keyed `authType|modelId|baseUrl`, like the registry itself. As in the
  // registry, a `null` base URL matches only an entry declared without one,
  // while an omitted base URL takes any entry for the model.
  //
  // 日本語
  // キーはレジストリ本体と同じく `authType|modelId|baseUrl`。レジストリと同様に、base URL が `null` の場合は
  // base URL なしで宣言されたエントリだけに一致し、base URL を省略（undefined）した場合はそのモデルの任意のエントリに一致する。
  let registryWindows: Record<string, number>;
  let sessionConfig: {
    authType?: string;
    baseUrl?: string;
    contextWindowSize: number;
  };

  // 【補足】各テストの初期状態: セッションは openai / session.example / 25 万トークン、エージェントのモデルは未指定、
  // レジストリは空、エージェントは IDLE（アイドル）で入力欄には 'draft' が入っている。
  beforeEach(() => {
    vi.clearAllMocks();
    menuApi = null;
    agentModel = undefined;
    agentRuntimeView = undefined;
    registryWindows = {};
    sessionConfig = {
      authType: 'openai',
      baseUrl: 'https://session.example/v1',
      contextWindowSize: 250_000,
    };
    agentFooterProps.contextWindowSize = undefined;
    capturedKeypressHandlers = [];
    capturedKeypressOptions = [];

    vi.mocked(useAgentViewState).mockReturnValue({
      activeView: 'agent-1',
      agents: new Map([
        [
          'agent-1',
          {
            modelId: 'qwen',
            color: 'cyan',
            interactiveAgent: {
              cancelCurrentRound: vi.fn(),
              enqueueMessage: vi.fn(),
              getError: vi.fn(),
              getLastRoundError: vi.fn(),
              getCore: () => ({
                modelConfig: { model: agentModel },
                runtimeView: agentRuntimeView,
              }),
            },
          },
        ],
      ]),
      agentShellFocused: false,
      agentInputBufferText: '',
      agentTabBarFocused: false,
      agentApprovalModes: new Map(),
      agentMessageQueues: new Map(),
    } as never);
    vi.mocked(useAgentViewActions).mockReturnValue({
      setAgentInputBufferText,
      setAgentComposerLayoutKey,
      setAgentTabBarFocused,
      setAgentApprovalMode,
      setAgentMessageQueue: vi.fn(),
    } as never);
    vi.mocked(useConfig).mockReturnValue({
      // Like the real Config, these answer with the agent's own config from
      // inside its runtime frame.
      //
      // 日本語
      // 本物の Config と同じく、エージェントのランタイムフレーム（runWithRuntimeContentGenerator の内側）から呼ばれた場合は
      // エージェント自身の設定を返す。
      // 【補足】getRuntimeContentGenerator()（packages/core/src/agents/runtime/agent-context.ts）は AsyncLocalStorage を使い、
      // runWithRuntimeContentGenerator() で実行中のエージェントの接続設定を返す（フレーム外では undefined）。
      getContentGeneratorConfig: () =>
        getRuntimeContentGenerator()?.contentGeneratorConfig ?? sessionConfig,
      getModel: () =>
        getRuntimeContentGenerator()?.contentGeneratorConfig.model ??
        'qwen3-coder-plus',
      // 【補足】getResolvedModel のモック: registryWindows から上記のキー規則でウィンドウサイズを探す。
      getModelsConfig: () => ({
        getResolvedModel: (
          authType: string,
          modelId: string,
          baseUrl?: string | null,
        ) => {
          const prefix = `${authType}|${modelId}|`;
          const window =
            baseUrl === undefined
              ? Object.entries(registryWindows).find(([key]) =>
                  key.startsWith(prefix),
                )?.[1]
              : registryWindows[`${prefix}${baseUrl ?? ''}`];
          return window === undefined
            ? undefined
            : { generationConfig: { contextWindowSize: window } };
        },
      }),
    } as never);
    vi.mocked(usePreferredEditor).mockReturnValue(undefined);
    vi.mocked(useTerminalSize).mockReturnValue({ columns: 80, rows: 24 });
    // 【補足】useKeypress が呼ばれるたびにハンドラとオプションを記録し、テストから直接キーイベントを送れるようにする。
    vi.mocked(useKeypress).mockImplementation(
      (handler: KeypressHandler, options: { isActive: boolean }) => {
        capturedKeypressHandlers.push(handler);
        capturedKeypressOptions.push(options);
      },
    );
    vi.mocked(useAgentStreamingState).mockReturnValue({
      status: AgentStatus.IDLE,
      streamingState: StreamingState.Idle,
      isInputActive: true,
      elapsedTime: 0,
      lastPromptTokenCount: 0,
    } as never);
    vi.mocked(useTextBuffer).mockReturnValue({
      text: 'draft',
      allVisualLines: ['draft'],
      visualCursor: [0, 5],
    } as never);
  });

  // 【補足】入力内容は親へ同期される（'draft'）が、アンマウント時に空文字で上書きしないことを確認。
  // タブ切り替えでアンマウントされても、下書きが消えないようにするため。
  it('does not reset the parent input-buffer state during unmount', () => {
    const { unmount } = render(<AgentComposer agentId="agent-1" />);

    expect(setAgentInputBufferText).toHaveBeenCalledWith('draft');
    setAgentInputBufferText.mockClear();

    unmount();

    expect(setAgentInputBufferText).not.toHaveBeenCalled();
  });

  // 【補足】フッターに表示するコンテキストウィンドウサイズの決定ルールを検証する。
  // サイズが間違うと「コンテキスト残り何%」の表示が実際の上限とずれ、ユーザーが圧縮のタイミングを誤るため重要。
  describe('footer context window', () => {
    // 【補足】レジストリにエージェントのモデル用のエントリがあれば、その値を使うことを確認。
    it("uses the window the registry declares for the agent's model", () => {
      agentModel = 'gpt-4o';
      registryWindows = { 'openai|gpt-4o|https://session.example/v1': 128_000 };

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(128_000);
    });

    // 【補足】base URL なしで宣言されたレジストリエントリにも一致することを確認。
    it('finds a registry entry declared without a base URL', () => {
      agentModel = 'gpt-4o';
      registryWindows = { 'openai|gpt-4o|': 96_000 };

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(96_000);
    });

    // 【補足】別のエンドポイント（third.example）向けに宣言されたエントリは使わず、モデルの既知の上限にフォールバックすることを確認。
    it('does not take a registry entry declared for another endpoint', () => {
      agentModel = 'gpt-4o';
      registryWindows = { 'openai|gpt-4o|https://third.example/v1': 32_000 };

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(
        tokenLimit('gpt-4o', 'input'),
      );
    });

    // 【補足】エージェント独自のプロバイダー（anthropic / other.example）でレジストリを引くことを確認。
    it("looks the window up on the agent's own provider", () => {
      agentModel = 'gpt-4o';
      agentRuntimeView = {
        contentGeneratorConfig: {
          authType: 'anthropic',
          baseUrl: 'https://other.example/v1',
        },
      };
      registryWindows = {
        'openai|gpt-4o|https://session.example/v1': 128_000,
        'anthropic|gpt-4o|https://other.example/v1': 64_000,
      };

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(64_000);
    });

    // 【補足】エージェントの設定の 25 万がセッションから継承しただけの値なら、それではなく gpt-4o の既知の上限を使うことを確認。
    it("uses the model's known limit when the agent inherited the session window", () => {
      // A same-provider agent whose registry entry declares no window copies
      // the session's window into its own config.
      //
      // 日本語
      // 同じプロバイダーのエージェントで、レジストリのエントリがウィンドウを宣言していない場合、
      // セッションのウィンドウが自分の設定にコピーされる（その値は信用せず、モデルの既知の上限を使う）。
      agentModel = 'gpt-4o';
      agentRuntimeView = {
        contentGeneratorConfig: {
          authType: 'openai',
          baseUrl: 'https://session.example/v1',
          contextWindowSize: 250_000,
        },
      };

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(
        tokenLimit('gpt-4o', 'input'),
      );
    });

    // 【補足】エージェントに独自の接続設定（runtimeView）が無い場合もモデルの既知の上限を使うことを確認。
    it("uses the model's known limit when the agent has no runtime config", () => {
      agentModel = 'gpt-4o';

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(
        tokenLimit('gpt-4o', 'input'),
      );
    });

    // 【補足】セッション設定にプロバイダー情報（authType）が無い場合は、レジストリを引けないのでモデルの既知の上限を使うことを確認。
    it("uses the model's known limit when the session names no provider", () => {
      agentModel = 'gpt-4o';
      sessionConfig = { contextWindowSize: 250_000 };
      registryWindows = { 'openai|gpt-4o|': 96_000 };

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(
        tokenLimit('gpt-4o', 'input'),
      );
    });

    // 【補足】エージェントのモデルがセッションと同じで経路も同じなら、セッションのウィンドウ（25 万）を使うことを確認。
    it("uses the session window for an agent on the session's model and route", () => {
      // 250K is neither the registry's nor the model's known limit, so only
      // the same-model shortcut can produce it.
      //
      // 日本語
      // 25 万はレジストリの値でもモデルの既知の上限でもないので、「同じモデルなら近道でセッション値を使う」処理だけがこれを出せる。
      agentModel = 'qwen3-coder-plus';

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(250_000);
    });

    // 【補足】エージェント自身の経路がセッションと一致すれば、レジストリに別の値（12.8 万）があってもセッションのウィンドウを優先することを確認。
    it("uses the session window when the agent's own route matches the session's", () => {
      agentModel = 'qwen3-coder-plus';
      agentRuntimeView = {
        contentGeneratorConfig: {
          authType: 'openai',
          baseUrl: 'https://session.example/v1',
          contextWindowSize: 128_000,
        },
      };
      registryWindows = {
        'openai|qwen3-coder-plus|https://session.example/v1': 128_000,
      };

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(250_000);
    });

    // 【補足】モデル ID が同じでもプロバイダーが違えば、セッションのウィンドウは借りないことを確認。
    it('does not borrow the session window for the same model id on another provider', () => {
      agentModel = 'qwen3-coder-plus';
      agentRuntimeView = {
        contentGeneratorConfig: {
          authType: 'anthropic',
          baseUrl: 'https://session.example/v1',
        },
      };
      registryWindows = {
        'anthropic|qwen3-coder-plus|https://session.example/v1': 64_000,
      };

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(64_000);
    });

    // 【補足】モデル ID が同じでもエンドポイントが違えば、セッションのウィンドウは借りないことを確認。
    it('does not borrow the session window for the same model id on another endpoint', () => {
      agentModel = 'qwen3-coder-plus';
      agentRuntimeView = {
        contentGeneratorConfig: {
          authType: 'openai',
          baseUrl: 'https://other.example/v1',
        },
      };
      registryWindows = {
        'openai|qwen3-coder-plus|https://other.example/v1': 128_000,
      };

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(128_000);
    });

    // 【補足】エージェントのランタイムフレームの内側から呼ばれても、比較対象の「セッション側」の設定を正しく読めることを確認。
    // （フレーム内で素朴に Config を読むとエージェント自身の設定が返り、100 万という値を誤ってセッション値と見なしてしまう）
    it("reads the session's window from inside the agent's runtime frame", async () => {
      const agentRoute = {
        model: 'gpt-4o',
        authType: 'openai',
        baseUrl: 'https://session.example/v1',
        contextWindowSize: 1_000_000,
      };
      const core = {
        modelConfig: { model: 'gpt-4o' },
        runtimeView: { contentGeneratorConfig: agentRoute },
      };

      const size = await runWithRuntimeContentGenerator(
        { contentGeneratorConfig: agentRoute } as never,
        async () =>
          getAgentContextWindowSize(useConfig() as never, core as never),
      );

      expect(size).toBe(tokenLimit('gpt-4o', 'input'));
    });

    // 【補足】フレーム内でも「セッションの経路」を正しく読み、別エンドポイントのエージェントにはレジストリの値を使うことを確認。
    it("reads the session's route from inside the agent's runtime frame", async () => {
      // Same model id as the session, but on another endpoint. Read inside the
      // frame, the session config would be the agent's own route and the
      // agent would borrow its inherited window.
      //
      // 日本語
      // セッションと同じモデル ID だが、エンドポイントが別。フレーム内で読むとセッション設定がエージェント自身の経路になってしまい、
      // エージェントが継承したウィンドウを借りてしまう。
      const agentRoute = {
        model: 'qwen3-coder-plus',
        authType: 'openai',
        baseUrl: 'https://other.example/v1',
        contextWindowSize: 1_000_000,
      };
      registryWindows = {
        'openai|qwen3-coder-plus|https://other.example/v1': 128_000,
      };
      const core = {
        modelConfig: { model: 'qwen3-coder-plus' },
        runtimeView: { contentGeneratorConfig: agentRoute },
      };

      const size = await runWithRuntimeContentGenerator(
        { contentGeneratorConfig: agentRoute } as never,
        async () =>
          getAgentContextWindowSize(useConfig() as never, core as never),
      );

      expect(size).toBe(128_000);
    });

    // 【補足】経路に base URL が無い場合でも、他のエンドポイント向けのエントリを流用しないことを確認。
    it("does not take another endpoint's entry when the route names no base URL", () => {
      agentModel = 'gpt-4o';
      agentRuntimeView = { contentGeneratorConfig: { authType: 'openai' } };
      registryWindows = { 'openai|gpt-4o|https://third.example/v1': 32_000 };

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(
        tokenLimit('gpt-4o', 'input'),
      );
    });

    // 【補足】宣言されたウィンドウが 0（無効値）なら無視して、モデルの既知の上限にフォールバックすることを確認。
    it('ignores a declared window of 0', () => {
      agentModel = 'gpt-4o';
      registryWindows = { 'openai|gpt-4o|https://session.example/v1': 0 };

      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(
        tokenLimit('gpt-4o', 'input'),
      );
    });

    // 【補足】エージェントがモデル名を持たない場合はセッションのウィンドウを使うことを確認。
    it('uses the session window when the agent names no model', () => {
      render(<AgentComposer agentId="agent-1" />);

      expect(agentFooterProps.contextWindowSize).toBe(250_000);
    });
  });

  // 【補足】フッターのレイアウトキーが親に同期され、エージェントが完了して表示行が増えたらキーが変わることを確認。
  it('syncs the footer layout key and updates it when the agent completes', () => {
    // AppContainer's controls-height measure effect depends on this key; it
    // is the only re-measure trigger for the agent footer (#9507).
    //
    // 日本語
    // AppContainer の操作領域の高さ計測 effect はこのキーに依存しており、エージェントフッターの再計測の唯一のきっかけになる（#9507）。
    const { rerender } = render(<AgentComposer agentId="agent-1" />);

    expect(setAgentComposerLayoutKey).toHaveBeenCalled();
    const initialKey = String(setAgentComposerLayoutKey.mock.calls.at(-1)?.[0]);
    // The input text is part of the key (input wrapping shifts the height).
    // 訳: 入力テキストもキーの一部（入力が折り返すと高さが変わるため）。
    expect(initialKey).toContain('draft');

    vi.mocked(useAgentStreamingState).mockReturnValue({
      status: AgentStatus.COMPLETED,
      streamingState: StreamingState.Idle,
      isInputActive: false,
      elapsedTime: 0,
      lastPromptTokenCount: 0,
    } as never);
    rerender(<AgentComposer agentId="agent-1" />);

    // The terminal-status row appeared, so the key must change to trigger a
    // re-measure of the grown footer.
    //
    // 日本語
    // 終了状態の行が表示されたので、大きくなったフッターを再計測させるためにキーが変わらなければならない。
    const completedKey = String(
      setAgentComposerLayoutKey.mock.calls.at(-1)?.[0],
    );
    expect(completedKey).not.toBe(initialKey);
  });

  // The second useKeypress call is the Shift+Tab approval-mode cycler.
  // 訳: 2 回目の useKeypress 呼び出しが Shift+Tab の承認モード切り替え。
  const getShiftTabHandler = (): KeypressHandler => {
    render(<AgentComposer agentId="agent-1" />);
    return capturedKeypressHandlers[1]!;
  };

  // 【補足】Shift+Tab で承認モードが次のモード（DEFAULT → AUTO_EDIT）に切り替わることを確認。
  it('cycles approval mode on Shift+Tab', () => {
    const handler = getShiftTabHandler();

    handler({ name: 'tab', shift: true, ctrl: false } as Key);

    expect(setAgentApprovalMode).toHaveBeenCalledWith(
      'agent-1',
      ApprovalMode.AUTO_EDIT,
    );
  });

  // 【補足】Ctrl+Shift+Tab では切り替えない（別のショートカットと衝突しないよう、修飾キーを厳密に判定する）ことを確認。
  it('does not cycle approval mode on Ctrl+Shift+Tab', () => {
    const handler = getShiftTabHandler();

    handler({ name: 'tab', shift: true, ctrl: true } as Key);

    expect(setAgentApprovalMode).not.toHaveBeenCalled();
  });

  // The real useKeypress hook only subscribes while `isActive` is true, so the
  // registration from the most recent render is the gate in force right now.
  //
  // 日本語
  // 本物の useKeypress フックは `isActive` が true の間だけ購読するので、最も新しい描画での登録内容が
  // 現在有効なゲートになる。
  // 【補足】1 回の描画で 2 件ずつ記録されるので、末尾 2 件のうち callSite 番目を取り出している。
  const latestOptions = (callSite: number): { isActive: boolean } =>
    capturedKeypressOptions[capturedKeypressOptions.length - 2 + callSite]!;

  // 【補足】メニューが開いている間に届いたキーの扱いを確認する。
  // (1) 同じ入力チャンク内で、文字キー 'a' でメニューが閉じた後のキーは BaseTextInput に渡す（false = 未消費）。
  // (2) 新しく開いたメニューでは Enter をメニューが持ち、項目実行後の同じ Enter で送信もされない（true = 消費）。
  it('releases same-chunk keys only after input dismisses the menu', async () => {
    renderWithMenu();
    const items = [{ id: 'open-link', label: 'Open Link', onSelect: vi.fn() }];
    const open = () =>
      act(async () => {
        menuApi?.openMenu(items, { x: 0, y: 0 });
      });
    await open();

    await act(async () => {
      // Hold the same callback: no render may occur between these keys.
      // 訳: 同じコールバックを持ち続ける: これらのキーの間に再描画が入ってはならない。
      const handleKey = baseTextInputProps.onKeypress!;
      expect(handleKey({ name: 'a', sequence: 'a' } as Key)).toBe(false);
      expect(handleKey({ name: 'return', sequence: '\r' } as Key)).toBe(false);
    });

    await open();
    await act(async () => {
      const handleKey = baseTextInputProps.onKeypress!;
      // A fresh menu owns Enter even after the previous menu was dismissed.
      // 訳: 前のメニューが閉じられた後でも、新しく開いたメニューが Enter を持つ。
      expect(handleKey({ name: 'return', sequence: '\r' } as Key)).toBe(true);
      menuApi?.executeIndex(0);
      // Even if the overlay executes first, the same Enter cannot submit.
      // 訳: オーバーレイが先に項目を実行したとしても、同じ Enter で送信はできない。
      expect(handleKey({ name: 'return', sequence: '\r' } as Key)).toBe(true);
    });
    expect(items[0]!.onSelect).toHaveBeenCalledOnce();
  });

  // 【補足】右クリックメニュー表示中は、Escape キャンセル・Shift+Tab 切り替え・入力欄のキー処理がすべて止まることを確認。
  it('goes quiet while the right-click context menu is open', async () => {
    // AgentChatContent mounts ContentMouseController on the teammate tab, so
    // this composer is now reachable with the menu open. KeypressContext
    // broadcasts to every subscriber and discards return values (the overlay
    // cannot consume a key for us), so each consumer has to gate itself or a
    // key aimed at the menu also cancels the round and steals tab-bar focus.
    //
    // 日本語
    // AgentChatContent がチームメイトタブに ContentMouseController をマウントするので、この composer はメニューが
    // 開いた状態でも到達可能になった。KeypressContext はすべての購読者にキーを配信し、戻り値を捨てる
    // （オーバーレイが代わりにキーを消費してくれることはない）ので、各購読者が自分でゲートしなければならない。
    // そうしないと、メニュー向けのキーがラウンドのキャンセルやタブバーへのフォーカス移動まで引き起こしてしまう。
    vi.mocked(useAgentStreamingState).mockReturnValue({
      status: AgentStatus.IDLE,
      streamingState: StreamingState.Responding,
      isInputActive: false,
      elapsedTime: 0,
      lastPromptTokenCount: 0,
    } as never);

    renderWithMenu();

    // Control: with no menu open the composer still owns its keys.
    // 訳: 対照: メニューが開いていなければ、composer は自分のキーを持っている。
    expect(latestOptions(ESCAPE_CANCEL).isActive).toBe(true);
    expect(latestOptions(SHIFT_TAB_CYCLE).isActive).toBe(true);
    expect(baseTextInputProps.onKeypress?.({ name: 'down' } as Key)).toBe(true);
    expect(setAgentTabBarFocused).toHaveBeenCalledWith(true);

    setAgentTabBarFocused.mockClear();
    await act(async () => {
      menuApi?.openMenu(
        [{ id: 'open-link', label: 'Open Link', onSelect: () => {} }],
        { x: 4, y: 2 },
      );
    });
    expect(menuApi?.menu).not.toBeNull();

    // Escape no longer reaches the cancel-round handler at all...
    // 訳: Escape はもうキャンセル処理にまったく届かない...
    expect(latestOptions(ESCAPE_CANCEL).isActive).toBe(false);
    // ...and neither does Shift+Tab reach the approval-mode cycler, which
    // writes straight through to the agent runtime's tool-scheduling policy:
    // a key aimed at the menu must not silently change the approval mode of
    // the teammate the user is deciding about.
    //
    // 日本語
    // ...Shift+Tab も承認モード切り替えに届かない。この切り替えはエージェントのランタイムのツール実行ポリシーに
    // 直接書き込まれるので、メニュー向けのキーが、ユーザーが判断しようとしているチームメイトの承認モードを
    // 黙って変えてはならない。
    expect(latestOptions(SHIFT_TAB_CYCLE).isActive).toBe(false);
    // ...and BaseTextInput never sees the menu's navigation keys, so the draft
    // survives and the tab bar keeps its focus.
    //
    // 日本語
    // ...そして BaseTextInput はメニューのナビゲーションキーを一切受け取らないので、下書きは残り、タブバーもフォーカスを保つ。
    for (const name of ['up', 'down', 'return', 'escape']) {
      expect(baseTextInputProps.onKeypress?.({ name } as Key)).toBe(true);
    }
    expect(setAgentTabBarFocused).not.toHaveBeenCalled();
  });
});
