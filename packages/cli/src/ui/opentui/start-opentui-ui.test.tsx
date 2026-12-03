/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Fallback-contract tests for the OpenTUI entry (Batch 6): startup must
 * return `false` instead of crashing whenever the OpenTUI boot cannot
 * complete — renderer creation, runtime sidecar I/O, or anything past it —
 * so llm.tsx falls back to ink. The happy path pins the teardown-cleanup
 * ordering the exit path relies on.
 *
 * 日本語
 * OpenTUI 起動入口のフォールバック契約（Batch 6）のテスト。OpenTUI の起動が完了できない場合
 * （レンダラー生成の失敗、ランタイムのサイドカーファイル I/O の失敗、それ以降のあらゆる失敗）は、
 * クラッシュせずに `false` を返さなければならない。そうすれば llm.tsx が ink 版 UI にフォールバックできる。
 * 正常系（happy path）のテストでは、終了処理が依存している後始末（teardown cleanup）の実行順序を固定する。
 */

// 【補足】このファイルの役割: start-opentui-ui.tsx の startOpenTuiUI()（packages/cli/src/llm.tsx から
// 動的 import されて呼ばれる OpenTUI 版対話 UI の起動関数）と、そのルートコンポーネント OpenTuiEntryApp
// の結合テスト。主な検証観点:
//   1. 起動失敗時は false を返し、ink へフォールバックできること（レンダラー・サイドカー・再開データ）
//   2. セッション再開時は共有初期化（config.initialize）の完了を待ってから履歴を作ること
//   3. /quit・Ctrl+C・Ctrl+D による終了の流れ（終了サマリー表示、2 回押しの確認、タイマー）
//   4. スクリーンリーダー（読み上げ）モードでの出力、Vim モード、Mod 警告、プロンプト履歴の受け渡し
//   5. 終了時の後始末（cleanup）の順序: アシスタント出力の確定 → React アンマウント → レンダラー破棄 → ランタイム停止
// ネイティブ部分（@opentui/core のレンダラー）や重い子コンポーネントはすべてモックし、
// root.render に渡された React 要素ツリーや、モックが記録した props を調べて検証している。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync } from 'child_process';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import type { InputPromptProps } from './input-prompt.js';
import type { OpenTuiSlashGateway } from './slash-gateway.js';
import type { HistoryItem } from '../types.js';
import { useTextBuffer } from '../components/shared/text-buffer.js';
import type { LiveHistoryItem } from './live-session-model.js';
import { createInteractiveModSession } from '../../services/interactive-mod-session.js';
import {
  ModSession,
  type ModTerminalHost,
} from '../../services/mod-session.js';

// 【補足】全モックが共有する状態オブジェクト。vi.hoisted() でファイル先頭へ巻き上げられ、下の vi.mock()
// のファクトリ（import より先に実行される）から参照できる。テストはこの state を書き換えてモックの挙動を
// 切り替え、モックが記録した値（appProps・cleanups・stderrLines など）を読んで検証する。
// 主なフィールド:
//   - renderer / root: OpenTUI のレンダラーと React ルートの偽物（destroy・unmount の呼び出し順を確認する）
//   - runtime: OpenTuiRuntime の偽物（サイドカー書き込み・メモリ圧監視・shutdown）
//   - cleanups: registerCleanup() で登録された終了時処理（テストから直接呼んで順序を確認する）
//   - keyboard: useKeyboard() に登録されたキーハンドラー（テストから Ctrl+C などを擬似入力する）
//   - items / streaming / waitingCalls: useOpenTuiLiveTurn が返すライブ状態（履歴・応答中・承認待ち）
//   - appProps: OpenTuiApp に渡された props（入口コンポーネントの配線を確認する）
const mocks = vi.hoisted(() => {
  const state = {
    renderer: {
      destroy: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      root: null as Renderable | null,
    },
    root: {
      render: vi.fn(),
      unmount: vi.fn(),
    },
    liveOptions: null as unknown,
    runtime: {
      dualOutputBridge: {
        isConnected: true,
        finalizeAssistantMessage: vi.fn(),
      },
      writeRuntimeSidecar: vi.fn(async () => {}),
      startPressureMonitor: vi.fn(),
      shutdown: vi.fn(async () => {}),
    },
    sidecarRejects: false,
    cleanups: [] as Array<() => void | Promise<void>>,
    stderrLines: [] as string[],
    /** Records the warm-up/renderer order — the warm-up only fixes the
     * web-tree-sitter UMD probe if it wins the race against the renderer
     * constructor installing `globalThis.window`.
     *
     * 日本語
     * ウォームアップ（シェル AST パーサーの事前初期化）とレンダラー生成の順序を記録する。
     * ウォームアップが web-tree-sitter の UMD 判定（実行環境の自動判別）を正しく通せるのは、
     * レンダラーのコンストラクターが `globalThis.window` を設定するより先に実行された場合だけである。 */
    bootOrder: [] as string[],
    warmupRejects: false,
    waitingCalls: [] as Array<{
      callId: string;
      confirmationDetails?: { onConfirm: () => Promise<void> };
    }>,
    foregroundShellControl: {
      foregroundShell: { callId: 'live-shell', pid: 4300, turn: 7 },
      promoteShellToBackground: vi.fn(),
      writeShellInput: vi.fn(),
      resizeShell: vi.fn(),
      scrollShell: vi.fn(),
    },
    streaming: false,
    interrupt: vi.fn(),
    keyboard: [] as Array<
      (key: {
        name: string;
        ctrl: boolean;
        shift?: boolean;
        eventType?: string;
        preventDefault?: () => void;
      }) => void
    >,
    items: [] as LiveHistoryItem[],
    renderedQuitItems: null as readonly LiveHistoryItem[] | null,
    transcriptViewProps: null as Record<string, unknown> | null,
    applyEvent:
      vi.fn<(event: OpenTuiStreamEvent) => readonly LiveHistoryItem[] | void>(),
    isCurrentHistory: vi.fn(),
    appProps: null as {
      userMessages?: readonly string[];
      startupHistory?: HistoryItem[];
      isCurrentHistory?: (snapshot: readonly LiveHistoryItem[]) => boolean;
      renderMain?: () => unknown;
      onQuit?: (
        messages: readonly HistoryItem[],
        invocationItemId?: number,
      ) => void;
      onTranscriptEvent?: (
        event: OpenTuiStreamEvent,
      ) => readonly LiveHistoryItem[] | void;
      slashGateway?: OpenTuiSlashGateway;
      onToggleVim?: () => Promise<boolean>;
      vimMode?: string;
      vim?: InputPromptProps['vim'];
      composerHandle?: {
        current: {
          getText: () => string;
          setText: (text: string) => void;
          submitDraft?: (text: string) => Promise<void>;
          invalidateImportedInput?: () => void;
          restoreSubmission?: (submission: { text: string }) => void;
        } | null;
        returned?: { text: string };
      };
    } | null,
    seedPromptCount: null as ((count: number) => void) | null,
    transcript: [] as OpenTuiStreamEvent[],
    replayOrder: [] as string[],
  };
  // 【補足】@opentui/react の JSX ランタイムの代用品。OpenTUI 固有の要素 <box> / <text> を、
  // jsdom で描画できる <div> / <span> に置き換え、それ以外は通常の React.createElement に渡す。
  // これにより、OpenTUI 用のコンポーネントを testing-library の render() で実際に描画できる。
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      if (type === 'box' || type === 'text') {
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          key === undefined ? null : { key },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        config as Record<string, unknown>,
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime };
});

// 【補足】child_process をモック化する。execFileSync はクリップボード読み取り（pbpaste 等）などで使われるため、
// テストから戻り値を指定できるようにしている（Vim の貼り付けテストで使用）。
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = vi.fn();
  const execFileSync = vi.fn(() => '');
  return {
    ...actual,
    default: { ...actual, execFile, execFileSync },
    execFile,
    execFileSync,
  };
});

// 【補足】@opentui/core（Zig 製ネイティブライブラリを FFI で呼ぶ）の偽物。Renderable のクラス階層と
// findDescendantById（ID で子孫要素を探す）だけを最小限に再現する。スクリーンリーダー出力のテストは
// この偽 Renderable でレンダラーのツリー（root → history → 各行）を組み立てて使う。
// createCliRenderer は呼ばれた順番を bootOrder に記録する。
vi.mock('@opentui/core', () => {
  class Renderable {
    id = '';
    visible = true;
    isDestroyed = false;
    children: Renderable[] = [];
    getChildren() {
      return this.children;
    }
    findDescendantById(id: string): Renderable | undefined {
      for (const child of this.getChildren()) {
        if (child.id === id) return child;
        const found = child.findDescendantById(id);
        if (found) return found;
      }
      return undefined;
    }
  }
  class TextBufferRenderable extends Renderable {
    plainText = '';
  }
  return {
    Renderable,
    TextBufferRenderable,
    EditBufferRenderable: class extends TextBufferRenderable {},
    TextareaRenderable: class extends TextBufferRenderable {},
    MarkdownRenderable: class extends Renderable {},
    SelectRenderable: class extends Renderable {},
    TextTableRenderable: class extends Renderable {},
    createCliRenderer: vi.fn(async () => {
      mocks.state.bootOrder.push('renderer');
      return mocks.state.renderer;
    }),
    SyntaxStyle: { fromStyles: () => ({}) },
    MouseButton: { LEFT: 0 },
    CliRenderEvents: { FOCUS: 'focus', BLUR: 'blur' },
  };
});
// 【補足】@opentui/react の偽物。useKeyboard は登録されたハンドラーを state.keyboard に貯め、
// テストから `keyboard.at(-1)!({ name: 'c', ctrl: true })` のようにキー入力を擬似的に送れるようにする。
// 端末サイズは 120x40 に固定する。
vi.mock('@opentui/react', () => ({
  createRoot: vi.fn(() => mocks.state.root),
  useKeyboard: (
    handler: (key: {
      name: string;
      ctrl: boolean;
      shift?: boolean;
      eventType?: string;
      preventDefault?: () => void;
    }) => void,
  ) => {
    mocks.state.keyboard.push(handler);
  },
  useRenderer: () => mocks.state.renderer,
  useTerminalDimensions: () => ({ width: 120, height: 40 }),
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());

// Only the warm-up entry point is replaced: the real one pulls in the
// tree-sitter WASM runtime, which this contract test has no use for.
// ウォームアップ関数（initShellAstParser）だけを差し替える。本物は tree-sitter の WASM ランタイムを
// 読み込むが、この契約テストには不要なため。呼び出し順を bootOrder に記録し、失敗も再現できるようにする。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initShellAstParser: () => {
    mocks.state.bootOrder.push('warmup');
    return mocks.state.warmupRejects
      ? Promise.reject(new Error('wasm unavailable'))
      : Promise.resolve();
  },
}));
vi.mock('./opentui-runtime.js', () => ({
  OpenTuiRuntime: {
    create: vi.fn(() => mocks.state.runtime),
  },
}));
// 【補足】アプリ本体（OpenTuiApp）の偽物。受け取った props を appProps に保存するだけで、
// 'ordinary-composer' という文字列を描画する（終了サマリー表示時にこれが消えることを確認できる）。
vi.mock('./opentui-app-shell.js', async () => {
  const { useSessionStats } = await import('../contexts/SessionContext.js');
  return {
    OpenTuiApp: (props: { renderMain?: () => unknown }) => {
      mocks.state.appProps = props;
      mocks.state.seedPromptCount = useSessionStats().seedPromptCount;
      return 'ordinary-composer';
    },
  };
});
// 【補足】トランスクリプト（会話履歴表示）の偽物。渡された items と props を記録し、各行のテキストを
// 改行区切りで描画する。終了サマリーにどの履歴行が渡ったかを確認するのに使う。
vi.mock('./transcript-view.js', () => ({
  OpenTuiTranscriptView: (props: { items: readonly LiveHistoryItem[] }) => {
    mocks.state.renderedQuitItems = props.items;
    mocks.state.transcriptViewProps = props;
    return props.items
      .map((item) => ('text' in item ? item.text : ''))
      .join('\n');
  },
}));
// 【補足】ライブターン管理フック useOpenTuiLiveTurn の偽物。LLM との実際の通信は行わず、state の値
// （items・streaming・waitingCalls など）をそのまま返す。渡された options は liveOptions に保存する。
// resetTranscript / applyEvent は、セッション再開時の履歴リプレイの順序を replayOrder に記録する。
vi.mock('./live-turn.js', async (importOriginal) => ({
  foldBatch: (await importOriginal<typeof import('./live-turn.js')>())
    .foldBatch,
  useOpenTuiLiveTurn: (options: unknown) => {
    mocks.state.liveOptions = options;
    return {
      ...mocks.state.foregroundShellControl,
      items: mocks.state.items,
      isCurrentHistory: mocks.state.isCurrentHistory,
      streaming: mocks.state.streaming,
      streamingCharsRef: { current: 0 },
      isReceivingContent: false,
      waitingCalls: mocks.state.waitingCalls,
      messageQueue: [],
      popQueue: () => null,
      submit: () => {},
      interrupt: mocks.state.interrupt,
      resetTranscript: (events: OpenTuiStreamEvent[]) => {
        mocks.state.replayOrder.push('reset');
        mocks.state.transcript = [...events];
      },
      applyEvent: mocks.state.applyEvent,
      settleWaitingCall: () => {},
    };
  },
}));
// 【補足】以下は起動処理の周辺（自動更新・ロガー・プリフェッチ・標準出力・cleanup 登録・終了処理・
// 起動前のキー入力の取り込み）を何もしない偽物にする。writeStderrLine は出力を stderrLines に、
// registerCleanup は登録された関数を cleanups に記録し、exitSession は呼ばれたかどうかだけ確認する。
vi.mock('../handleAutoUpdate.js', () => ({
  setUpdateHandler: () => ({ cleanup: () => {}, flush: () => {} }),
}));
vi.mock('../hooks/useLogger.js', () => ({
  useLogger: () => null,
}));
vi.mock('../../startup/startup-prefetch.js', () => ({
  startPostRenderPrefetches: () => {},
}));
vi.mock('../../utils/version.js', () => ({
  getCliVersion: async () => '1.0.0',
}));
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStderrLine: (line: string) => {
    mocks.state.stderrLines.push(line);
  },
  writeStdoutLine: () => {},
  writeStderrLineSafe: () => {},
}));
vi.mock('../../utils/cleanup.js', () => ({
  registerCleanup: (fn: () => void | Promise<void>) => {
    mocks.state.cleanups.push(fn);
    return () => {};
  },
}));
vi.mock('./exit-lifecycle.js', () => ({
  EXIT_CODE_INTERRUPT: 130,
  exitSession: vi.fn(),
}));
vi.mock('./early-input.js', () => ({
  drainCapturedInputAsText: () => '',
  injectCapturedInput: () => () => {},
  armCapturedInputInjection: () => () => {},
}));

import type { ReactElement } from 'react';
import { render, renderHook, screen } from '@testing-library/react';
import { act, cloneElement } from 'react';
import { exitSession } from './exit-lifecycle.js';
import * as sessionSwitch from './session-switch.js';
import { startOpenTuiUI } from './start-opentui-ui.js';
import {
  createCliRenderer,
  EditBufferRenderable,
  Renderable,
  TextBufferRenderable,
} from '@opentui/core';
import { foldLiveEvent } from './live-session-model.js';
import { stripAnsi } from './a11y-plain-text.js';
import { eraseLines } from './a11y-screen-reader.js';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import type { InitializationResult } from '../../core/initializer.js';

// 【補足】Config（CLI 全体の設定・サービスの入れ物）の偽物を作る。起動処理が呼ぶメソッドだけを用意する。
// authType 'none' は未認証状態（認証ダイアログが自動で開くケース）の再現に使う。
function buildConfig(authType: 'qwen-oauth' | 'none' = 'qwen-oauth'): Config {
  return {
    getSessionId: () => 'test-session-id',
    getResumedSessionData: () => undefined,
    getScreenReader: () => false,
    getTargetDir: () => '/tmp/project',
    getApprovalMode: () => 'default',
    isInteractive: () => false,
    getSdkMode: () => false,
    getAuthType: () => (authType === 'none' ? undefined : authType),
    getChatRecordingService: () => null,
    getLlmClient: () => ({ requestShutdown: () => {} }),
    isTelemetryInitializationDeferred: () => false,
    getHookSystem: () => null,
    getTranscriptPath: () => '/tmp/project/transcript.jsonl',
    initialize: vi.fn(async () => {}),
    trackSessionRegistration: vi.fn(),
    unregisterSessionRegistry: vi.fn(),
  } as unknown as Config;
}

// 【補足】LoadedSettings（ユーザー設定）の偽物。setValue（設定の保存）の呼び出しを記録する。
const setSetting = vi.fn();
const settings = {
  setValue: setSetting,
  merged: { ui: { hideWindowTitle: true } },
} as unknown as LoadedSettings;

describe('startOpenTuiUI fallback contract', () => {
  // 【補足】共有の mocks.state はテスト間で使い回されるため、毎回すべて初期値に戻す。
  beforeEach(() => {
    vi.mocked(execFile).mockReset();
    vi.mocked(execFileSync).mockReset().mockReturnValue('');
    setSetting.mockClear();
    mocks.state.sidecarRejects = false;
    mocks.state.cleanups = [];
    mocks.state.stderrLines = [];
    mocks.state.bootOrder = [];
    mocks.state.warmupRejects = false;
    mocks.state.waitingCalls = [];
    mocks.state.streaming = false;
    mocks.state.items = [];
    mocks.state.renderedQuitItems = null;
    mocks.state.transcriptViewProps = null;
    mocks.state.renderer.root = null;
    mocks.state.applyEvent.mockReset().mockImplementation((event) => {
      mocks.state.replayOrder.push(event.type);
      mocks.state.transcript.push(event);
    });
    mocks.state.interrupt.mockClear();
    mocks.state.appProps = null;
    mocks.state.seedPromptCount = null;
    mocks.state.liveOptions = null;
    mocks.state.keyboard = [];
    vi.mocked(exitSession).mockClear();
    mocks.state.transcript = [];
    mocks.state.replayOrder = [];
    mocks.state.renderer.destroy.mockClear();
    mocks.state.renderer.on.mockClear();
    mocks.state.renderer.off.mockClear();
    mocks.state.root.unmount.mockClear();
    mocks.state.root.render.mockClear();
    mocks.state.runtime.shutdown.mockClear();
    mocks.state.runtime.dualOutputBridge.finalizeAssistantMessage.mockClear();
  });

  // root.render is mocked, so the tree is never executed; the boot-computed
  // initialDialog is read straight off the captured SessionStatsProvider
  // element through the real VimModeProvider.
  //
  // 日本語
  // root.render はモックなので、渡されたツリーは実行されない。起動時に計算された initialDialog
  // （起動直後に自動で開くダイアログ）は、記録された SessionStatsProvider 要素から、本物の
  // VimModeProvider を経由して直接読み取る。
  function renderedInitialDialog(): unknown {
    const calls = mocks.state.root.render.mock.calls;
    const provider = calls[calls.length - 1]?.[0] as
      | {
          props?: {
            children?: {
              props?: { children?: { props?: Record<string, unknown> } };
            };
          };
        }
      | undefined;
    return provider?.props?.children?.props?.children?.props?.['initialDialog'];
  }

  // 【補足】startOpenTuiUI() で起動し、root.render に渡された React ツリーを testing-library で実際に描画して
  // から check を実行するヘルパー。check に渡される rerender() は、ツリーを複製して再描画させる関数で、
  // mocks.state を変えた後に「次のフレーム」を再現するのに使う。標準出力への書き込みは握りつぶし、
  // 最後に必ずアンマウントと復元を行う。
  async function withEntryApp(
    check: (rerender: () => void) => void | Promise<void>,
    config = buildConfig(),
    entrySettings: LoadedSettings = settings,
  ) {
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    let view: ReturnType<typeof render> | undefined;
    try {
      await startOpenTuiUI(
        config,
        entrySettings,
        [],
        '/tmp/project',
        {} as InitializationResult,
      );
      const tree = mocks.state.root.render.mock.calls.at(
        -1,
      )![0] as ReactElement<{
        children: ReactElement<{ children: ReactElement }>;
      }>;
      await act(async () => {
        view = render(tree);
      });
      await check(() => {
        const vim = tree.props.children;
        view!.rerender(
          cloneElement(
            tree,
            {},
            cloneElement(vim, {}, cloneElement(vim.props.children)),
          ),
        );
      });
    } finally {
      view?.unmount();
      write.mockRestore();
    }
  }

  // 【補足】ライブターンが持つフォアグラウンドシェルの制御（バックグラウンド化・入力送信・リサイズ等）が
  // そのまま App に渡されていること。
  it('passes the actual live-turn shell owner and every control action to the app', async () => {
    await withEntryApp(() => {
      expect(mocks.state.appProps).toMatchObject({
        foregroundShellControl: mocks.state.foregroundShellControl,
      });
    });
  });

  // 【補足】新規セッションでは履歴が空で、再開用のリプレイ（resetTranscript）が走らないこと。
  it('starts a fresh command history without a replay reset', async () => {
    await withEntryApp(() => {
      expect(mocks.state.appProps?.startupHistory).toEqual([]);
      expect(mocks.state.appProps?.isCurrentHistory).toBe(
        mocks.state.isCurrentHistory,
      );
      expect(mocks.state.replayOrder).not.toContain('reset');
    });
  });

  // 【補足】セッション再開時は、共有の初期化（config.initialize）が終わるまで UI 履歴の構築・ツールレジストリ参照・
  // 描画を保留すること。手順:
  //   1. 初期化 Promise を手動で解決/拒否できるようにしておく（release / reject）
  //   2. 起動後、メモリ圧監視が始まった時点では、まだ履歴構築・レジストリ参照・描画が行われていないことを確認
  //   3. resolve の場合: 初期化中に差し替えられた「正式な」再開データ（AUTHORITATIVE_RESULT）とツールメタデータを使って
  //      履歴が作られ、描画されること
  //   4. reject の場合: false を返し（ink にフォールバック）、描画せずに後始末をして、エラーを stderr に出すこと
  // 初期化前にツールレジストリへアクセスすると例外になり、古いデータで履歴を作ってしまうため、この順序が重要。
  it.each(['resolve', 'reject'] as const)(
    'waits for the shared init before resumed tool metadata: %s',
    async (outcome) => {
      const config = buildConfig();
      let release!: () => void;
      let reject!: (reason: Error) => void;
      const initialization = new Promise<void>((yes, no) => {
        release = yes;
        reject = no;
      });
      vi.mocked(config.initialize).mockReturnValue(initialization);
      let resumed = {
        filePath: '/tmp/project/transcript.jsonl',
        lastCompletedUuid: 'result-row',
        conversation: {
          sessionId: 'test-session-id',
          projectHash: 'project',
          startTime: '2026-10-23T00:00:00Z',
          lastUpdated: '2026-10-23T00:00:00Z',
          messages: [
            {
              uuid: 'call-row',
              parentUuid: null,
              sessionId: 'test-session-id',
              timestamp: '2026-10-23T00:00:00Z',
              cwd: '/tmp/project',
              version: 'test',
              type: 'assistant',
              provenance: 'assistant_output',
              message: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'resume-call',
                      name: 'read_file',
                      args: { file_path: '/tmp/project/owned' },
                    },
                  },
                ],
              },
            },
            {
              uuid: 'result-row',
              parentUuid: 'call-row',
              sessionId: 'test-session-id',
              timestamp: '2026-10-23T00:00:01Z',
              cwd: '/tmp/project',
              version: 'test',
              type: 'tool_result',
              provenance: 'tool_result',
              message: {
                role: 'user',
                parts: [
                  {
                    functionResponse: {
                      id: 'resume-call',
                      name: 'read_file',
                      response: { output: 'REAL_RESULT' },
                    },
                  },
                ],
              },
              toolCallResult: {
                callId: 'resume-call',
                status: 'success',
                resultDisplay: 'REAL_RESULT',
              },
            },
          ],
        },
      } as NonNullable<ReturnType<Config['getResumedSessionData']>>;
      let ready = false;
      const getTool = vi.fn(() => ({
        displayName: 'Ready registry metadata',
        build: () => ({ getDescription: () => 'actual resumed description' }),
      }));
      const registry = vi.fn(() => {
        if (!ready) throw new Error('tool registry not initialized');
        return { getTool };
      });
      Object.assign(config, {
        getResumedSessionData: () => resumed,
        getToolRegistry: registry,
        getGeminiClient: () => ({ isInitialized: () => false }),
      });
      const history = vi.spyOn(sessionSwitch, 'buildUiHistoryItems');
      mocks.state.runtime.startPressureMonitor.mockClear();
      const pending = startOpenTuiUI(
        config,
        settings,
        [],
        '/tmp/project',
        {} as InitializationResult,
      );
      try {
        await vi.waitFor(() =>
          expect(mocks.state.runtime.startPressureMonitor).toHaveBeenCalled(),
        );
        expect(config.initialize).toHaveBeenCalledOnce();
        expect(history).not.toHaveBeenCalled();
        expect(registry).not.toHaveBeenCalled();
        expect(mocks.state.root.render).not.toHaveBeenCalled();
        if (outcome === 'resolve') {
          // Real initialization can replace sessionData under the writer lease.
          // 本物の初期化処理は、書き込み権（writer lease）の取得中に sessionData を差し替えることがある。
          resumed = structuredClone(resumed);
          const authoritative = resumed.conversation.messages[1];
          authoritative.message!.parts![0].functionResponse!.response = {
            output: 'AUTHORITATIVE_RESULT',
          };
          authoritative.toolCallResult!.resultDisplay = 'AUTHORITATIVE_RESULT';
          ready = true;
          release();
          expect(await pending).toBe(true);
          expect(history).toHaveBeenCalledExactlyOnceWith(resumed, {
            config,
            settings,
          });
          expect(getTool).toHaveBeenCalledWith('read_file');
          expect(JSON.stringify(history.mock.results[0].value)).toContain(
            'Ready registry metadata',
          );
          expect(JSON.stringify(history.mock.results[0].value)).toContain(
            'AUTHORITATIVE_RESULT',
          );
          expect(JSON.stringify(history.mock.results[0].value)).not.toContain(
            'REAL_RESULT',
          );
          expect(mocks.state.root.render).toHaveBeenCalledOnce();
        } else {
          reject(new Error('owned shared initialization rejected'));
          expect(await pending).toBe(false);
          expect(history).not.toHaveBeenCalled();
          expect(mocks.state.root.render).not.toHaveBeenCalled();
          expect(mocks.state.root.unmount).toHaveBeenCalledOnce();
          expect(mocks.state.renderer.destroy).toHaveBeenCalledOnce();
          expect(mocks.state.runtime.shutdown).toHaveBeenCalledOnce();
          expect(mocks.state.stderrLines.join('\n')).toContain(
            'owned shared initialization rejected',
          );
        }
      } finally {
        release();
        await pending;
        history.mockRestore();
      }
    },
  );

  // 【補足】新規セッション（再開データなし）では、初期化の完了を待たずに画面を描画すること（起動を速くするため）。
  it('still paints a fresh session while shared initialization is held', async () => {
    const config = buildConfig();
    let release!: () => void;
    vi.mocked(config.initialize).mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    let settled = false;
    const pending = startOpenTuiUI(
      config,
      settings,
      [],
      '/tmp/project',
      {} as InitializationResult,
    ).then((value) => {
      settled = value;
      return value;
    });
    try {
      await vi.waitFor(() => expect(settled).toBe(true));
      expect(mocks.state.root.render).toHaveBeenCalledOnce();
      expect(config.initialize).toHaveBeenCalledOnce();
    } finally {
      release();
      await pending;
    }
  });

  // 【補足】再開データの読み込みが例外になったら、false を返して後始末し、エラーを stderr に出すこと。
  it('uses the existing startup fallback when resumed history cannot be read', async () => {
    const config = buildConfig();
    config.getResumedSessionData = () => {
      throw new Error('owned resume failure');
    };
    expect(
      await startOpenTuiUI(
        config,
        settings,
        [],
        '/tmp/project',
        {} as InitializationResult,
      ),
    ).toBe(false);
    expect(mocks.state.root.render).not.toHaveBeenCalled();
    expect(mocks.state.root.unmount).toHaveBeenCalledOnce();
    expect(mocks.state.renderer.destroy).toHaveBeenCalledOnce();
    expect(mocks.state.runtime.shutdown).toHaveBeenCalledOnce();
    expect(mocks.state.stderrLines.join('\n')).toContain(
      'owned resume failure',
    );
  });

  // 【補足】/vim（onToggleVim）で Vim モードが有効になり、設定 general.vimMode が保存され、フッター表示が NORMAL に
  // なること。Vim の NORMAL モードで Enter を押すと入力中の下書きが送信され、もう一度切り替えると無効に戻ることを確認する。
  it('wires /vim to the real provider, persistence and footer mode', async () => {
    await withEntryApp(async () => {
      expect(mocks.state.appProps?.vimMode).toBeUndefined();
      await act(async () => {
        expect(await mocks.state.appProps!.onToggleVim!()).toBe(true);
      });
      expect(setSetting).toHaveBeenCalledWith('User', 'general.vimMode', true);
      expect(mocks.state.appProps?.vimMode).toBe('NORMAL');
      const submitDraft = vi.fn(async () => {});
      mocks.state.appProps!.composerHandle!.current = {
        getText: () => 'owned draft',
        setText: () => {},
        submitDraft,
      };
      const owner = renderHook(() =>
        useTextBuffer({
          initialText: 'owned draft',
          viewport: { width: 40, height: 8 },
          isValidPath: () => false,
        }),
      );
      mocks.state.appProps!.vim!.buffer.current = owner.result.current;
      await act(async () => {
        expect(
          mocks.state.appProps!.vim!.handleInput({
            name: 'return',
            sequence: '\r',
            ctrl: false,
            meta: false,
            shift: false,
            paste: false,
          }),
        ).toBe(true);
      });
      expect(submitDraft).toHaveBeenCalledExactlyOnceWith('owned draft');

      await act(async () => {
        expect(await mocks.state.appProps!.onToggleVim!()).toBe(false);
      });
      expect(mocks.state.appProps?.vimMode).toBeUndefined();
    });
  });

  // 【補足】Vim の 'p'（貼り付け）でクリップボード（execFileSync のモックが 'X' を返す）の内容がカーソル位置に入り、
  // 「取り込み済み入力」の無効化（invalidateImportedInput）が 1 回呼ばれること。クリップボードが空なら何も変わらない。
  it('connects actual Vim paste import decisions to the current composer', async () => {
    const clipboard = vi.mocked(execFileSync).mockReturnValue('X');
    try {
      await withEntryApp(async () => {
        await act(async () => mocks.state.appProps!.onToggleVim!());
        const invalidateImportedInput = vi.fn();
        const owner = renderHook(() =>
          useTextBuffer({
            initialText: 'owned',
            viewport: { width: 40, height: 8 },
            isValidPath: () => false,
          }),
        );
        mocks.state.appProps!.composerHandle!.current = {
          getText: () => owner.result.current.text,
          setText: () => {},
          invalidateImportedInput,
        };
        mocks.state.appProps!.vim!.buffer.current = owner.result.current;
        const paste = () =>
          mocks.state.appProps!.vim!.handleInput({
            name: 'p',
            sequence: 'p',
            ctrl: false,
            meta: false,
            shift: false,
            paste: false,
          });
        await act(async () => {
          expect(paste()).toBe(true);
        });
        expect(owner.result.current.text).toBe('oXwned');
        expect(invalidateImportedInput).toHaveBeenCalledTimes(1);
        clipboard.mockReturnValue('');
        await act(async () => {
          expect(paste()).toBe(true);
        });
        expect(owner.result.current.text).toBe('oXwned');
        expect(invalidateImportedInput).toHaveBeenCalledTimes(1);
      });
    } finally {
      clipboard.mockReset().mockReturnValue('');
    }
  });

  // 【補足】/quit 時に終了サマリー（"Agent powering down. Goodbye!"、操作サマリー、経過時間）を表示し、
  // 約 100ms 後に 1 回だけ exitSession(config, 0) を呼ぶこと。%j はパラメータを JSON 表示する書式。
  // 「再開コマンドのヒント（qwen --resume ...）」は、会話記録が有効でプロンプトが 1 件以上あるときだけ表示する。
  // フェイクタイマー（vi.useFakeTimers）で時間を進め、99ms では終了せず 100ms で終了すること、
  // 2 回目以降の onQuit で二重に終了しないこと、渡したメッセージ配列を書き換えないことも確認する。
  it.each([
    { recording: true, promptCount: 1, resumeHint: true },
    { recording: true, promptCount: 0, resumeHint: false },
    { recording: false, promptCount: 1, resumeHint: false },
  ])(
    'shows supplied quit messages before the single drain: %j',
    async ({ recording, promptCount, resumeHint }) => {
      const requestShutdown = vi.fn();
      const config = {
        ...buildConfig(),
        getChatRecordingService: () => (recording ? {} : null),
        getLlmClient: () => ({ requestShutdown }),
      } as unknown as Config;
      const messages: HistoryItem[] = [
        { id: 41, type: 'user', text: '/quit' },
        { id: 42, type: 'quit', duration: '2m 3s' },
      ];
      vi.useFakeTimers();
      try {
        await withEntryApp(() => {
          act(() => mocks.state.seedPromptCount!(promptCount));
          const onQuit = mocks.state.appProps!.onQuit!;
          const history = [...mocks.state.transcript];
          act(() => onQuit(messages));
          expect(screen.queryByText('ordinary-composer')).toBeNull();
          const summary = screen.getByText(/Agent powering down\. Goodbye!/);
          expect(summary.textContent).toContain('/quit');
          expect(summary.textContent).toContain('Interaction Summary');
          expect(summary.textContent).toContain('Wall Time: 2m 3s');
          expect(
            summary.textContent?.includes('qwen --resume test-session-id'),
          ).toBe(resumeHint);
          expect(mocks.state.transcript).toEqual(history);
          expect(messages).toEqual([
            { id: 41, type: 'user', text: '/quit' },
            { id: 42, type: 'quit', duration: '2m 3s' },
          ]);
          expect(requestShutdown).toHaveBeenCalledOnce();
          expect(exitSession).not.toHaveBeenCalled();
          act(() => vi.advanceTimersByTime(99));
          act(() => onQuit([]));
          expect(exitSession).not.toHaveBeenCalled();
          act(() => vi.advanceTimersByTime(1));
          expect(exitSession).toHaveBeenCalledExactlyOnceWith(config, 0);
          act(() => onQuit(messages));
          act(() => vi.advanceTimersByTime(100));
          expect(exitSession).toHaveBeenCalledOnce();
        }, config);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】スクリーンリーダーモードでは、レンダラーの 'frame' イベントごとに新しく表示された行を標準出力へ書き出す
  // （読み上げソフト向け）。既に読み上げた '/quit' の行は、終了サマリーへ切り替わった後も 2 回目を出力しないこと。
  // 偽の Renderable ツリー（root → screen-reader-history → 各行）を組み立てて、出力回数を正規表現で数えている。
  it('announces an already rendered quit invocation once when Entry switches to the closing summary', async () => {
    const invocationId = 400;
    const echo = {
      type: 'user',
      text: '/quit',
      id: invocationId,
      sentToModel: false,
    } as const;
    mocks.state.items = [
      ...foldLiveEvent([], {
        type: 'user',
        text: echo.text,
        historyId: invocationId,
        canonicalHistoryItem: echo,
      }),
    ];
    const config = buildConfig();
    config.getScreenReader = () => true;
    const root = Object.create(Renderable.prototype) as Renderable;
    const history = Object.assign(Object.create(Renderable.prototype), {
      id: 'screen-reader-history',
      visible: true,
      isDestroyed: false,
      getChildren: () =>
        (mocks.state.renderedQuitItems ?? mocks.state.items).map(
          (item) =>
            Object.assign(Object.create(TextBufferRenderable.prototype), {
              id: `screen-reader-item-${item.kind}:${item.id}`,
              visible: true,
              isDestroyed: false,
              children: [],
              plainText: 'text' in item ? item.text : '',
            }) as Renderable,
        ),
    }) as Renderable;
    Object.assign(root, {
      id: 'root',
      visible: true,
      isDestroyed: false,
      children: [history],
    });
    mocks.state.renderer.root = root;
    vi.useFakeTimers();
    try {
      await withEntryApp(() => {
        const frame = mocks.state.renderer.on.mock.calls.find(
          ([name]) => name === 'frame',
        )![1] as () => void;
        const output = () =>
          vi
            .mocked(process.stdout.write)
            .mock.calls.map(([chunk]) => String(chunk))
            .join('');
        frame();
        expect(stripAnsi(output()).match(/^user: \/quit$/gm)).toHaveLength(1);
        const messages: HistoryItem[] = [
          { type: 'user', text: '/quit', id: 401 },
          { type: 'quit', duration: '1s', id: 402 },
        ];
        act(() =>
          Reflect.apply(mocks.state.appProps!.onQuit!, undefined, [
            messages,
            invocationId,
          ]),
        );
        frame();
        expect(
          stripAnsi(output()).match(/Agent powering down\. Goodbye!/g),
        ).toHaveLength(1);
        expect(stripAnsi(output()).match(/^user: \/quit$/gm)).toHaveLength(1);
        expect(messages[0].id).toBe(401);
      }, config);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】上と同様に、終了サマリーへ切り替わったときに、既に読み上げ済みのアシスタント応答を再度読み上げないこと。
  it('does not replay the spoken transcript when the closing summary mounts', async () => {
    const invocationId = 400;
    const echo = {
      type: 'user',
      text: '/quit',
      id: invocationId,
      sentToModel: false,
    } as const;
    mocks.state.items = [
      ...foldLiveEvent([], {
        type: 'user',
        text: echo.text,
        historyId: invocationId,
        canonicalHistoryItem: echo,
      }),
      {
        kind: 'assistant',
        id: 'as-live',
        text: 'The actual reply',
        streaming: false,
      },
    ];
    const config = buildConfig();
    config.getScreenReader = () => true;
    const root = Object.create(Renderable.prototype) as Renderable;
    const history = Object.assign(Object.create(Renderable.prototype), {
      id: 'screen-reader-history',
      visible: true,
      isDestroyed: false,
      getChildren: () =>
        (mocks.state.renderedQuitItems ?? mocks.state.items).map(
          (item) =>
            Object.assign(Object.create(TextBufferRenderable.prototype), {
              id: `screen-reader-item-${item.kind}:${item.id}`,
              visible: true,
              isDestroyed: false,
              children: [],
              plainText: 'text' in item ? item.text : '',
            }) as Renderable,
        ),
    }) as Renderable;
    Object.assign(root, {
      id: 'root',
      visible: true,
      isDestroyed: false,
      children: [history],
    });
    mocks.state.renderer.root = root;
    vi.useFakeTimers();
    try {
      await withEntryApp(() => {
        const frame = mocks.state.renderer.on.mock.calls.find(
          ([name]) => name === 'frame',
        )![1] as () => void;
        const output = () =>
          vi
            .mocked(process.stdout.write)
            .mock.calls.map(([chunk]) => String(chunk))
            .join('');
        frame();
        expect(
          stripAnsi(output()).match(/^assistant: The actual reply$/gm),
        ).toHaveLength(1);
        const messages: HistoryItem[] = [
          { type: 'user', text: '/quit', id: 401 },
          { type: 'gemini', text: 'The actual reply', id: 402, timestamp: 1 },
          { type: 'quit', duration: '1s', id: 403 },
        ];
        act(() =>
          Reflect.apply(mocks.state.appProps!.onQuit!, undefined, [
            messages,
            invocationId,
          ]),
        );
        frame();
        expect(
          stripAnsi(output()).match(/^assistant: The actual reply$/gm),
        ).toHaveLength(1);
        expect(
          stripAnsi(output()).match(/Agent powering down\. Goodbye!/g),
        ).toHaveLength(1);
        expect(stripAnsi(output()).match(/^user: \/quit$/gm)).toHaveLength(1);
      }, config);
    } finally {
      vi.useRealTimers();
    }
  });

  // The reseed matches spoken rows by rendered text, so the closing summary
  // must carry the live view's display options or every row that embeds them
  // is re-announced during the quit window.
  //
  // 日本語
  // 読み上げ済み行の再設定（reseed）は表示テキストで行を突き合わせる。そのため終了サマリーも、ライブ表示と同じ
  // 表示オプション（引数表示・タイムスタンプ等）で描画しなければならない。さもないと、それらを含む行がすべて
  // 終了待ちの間に再び読み上げられてしまう。
  it('renders the closing summary with the live transcript display options', async () => {
    const config = buildConfig();
    config.getScreenReader = () => true;
    mocks.state.waitingCalls = [{ callId: 'q1' }];
    vi.useFakeTimers();
    try {
      await withEntryApp(
        () => {
          act(() =>
            mocks.state.keyboard.at(-2)!({
              name: 'o',
              ctrl: true,
              preventDefault: () => {},
            }),
          );
          const live = (
            mocks.state.appProps!.renderMain!() as {
              props?: { children?: { props?: Record<string, unknown> } };
            }
          ).props!.children!.props!;
          act(() =>
            mocks.state.appProps!.onQuit!([
              { type: 'user', text: '/quit', id: 401 },
              { type: 'quit', duration: '1s', id: 402 },
            ]),
          );
          const closing = mocks.state.transcriptViewProps!;
          expect(closing).toEqual({ ...live, items: closing['items'] });
        },
        config,
        {
          merged: {
            ui: {
              hideWindowTitle: true,
              showToolCallArgs: true,
              showToolCallDetails: false,
              mouseTracking: false,
            },
            output: { showTimestamps: true },
            experimental: { mods: true },
          },
        } as unknown as LoadedSettings,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】読み上げ用の出力が端末幅（ここでは columns=40）で折り返されること。process.stdout.columns を
  // 一時的に上書きし、finally で元のプロパティ定義に戻している。
  it('wraps screen-reader announcements at the terminal width', async () => {
    const config = buildConfig();
    config.getScreenReader = () => true;
    const long = 'w'.repeat(120);
    mocks.state.items = [{ kind: 'user', id: 'wide', text: long }];
    const root = Object.create(Renderable.prototype) as Renderable;
    const history = Object.assign(Object.create(Renderable.prototype), {
      id: 'screen-reader-history',
      visible: true,
      isDestroyed: false,
      getChildren: () =>
        mocks.state.items.map(
          (item) =>
            Object.assign(Object.create(TextBufferRenderable.prototype), {
              id: `screen-reader-item-${item.kind}:${item.id}`,
              visible: true,
              isDestroyed: false,
              children: [],
              plainText: 'text' in item ? item.text : '',
            }) as Renderable,
        ),
    }) as Renderable;
    Object.assign(root, {
      id: 'root',
      visible: true,
      isDestroyed: false,
      children: [history],
    });
    mocks.state.renderer.root = root;
    const columnsDescriptor = Object.getOwnPropertyDescriptor(
      process.stdout,
      'columns',
    );
    Object.defineProperty(process.stdout, 'columns', {
      value: 40,
      configurable: true,
    });
    vi.useFakeTimers();
    try {
      await withEntryApp(() => {
        const frame = mocks.state.renderer.on.mock.calls.find(
          ([name]) => name === 'frame',
        )![1] as () => void;
        frame();
        const written = stripAnsi(
          vi
            .mocked(process.stdout.write)
            .mock.calls.map(([chunk]) => String(chunk))
            .join(''),
        );
        const announcement = /user:[^\n]*(?:\nw+)+/.exec(written);
        expect(announcement).not.toBeNull();
        const rows = announcement![0].split('\n');
        expect(rows.length).toBeGreaterThan(1);
        for (const row of rows) expect(row.length).toBeLessThanOrEqual(40);
        expect(rows.join('')).toBe(`user: ${long}`);
      }, config);
    } finally {
      vi.useRealTimers();
      if (columnsDescriptor)
        Object.defineProperty(process.stdout, 'columns', columnsDescriptor);
      else Reflect.deleteProperty(process.stdout, 'columns');
    }
  });

  // 【補足】/quit・/exit の入力エコーが描画される前に終了処理が来ても、終了サマリーに渡る行が
  // ライブ履歴の同じオブジェクト（同一 id・同一参照）であること。別オブジェクトになると二重に読み上げられる。
  it.each(['/quit', '/exit'])(
    'keeps the actual synchronous %s echo identity when quit arrives before a render',
    async (typed) => {
      const invocationId = 500;
      const config = buildConfig();
      config.getScreenReader = () => true;
      mocks.state.applyEvent.mockImplementation((event) => {
        mocks.state.items = [...foldLiveEvent(mocks.state.items, event)];
        return mocks.state.items;
      });
      vi.useFakeTimers();
      try {
        await withEntryApp(() => {
          const props = mocks.state.appProps!;
          const echo = {
            type: 'user',
            text: typed,
            id: invocationId,
            sentToModel: false,
          } as const;
          let actual: readonly LiveHistoryItem[] = [];
          act(() => {
            actual =
              props.onTranscriptEvent!({
                type: 'user',
                text: echo.text,
                historyId: invocationId,
                canonicalHistoryItem: echo,
              }) ?? [];
            Reflect.apply(props.onQuit!, undefined, [
              [
                { type: 'user', text: '/quit', id: 501 },
                { type: 'quit', duration: '1s', id: 502 },
              ],
              invocationId,
            ]);
          });
          const echoed = actual.find((item) => item.kind === 'user')!;
          const closing = mocks.state.renderedQuitItems!.find(
            (item) => item.kind === 'user',
          )!;
          expect(closing.id).toBe(echoed.id);
          expect(closing).toBe(echoed);
          expect(closing.kind === 'user' && closing.text).toBe(typed);
        }, config);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】呼び出し元の行 ID が無い、または存在しない ID の場合でも、渡された終了メッセージ（custom farewell）を
  // 失わずに終了サマリーへ表示すること。
  it.each([undefined, 999])(
    'preserves closing messages without an owned invocation identity (%s)',
    async (invocationItemId) => {
      const config = buildConfig();
      config.getScreenReader = () => true;
      const messages: HistoryItem[] = [
        { type: 'user', text: 'custom farewell', id: 601 },
        { type: 'quit', duration: '1s', id: 602 },
      ];
      vi.useFakeTimers();
      try {
        await withEntryApp(() => {
          act(() =>
            Reflect.apply(mocks.state.appProps!.onQuit!, undefined, [
              messages,
              invocationItemId,
            ]),
          );
          expect(mocks.state.renderedQuitItems).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: 'user',
                text: 'custom farewell',
                historyId: 601,
              }),
            ]),
          );
        }, config);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // 【補足】終了待ちタイマーの途中で入口コンポーネントがアンマウントされたら、タイマーを解除し exitSession を呼ばないこと。
  it('cancels the committed quit timer when the entry unmounts', async () => {
    const config = {
      ...buildConfig(),
      getLlmClient: () => ({ requestShutdown: vi.fn() }),
    } as unknown as Config;
    vi.useFakeTimers();
    try {
      await withEntryApp(() => {
        act(() =>
          mocks.state.appProps!.onQuit!([
            { id: 1, type: 'quit', duration: '1s' },
          ]),
        );
      }, config);
      act(() => vi.advanceTimersByTime(100));
      expect(exitSession).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】空のメッセージでの onQuit（設定変更による再起動など）は、サマリーもタイマーもなく即座に終了すること。
  it('exits an empty settings restart immediately without a summary or timer', async () => {
    await withEntryApp(() => {
      act(() => mocks.state.appProps!.onQuit!([]));
      expect(exitSession).toHaveBeenCalledOnce();
      expect(exitSession).toHaveBeenCalledWith(expect.anything(), 0);
      expect(screen.queryByText(/Agent powering down/)).toBeNull();
    });
  });

  // 【補足】ランタイムの dualOutputBridge（出力を別プロセス等にも二重に流す仕組み）がライブターンに渡されていること。
  it('passes the runtime bridge to the actual rendered live hook', async () => {
    await withEntryApp(() => {
      expect(mocks.state.liveOptions).toMatchObject({
        dualOutput: mocks.state.runtime.dualOutputBridge,
      });
    });
  });

  // 【補足】ライブターンから差し戻されたプロンプト（送信をキャンセルした入力など）を入力欄（composer）に戻すこと。
  // 入力欄がまだ無ければ handle.returned に保持し、あれば restoreSubmission で即座に復元する。
  it('hands a prompt the live turn returns to the composer, or keeps it until one mounts', async () => {
    await withEntryApp(() => {
      const handle = mocks.state.appProps!.composerHandle!;
      const onPromptReturned = (
        mocks.state.liveOptions as {
          onPromptReturned: (submission: { text: string }) => void;
        }
      ).onPromptReturned;
      handle.current = null;
      onPromptReturned({ text: 'held' });
      expect(handle.returned).toEqual({ text: 'held' });

      handle.returned = undefined;
      const restoreSubmission = vi.fn();
      handle.current = {
        getText: () => '',
        setText: vi.fn(),
        restoreSubmission,
      };
      onPromptReturned({ text: 'dropped' });
      expect(restoreSubmission).toHaveBeenCalledExactlyOnceWith({
        text: 'dropped',
      });
      expect(handle.returned).toBeUndefined();
    });
  });

  // 【補足】終了時の後始末の順序: アシスタント出力の確定（finalizeAssistantMessage）→ React ルートのアンマウント →
  // ランタイム停止。invocationCallOrder は vitest がモック呼び出しに振る通し番号で、呼び出し順の比較に使える。
  // 順序が逆だと、最後の応答が保存されずに失われる。
  it('flushes the assistant synchronously before renderer unmount and writer shutdown', async () => {
    await startOpenTuiUI(
      buildConfig(),
      settings,
      [],
      '/tmp/project',
      {} as InitializationResult,
    );
    await mocks.state.cleanups[0]();
    const finalize =
      mocks.state.runtime.dualOutputBridge.finalizeAssistantMessage;
    expect(finalize).toHaveBeenCalledOnce();
    expect(finalize.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.state.root.unmount.mock.invocationCallOrder[0],
    );
    expect(mocks.state.root.unmount.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.state.runtime.shutdown.mock.invocationCallOrder[0],
    );
  });

  // 【補足】Ctrl+D は入力欄が空のときだけ「終了の準備（arm）」になり、もう一度押すと終了する（2 回押しの確認）。
  // 入力中に押しても終了しないこと、キーを離した（release）イベントは数えないことも確認する。
  it('reads live composer text for Ctrl+D and only arms exit after it becomes empty', async () => {
    const config = buildConfig();
    await withEntryApp(() => {
      let text = 'draft';
      const handle = mocks.state.appProps?.composerHandle;
      expect(handle).toBeDefined();
      handle!.current = {
        getText: () => text,
        setText: (value) => {
          text = value;
        },
      };
      const press = (eventType = 'press') =>
        act(() => {
          mocks.state.keyboard.at(-1)!({ name: 'd', ctrl: true, eventType });
        });
      press();
      press();
      expect(exitSession).not.toHaveBeenCalled();
      handle!.current.setText('');
      press('release');
      press();
      expect(exitSession).not.toHaveBeenCalled();
      press();
      expect(exitSession).toHaveBeenCalledExactlyOnceWith(config, 0);
    }, config);
  });

  // 【補足】スラッシュコマンドの確定処理中は Ctrl+C / Ctrl+D を無視すること（途中終了で状態が壊れるのを防ぐ）。
  // 確定処理が終わった後は、1 回目で準備、2 回目でコマンドのキャンセルと終了が行われる。
  it.each(['c', 'd'])(
    'does not arm or exit on Ctrl+%s during a slash command commit',
    async (name) => {
      const config = buildConfig();
      await withEntryApp(() => {
        const gateway = mocks.state.appProps!.slashGateway!;
        const commit = vi
          .spyOn(gateway, 'isCommitInProgress')
          .mockReturnValue(true);
        vi.spyOn(gateway, 'isBusy').mockReturnValue(true);
        const cancel = vi.spyOn(gateway, 'cancel');
        const press = () =>
          act(() => mocks.state.keyboard.at(-1)!({ name, ctrl: true }));

        press();
        press();
        expect(exitSession).not.toHaveBeenCalled();
        expect(cancel).not.toHaveBeenCalled();

        commit.mockReturnValue(false);
        press();
        expect(exitSession).not.toHaveBeenCalled();
        expect(cancel).not.toHaveBeenCalled();
        press();
        expect(cancel).toHaveBeenCalledOnce();
        expect(exitSession).toHaveBeenCalledExactlyOnceWith(config, 0);
      }, config);
    },
  );

  // 【補足】Shift+Ctrl+C（端末によってはコピー操作）は終了準備にも承認待ちツールのキャンセルにも使わないこと。
  // その後の通常の Ctrl+C では、承認待ちがあれば 1 回目でそれをキャンセル（onConfirm）し、2 回目で終了する。
  it.each([false, true])(
    'does not arm exit or cancel a parked call on Shift+Ctrl+C (parked=%s)',
    async (parked) => {
      const config = buildConfig();
      const confirm = vi.fn(async () => {});
      if (parked)
        mocks.state.waitingCalls = [
          { callId: 'parked', confirmationDetails: { onConfirm: confirm } },
        ];
      await withEntryApp(() => {
        for (let i = 0; i < 2; i++)
          act(() =>
            mocks.state.keyboard.at(-1)!({
              name: 'c',
              ctrl: true,
              shift: true,
            }),
          );
        expect(exitSession).not.toHaveBeenCalled();
        expect(confirm).not.toHaveBeenCalled();
        expect(mocks.state.interrupt).not.toHaveBeenCalled();
        act(() => mocks.state.keyboard.at(-1)!({ name: 'c', ctrl: true }));
        expect(exitSession).not.toHaveBeenCalled();
        expect(confirm).toHaveBeenCalledTimes(parked ? 1 : 0);
        act(() => mocks.state.keyboard.at(-1)!({ name: 'c', ctrl: true }));
        expect(exitSession).toHaveBeenCalledExactlyOnceWith(config, 0);
        expect(confirm).toHaveBeenCalledTimes(parked ? 1 : 0);
      }, config);
    },
  );

  // 【補足】何もしていない（アイドル）状態では Ctrl+C / Ctrl+D を 2 回押すと終了コード 0 で終了すること。
  it.each(['c', 'd'] as const)(
    'exits idle keyboard confirmation with code 0: %s',
    async (name) => {
      const config = buildConfig();
      await withEntryApp(() => {
        act(() => mocks.state.keyboard.at(-1)!({ name, ctrl: true }));
        expect(exitSession).not.toHaveBeenCalled();
        expect(mocks.state.interrupt).not.toHaveBeenCalled();
        act(() => mocks.state.keyboard.at(-1)!({ name, ctrl: true }));
        expect(exitSession).toHaveBeenCalledExactlyOnceWith(config, 0);
      }, config);
    },
  );

  // 【補足】応答中（stream）や承認待ち（confirmation）のときは、1 回目の Ctrl+C / Ctrl+D はまず処理の中断
  // （interrupt または承認待ちのキャンセル）に使い、終了はしないこと。その後のキー入力で正常終了する。
  // stream-d では、応答終了後の再描画を挟んでから終了準備・終了が行われることを確認する。
  it.each([
    'stream-c',
    'stream-d',
    'confirmation-c',
    'confirmation-d',
  ] as const)(
    'preserves cancellation before confirmed graceful exit: %s',
    async (mode) => {
      const config = buildConfig();
      const confirm = vi.fn(async () => {});
      mocks.state.streaming = true;
      const parked = mode.startsWith('confirmation');
      if (parked)
        mocks.state.waitingCalls = [
          { callId: 'parked', confirmationDetails: { onConfirm: confirm } },
        ];
      await withEntryApp((rerender) => {
        const name = mode.endsWith('c') ? 'c' : 'd';
        act(() => mocks.state.keyboard.at(-1)!({ name, ctrl: true }));
        expect(exitSession).not.toHaveBeenCalled();
        expect(confirm).toHaveBeenCalledTimes(
          mode === 'confirmation-c' ? 1 : 0,
        );
        expect(mocks.state.interrupt).toHaveBeenCalledTimes(parked ? 0 : 1);
        if (mode === 'stream-d') {
          mocks.state.streaming = false;
          act(rerender);
          act(() => mocks.state.keyboard.at(-1)!({ name, ctrl: true }));
          expect(exitSession).not.toHaveBeenCalled();
        }
        act(() => mocks.state.keyboard.at(-1)!({ name, ctrl: true }));
        expect(exitSession).toHaveBeenCalledExactlyOnceWith(config, 0);
        expect(confirm).toHaveBeenCalledTimes(
          mode === 'confirmation-c' ? 1 : 0,
        );
      }, config);
    },
  );

  // 【補足】入力履歴（上キーで呼び出せる過去のプロンプト）には、実際にモデルへ送ったユーザー発言だけを渡すこと。
  // 送信されていない追加指示（sentToModel: false）や空白だけの行は除外し、重複は残す。
  it('feeds only real live prompt texts to the shell history owner', async () => {
    mocks.state.items = [
      { kind: 'user', id: '1', text: 'B' },
      { kind: 'user', id: '2', text: 'A' },
      { kind: 'user', id: '3', text: 'steer', sentToModel: false },
      { kind: 'user', id: '4', text: 'B' },
      { kind: 'user', id: '5', text: ' ' },
    ];
    await withEntryApp(() => {
      expect(mocks.state.appProps?.userMessages).toEqual(['B', 'A', 'B']);
    });
  });

  // 【補足】アシスタントや info の行だけが変わった場合は、プロンプト配列を作り直さず同じ参照を渡すこと
  // （toBe で同一性を確認）。ストリーミング中は毎フレーム行が変わるので、無駄な再描画を防ぐための最適化。
  it.each(['assistant', 'info'] as const)(
    'keeps projected prompt identity when only %s text changes',
    async (kind) => {
      const users: LiveHistoryItem[] = [
        { kind: 'user', id: 'u1', text: 'OLDER' },
        { kind: 'user', id: 'u2', text: 'NEWER' },
      ];
      const nonUser: LiveHistoryItem =
        kind === 'assistant'
          ? { kind, id: 'reply', text: 'first', streaming: true }
          : { kind, id: 'notice', text: 'first' };
      mocks.state.items = [...users, nonUser];
      mocks.state.streaming = true;
      await withEntryApp(async (rerender) => {
        const prompts = mocks.state.appProps!.userMessages;
        expect(prompts).toEqual(['OLDER', 'NEWER']);
        mocks.state.items = [...users, { ...nonUser, text: 'first next' }];
        await act(async () => rerender());
        expect(mocks.state.appProps!.userMessages).toEqual(['OLDER', 'NEWER']);
        expect(mocks.state.appProps!.userMessages).toBe(prompts);
      });
    },
  );

  // 【補足】ユーザー行の追加・recallText（呼び出し時に使う元テキスト）の変更・sentToModel の変更・順序の変更では、
  // プロンプト配列が新しく作り直されること。$change はパラメータのオブジェクトのプロパティを埋め込む書式。
  it.each([
    { change: 'user', expected: ['OLDER', 'NEWER', 'THIRD'] },
    { change: 'recallText', expected: ['EDITABLE OLDER', 'NEWER'] },
    { change: 'sentToModel', expected: ['NEWER'] },
    { change: 'order', expected: ['NEWER', 'OLDER'] },
  ] as const)(
    'updates projected prompts when $change changes',
    async ({ change, expected }) => {
      const older = { kind: 'user', id: 'u1', text: 'OLDER' } as const;
      const newer = { kind: 'user', id: 'u2', text: 'NEWER' } as const;
      mocks.state.items = [older, newer];
      await withEntryApp(async (rerender) => {
        const prompts = mocks.state.appProps!.userMessages;
        expect(prompts).toEqual(['OLDER', 'NEWER']);
        const next: Record<typeof change, LiveHistoryItem[]> = {
          user: [older, newer, { kind: 'user', id: 'u3', text: 'THIRD' }],
          recallText: [{ ...older, recallText: 'EDITABLE OLDER' }, newer],
          sentToModel: [{ ...older, sentToModel: false }, newer],
          order: [newer, older],
        };
        mocks.state.items = next[change];
        await act(async () => rerender());
        expect(mocks.state.appProps!.userMessages).toEqual(expected);
        expect(mocks.state.appProps!.userMessages).not.toBe(prompts);
      });
    },
  );

  // 【補足】ネイティブレンダラーが作れない（FFI が使えない環境など）ときは false を返し、
  // "falling back to ink" を表示し、後始末処理を登録しないこと。
  it('returns false when the renderer cannot be created', async () => {
    vi.mocked(createCliRenderer).mockRejectedValueOnce(
      new Error('no native FFI'),
    );
    const started = await startOpenTuiUI(
      buildConfig(),
      settings,
      [],
      '/tmp/project',
      {} as InitializationResult,
    );
    expect(started).toBe(false);
    expect(mocks.state.stderrLines[0]).toContain('falling back to ink');
    expect(mocks.state.cleanups).toHaveLength(0);
  });

  // 【補足】レンダラー生成後の起動処理（ここではサイドカーファイルの書き込み）が失敗したら、作成済みの
  // React ルート・レンダラー・ランタイムをすべて片付けてから false を返すこと。
  it('tears the renderer down and returns false when the boot body throws', async () => {
    mocks.state.sidecarRejects = true;
    mocks.state.runtime.writeRuntimeSidecar.mockRejectedValueOnce(
      new Error('disk exploded'),
    );
    const started = await startOpenTuiUI(
      buildConfig(),
      settings,
      [],
      '/tmp/project',
      {} as InitializationResult,
    );
    expect(started).toBe(false);
    expect(mocks.state.root.unmount).toHaveBeenCalled();
    expect(mocks.state.renderer.destroy).toHaveBeenCalled();
    expect(mocks.state.runtime.shutdown).toHaveBeenCalled();
    expect(mocks.state.stderrLines[0]).toContain('disk exploded');
    expect(mocks.state.cleanups).toHaveLength(0);
  });

  // 【補足】正常に起動したら true を返し、終了時の後始末処理を 3 つ以上登録し、セッション登録も行うこと。
  it('boots, arms the teardown cleanups, and returns true on success', async () => {
    const config = buildConfig();
    const started = await startOpenTuiUI(
      config,
      settings,
      [],
      '/tmp/project',
      {} as InitializationResult,
    );
    expect(started).toBe(true);
    expect(mocks.state.stderrLines).toHaveLength(0);
    expect(mocks.state.cleanups.length).toBeGreaterThanOrEqual(3);
    expect(config.trackSessionRegistration).toHaveBeenCalled();
  });

  // 【補足】スクリーンリーダーモードでは、レンダラーを画面に直接描かずメモリ上のバッファに描く設定
  // （bufferedOutput: 'memory'、メイン画面、マウス無効など）で作り、'frame' イベントを購読して読み上げ用テキストを出力する。
  // 終了時の後始末で、その購読が同じ関数で解除されることも確認する。
  it('connects the resolved screen-reader flag to the Native memory lane and removes its frame subscription', async () => {
    const config = buildConfig();
    config.getScreenReader = () => true;
    expect(
      await startOpenTuiUI(
        config,
        settings,
        [],
        '/tmp/project',
        {} as InitializationResult,
      ),
    ).toBe(true);
    expect(createCliRenderer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        bufferedOutput: 'memory',
        screenMode: 'main-screen',
        externalOutputMode: 'passthrough',
        useMouse: false,
        consoleMode: 'disabled',
        clearOnShutdown: false,
      }),
    );
    const subscription = mocks.state.renderer.on.mock.calls.find(
      ([name]) => name === 'frame',
    );
    expect(subscription).toBeDefined();
    const provider = mocks.state.root.render.mock.calls.at(
      -1,
    )![0] as ReactElement<{
      children: ReactElement<{
        children: ReactElement<{ screenReaderPresentation?: unknown }>;
      }>;
    }>;
    expect(
      provider.props.children.props.children.props.screenReaderPresentation,
    ).toBeDefined();
    for (const cleanup of mocks.state.cleanups) await cleanup();
    expect(mocks.state.renderer.off).toHaveBeenCalledWith(
      'frame',
      subscription![1],
    );
  });

  // 【補足】スクリーンリーダーモードで表示していた入力中の下書き（"Focused Prompt: ..." と "Cursor: ..." の 2 行）を、
  // 終了時に消去用のエスケープシーケンス（eraseLines(2)）で消すこと。残ると終了後の端末に下書きが残ってしまう。
  it('erases the screen-reader draft block during exit cleanup', async () => {
    const config = buildConfig();
    config.getScreenReader = () => true;
    const prompt = Object.assign(
      Object.create(EditBufferRenderable.prototype),
      {
        id: 'screen-reader-prompt',
        visible: true,
        isDestroyed: false,
        focused: true,
        plainText: 'half a draft',
        cursorOffset: 12,
        children: [],
        getTextRange: () => 'half a draft',
      },
    ) as Renderable;
    mocks.state.renderer.root = Object.assign(
      Object.create(Renderable.prototype),
      { id: 'root', visible: true, isDestroyed: false, children: [prompt] },
    ) as Renderable;
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    try {
      expect(
        await startOpenTuiUI(
          config,
          settings,
          [],
          '/tmp/project',
          {} as InitializationResult,
        ),
      ).toBe(true);
      const frame = mocks.state.renderer.on.mock.calls.find(
        ([name]) => name === 'frame',
      )![1] as () => void;
      const written = () =>
        write.mock.calls.map(([chunk]) => String(chunk)).join('');
      frame();
      expect(written()).toContain('Focused Prompt: half a draft\nCursor: 12');
      write.mockClear();
      for (const cleanup of mocks.state.cleanups) await cleanup();
      expect(written()).toContain(eraseLines(2));
    } finally {
      write.mockRestore();
    }
  });

  // 【補足】Ctrl+C（SIGINT）でレンダラーが勝手に終了しない設定（exitOnCtrlC: false）になっていること。
  // 2 回押しの確認はアプリ側で行うため。他の終了シグナル一覧も確認し、後始末の順序
  // （アンマウント → レンダラー破棄 → ランタイム停止）を検証する。
  it('leaves SIGINT confirmation to the application and destroys during exit cleanup', async () => {
    expect(
      await startOpenTuiUI(
        buildConfig(),
        settings,
        [],
        '/tmp/project',
        {} as InitializationResult,
      ),
    ).toBe(true);
    expect(createCliRenderer).toHaveBeenLastCalledWith(
      expect.objectContaining({
        exitOnCtrlC: false,
        exitSignals: [
          'SIGTERM',
          'SIGQUIT',
          'SIGABRT',
          'SIGHUP',
          'SIGPIPE',
          'SIGBREAK',
          'SIGBUS',
        ],
      }),
    );
    expect(mocks.state.renderer.destroy).not.toHaveBeenCalled();

    for (const cleanup of mocks.state.cleanups) await cleanup();

    expect(mocks.state.root.unmount).toHaveBeenCalledTimes(1);
    expect(mocks.state.renderer.destroy).toHaveBeenCalledTimes(1);
    expect(mocks.state.runtime.shutdown).toHaveBeenCalledTimes(1);
    expect(mocks.state.root.unmount.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.state.renderer.destroy.mock.invocationCallOrder[0],
    );
    expect(
      mocks.state.renderer.destroy.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.state.runtime.shutdown.mock.invocationCallOrder[0]);
  });

  // 【補足】起動時の認証状態に応じて、最初に開くダイアログ（initialDialog）が正しく決まること。3 つのケースを順に確認する:
  // 未認証 → 認証ダイアログ、起動時の認証エラー → エラーメッセージ付き認証ダイアログ、認証済み → 何も開かない。
  it('threads the boot auth auto-open into the shell (U-6)', async () => {
    // Unauthenticated: ink useAuth opens the dialog with no error message.
    // 未認証: ink の useAuth はエラーメッセージなしで認証ダイアログを開く。
    expect(
      await startOpenTuiUI(
        buildConfig('none'),
        settings,
        [],
        '/tmp/project',
        {} as InitializationResult,
      ),
    ).toBe(true);
    expect(mocks.state.stderrLines).toEqual([]);
    expect(renderedInitialDialog()).toEqual({ dialog: 'auth' });

    // Startup auth failure: ink useInitializationAuthError opens once with
    // the message; here it is one-shot by construction (computed at boot).
    // 起動時の認証失敗: ink の useInitializationAuthError はメッセージ付きで 1 回だけ開く。
    // ここでは起動時に 1 回計算するだけなので、構造上 1 回限りになる。
    expect(
      await startOpenTuiUI(buildConfig(), settings, [], '/tmp/project', {
        authError: 'Failed to login. Message: bad key',
        themeError: null,
        shouldOpenAuthDialog: false,
        memoryFileCount: 0,
      } as InitializationResult),
    ).toBe(true);
    expect(mocks.state.stderrLines).toEqual([]);
    expect(renderedInitialDialog()).toEqual({
      dialog: 'auth',
      initialError: 'Failed to login. Message: bad key',
    });

    // Authenticated and error-free: no auto-open.
    // 認証済みでエラーもない: 自動では何も開かない。
    expect(
      await startOpenTuiUI(
        buildConfig(),
        settings,
        [],
        '/tmp/project',
        {} as InitializationResult,
      ),
    ).toBe(true);
    expect(mocks.state.stderrLines).toEqual([]);
    expect(renderedInitialDialog()).toBeNull();
  });

  // The transcript itself is mocked away, so the two props Decision 36 adds are
  // read off the element the entry's own render seam returns: they are the only
  // production wiring of the parked-call marker and of the args setting. Both
  // are computed inside the entry component, which is why this case mounts the
  // captured tree — and why this file runs in jsdom — while every other case
  // here reads that tree's elements without executing them.
  //
  // 日本語
  // トランスクリプト自体はモックで置き換えられているので、Decision 36 で追加された 2 つの props は、入口コンポーネントの
  // 描画関数（renderMain）が返す要素から読み取る。この 2 つが、承認待ちツール呼び出しの目印と、引数表示の設定を
  // 本番コードで配線している唯一の箇所である。どちらも入口コンポーネントの内部で計算されるので、このケースでは
  // 記録したツリーを実際にマウントする（そのためこのファイルは jsdom で動かす）。他のケースはツリーの要素を
  // 実行せずに読むだけである。
  it('threads the parked call and the args setting into the transcript', async () => {
    mocks.state.waitingCalls = [{ callId: 'q1' }, { callId: 'q2' }];
    const raw = '<system-reminder>literal user text</system-reminder> workflow';
    const recalledPaste = `${raw}\npasted body`;
    mocks.state.items = [
      { kind: 'user', id: 'user', text: raw },
      {
        kind: 'user',
        id: 'pasted-user',
        text: '[Pasted Content 1200 chars]',
        recallText: recalledPaste,
      },
      { kind: 'info', id: 'info', text: 'machine context' },
    ];
    const started = await startOpenTuiUI(
      buildConfig(),
      {
        merged: {
          ui: {
            hideWindowTitle: true,
            showToolCallArgs: true,
            mouseTracking: false,
          },
        },
      } as unknown as LoadedSettings,
      [],
      '/tmp/project',
      {} as InitializationResult,
    );
    expect(started).toBe(true);

    // The entry mounts useTerminalFocus, which writes the ?1004 mode escape.
    // 入口コンポーネントは useTerminalFocus をマウントし、これが ?1004（フォーカス通知モード）のエスケープを書き出す。
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    const calls = mocks.state.root.render.mock.calls;
    render(calls[calls.length - 1]?.[0] as ReactElement);
    write.mockRestore();
    // renderMain draws the transcript inside a box, and the mocked JSX
    // runtime turns that box into a plain element, so the transcript's own
    // props sit one level below the returned element.
    //
    // 日本語
    // renderMain はトランスクリプトを box の中に描き、モックの JSX ランタイムはその box を普通の要素に変える。
    // そのため、トランスクリプト自身の props は返された要素の 1 段下にある。
    const main = mocks.state.appProps?.renderMain?.() as
      | { props?: { children?: { props?: Record<string, unknown> } } }
      | undefined;
    const props = main?.props?.children?.props;
    expect(props?.['awaitingCallId']).toBe('q1');
    expect(props?.['showToolCallArgs']).toBe(true);
    expect(props?.['mouseTracking']).toBe(false);
    expect(mocks.state.appProps?.userMessages).toEqual([raw, recalledPaste]);
    // The renderer takes no pointer events when the setting is off.
    // 設定がオフのとき、レンダラーはマウス（ポインター）イベントを受け取らない。
    expect(createCliRenderer).toHaveBeenLastCalledWith(
      expect.objectContaining({ useMouse: false }),
    );
  });

  // 【補足】Mod（ユーザーが追加する拡張機能）の初期化中に出た警告が、初回描画前でも失われず、再開した履歴の
  // リプレイ（reset → 履歴 → done）の後に info 行として表示されること。手順:
  //   1. ModSession.create をスパイし、初期化時に transcript 宛ての警告ログを出す偽物を返す
  //   2. サイドカー書き込みで Mod の準備完了（owner.ready）を待たせ、描画前に警告が出る状況を作る
  //   3. 描画後、リプレイ順序と Mod へ渡す描画入力（AbovePrompt の領域サイズ、応答中フラグ）を確認する
  //   4. アンマウント後に出たログはトランスクリプトに追加されないこと（購読が外れていること）を確認する
  it('retains pre-paint Mod warnings after restoring history and detaches on unmount', async () => {
    const config = buildConfig();
    config.isInteractive = () => true;
    const warning = 'tool.call and tool.check are not supported.';
    let host!: ModTerminalHost;
    const setRenderInput = vi.fn();
    const factory = vi
      .spyOn(ModSession, 'create')
      .mockImplementation((_config, _settings, output) => {
        host = output as ModTerminalHost;
        return {
          initialize: async () =>
            host.log(
              { to: 'transcript', text: warning },
              'fixture',
              config.getSessionId(),
            ),
          flushLogs: () => {},
          setRenderInput,
          close: async () => {},
        } as unknown as ModSession;
      });
    const owner = createInteractiveModSession(config, {
      merged: { experimental: { mods: true } },
    } as LoadedSettings)!;
    config.getResumedSessionData = () =>
      ({
        conversation: {
          sessionId: 'test-session-id',
          projectHash: 'project',
          startTime: '2026-10-21T00:00:00Z',
          lastUpdated: '2026-10-21T00:00:00Z',
          messages: [
            {
              uuid: 'restored',
              parentUuid: null,
              sessionId: 'test-session-id',
              timestamp: '2026-10-21T00:00:00Z',
              cwd: '/tmp/project',
              version: 'test',
              type: 'user',
              promptId: 'test-session-id########4',
              message: { role: 'user', parts: [{ text: 'restored history' }] },
            },
          ],
        },
      }) as ReturnType<Config['getResumedSessionData']>;
    mocks.state.runtime.writeRuntimeSidecar.mockImplementationOnce(async () => {
      await owner.ready;
    });
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    let view: ReturnType<typeof render> | undefined;
    try {
      expect(
        await startOpenTuiUI(
          config,
          settings,
          [],
          '/tmp/project',
          {} as InitializationResult,
        ),
      ).toBe(true);
      const calls = mocks.state.root.render.mock.calls;
      view = render(calls[calls.length - 1]?.[0] as ReactElement);
      expect(mocks.state.replayOrder).toEqual(['reset', 'info']);
      // The band's input, as Ink reports it; OpenTUI has no survey.
      // Mod の表示領域（band）への入力。ink が報告するのと同じ形。OpenTUI にはアンケート（survey）表示はない。
      expect(setRenderInput).toHaveBeenLastCalledWith(
        expect.objectContaining({
          component: 'AbovePrompt',
          viewport: { columns: 120, rows: 40, isFullscreen: false },
          props: expect.objectContaining({
            hasSurvey: false,
            isWorking: false,
            maxRows: 13,
            bodyColumns: 115,
          }),
        }),
      );
      // A turn in flight is working.
      // ターンが進行中なら「作業中（isWorking）」になる。
      mocks.state.streaming = true;
      const tree = calls[calls.length - 1]?.[0] as ReactElement<{
        children: ReactElement<{ children: ReactElement }>;
      }>;
      const vim = tree.props.children;
      act(() =>
        view!.rerender(
          cloneElement(
            tree,
            {},
            cloneElement(vim, {}, cloneElement(vim.props.children)),
          ),
        ),
      );
      expect(setRenderInput).toHaveBeenLastCalledWith(
        expect.objectContaining({
          props: expect.objectContaining({ isWorking: true }),
        }),
      );
      expect(mocks.state.appProps?.startupHistory).toEqual([
        expect.objectContaining({
          type: 'user',
          text: 'restored history',
          promptId: 'test-session-id########4',
        }),
      ]);
      expect(mocks.state.transcript).toEqual([
        {
          type: 'user',
          text: 'restored history',
          promptId: 'test-session-id########4',
          sentToModel: undefined,
          historyId: mocks.state.appProps?.startupHistory?.[0]?.id,
          canonicalHistoryItem: {
            id: mocks.state.appProps?.startupHistory?.[0]?.id,
            type: 'user',
            text: 'restored history',
            promptId: 'test-session-id########4',
          },
        },
        { type: 'done' },
        { type: 'info', text: `[Mod fixture] ${warning}` },
      ]);
      view.unmount();
      host.log(
        { to: 'transcript', text: 'after unmount' },
        'fixture',
        config.getSessionId(),
      );
      expect(mocks.state.transcript).toHaveLength(3);
    } finally {
      view?.unmount();
      await owner.close();
      factory.mockRestore();
      write.mockRestore();
    }
  });

  // 【補足】シェル AST パーサーのウォームアップが、レンダラー生成より先に行われること（bootOrder の補足を参照）。
  it('warms the shell AST parser before the renderer is created', async () => {
    expect(
      await startOpenTuiUI(
        buildConfig(),
        settings,
        [],
        '/tmp/project',
        {} as InitializationResult,
      ),
    ).toBe(true);
    expect(mocks.state.bootOrder).toEqual(['warmup', 'renderer']);
  });

  // 【補足】ウォームアップが失敗しても起動は続行し、エラーも表示しないこと（あくまで最適化のため）。
  it('still boots when the shell AST warm-up fails', async () => {
    mocks.state.warmupRejects = true;
    expect(
      await startOpenTuiUI(
        buildConfig(),
        settings,
        [],
        '/tmp/project',
        {} as InitializationResult,
      ),
    ).toBe(true);
    expect(mocks.state.bootOrder).toEqual(['warmup', 'renderer']);
    expect(mocks.state.stderrLines).toHaveLength(0);
  });
});
