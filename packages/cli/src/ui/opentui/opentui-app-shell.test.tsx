/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

/**
 * Wiring tests for the OpenTUI app shell (Batch 5 — backend composition root).
 *
 * The shell is kept real together with the pieces it composes — the concrete
 * {@link OpenTuiAppHost}, the {@link OpenTuiSlashGateway} routing gate, and the
 * {@link OpenTuiErrorBoundary}. Only the collaborators the shell delegates to
 * are stubbed: the slash dispatcher (so a submission resolves to a chosen
 * outcome without running a real command) and the child widgets it renders (the
 * dialog mount and the composer, reduced to string markers that also capture
 * their props). This asserts the seams the design names for this batch:
 *
 *  - composer input flows through the gateway and the outcome is applied:
 *    `open_dialog` swaps the composer for the dialog mount, `submit_prompt`
 *    reaches the live-turn seam, `quit` reaches the entry, a non-slash input
 *    (dispatcher returns false) is sent as a prompt, with pasted image paths
 *    forwarded as a structured argument rather than folded into the text;
 *  - a submission that arrives while a turn responds is held unless the command
 *    opted into running mid-turn, then replayed in order on the idle edge;
 *  - a prompt reaches the live-turn seam as typed, with the raw text also
 *    riding along as provenance — `@path` expansion belongs to the stream
 *    layer, so text queued mid-turn is expanded too;
 *  - a failed dispatcher initialization rejects later submissions with the
 *    recorded reason instead of misrouting to the model;
 *  - the confirmation bridge renders a real modal (shell / action) and the
 *    returned promise settles with the dialog's resolution, so a command can
 *    never hang waiting for a renderer;
 *  - the session re-key reaches the entry seam, or reports that no owner is
 *    wired to re-key the UI-side session state;
 *  - host history writes reach the live transcript as projected events and a
 *    host clear arrives as an empty reset;
 *  - user history rows drive the composer's history, and an error thrown in the
 *    subtree is caught by the boundary.
 *
 * 日本語
 * OpenTUI アプリシェルの配線（wiring）テスト（Batch 5 — バックエンドの合成ルート
 * （composition root））。
 *
 * シェル本体と、シェルが組み立てる部品 — 具象の {@link OpenTuiAppHost}、ルーティングの
 * 関門である {@link OpenTuiSlashGateway}、{@link OpenTuiErrorBoundary} — は本物のまま使う。
 * スタブにするのはシェルが処理を委譲する協力者だけ: スラッシュコマンドのディスパッチャ
 * （本物のコマンドを実行せずに、送信が任意の結果になるようにするため）と、シェルが描画する
 * 子ウィジェット（ダイアログマウントとコンポーザー。props を記録しつつ文字列マーカーに
 * 置き換える）。このバッチの設計が挙げる継ぎ目（seam）を次のように検証する:
 *
 *  - コンポーザーの入力がゲートウェイを通り、その結果が適用される:
 *    `open_dialog` ならコンポーザーがダイアログマウントに差し替わり、`submit_prompt` は
 *    ライブターン（live-turn）の継ぎ目に届き、`quit` はエントリーに届く。スラッシュでない入力
 *    （ディスパッチャが false を返す）はプロンプトとして送られ、貼り付けた画像パスは
 *    テキストに埋め込まずに構造化された引数として渡される。
 *  - ターンの応答中に届いた送信は、そのコマンドが「ターン中でも実行してよい」と宣言して
 *    いない限り保留され、アイドルに戻った瞬間に順番どおり再生される。
 *  - プロンプトは入力されたとおりの形でライブターンの継ぎ目に届き、生のテキストも出所情報
 *    （provenance）として一緒に渡る。`@path` の展開はストリーム層の責務なので、ターン中に
 *    キューに積まれたテキストも展開される。
 *  - ディスパッチャの初期化に失敗した場合、以後の送信はモデルへ誤送信されず、記録された
 *    理由で拒否される。
 *  - 確認ブリッジ（confirmation bridge）は本物のモーダル（shell / action）を描画し、
 *    返される Promise はダイアログの結果で確定する。描画側を待ってコマンドが永久に
 *    止まることはない。
 *  - セッションの再キー付け（re-key）がエントリーの継ぎ目に届く。UI 側のセッション状態を
 *    再キー付けする担当がいなければ、その旨を報告する。
 *  - ホスト（host）の履歴書き込みは投影済みイベントとしてライブのトランスクリプトに届き、
 *    ホストのクリアは空のリセットとして届く。
 *  - ユーザーの履歴行がコンポーザーの入力履歴になり、子ツリーで投げられたエラーは
 *    エラーバウンダリで捕捉される。
 */

// 【補足】このファイルの役割: packages/cli/src/ui/opentui/opentui-app-shell.tsx の
// OpenTuiApp（OpenTUI 版 TUI のルートコンポーネント）の結合寄りテスト。
// OpenTuiApp は start-opentui-ui.tsx から描画され、入力欄・スラッシュコマンド・
// ライブターン（モデル応答のストリーム）・各種確認ダイアログ・フッター等をつなぐ。
// テストの基本的な仕組み:
//   1. vi.hoisted() で共有の mocks.state を作り、vi.mock() で子ウィジェットや
//      ディスパッチャを差し替える。差し替えた部品は受け取った props を mocks.state に記録する。
//   2. @opentui/react の JSX ランタイムを React DOM 用に置き換え、jsdom 上で
//      @testing-library/react の render() で描画する（本物の端末描画はしない）。
//   3. コンポーザー（入力欄）の onSubmit を直接呼んで送信を再現し（submit()）、
//      ディスパッチャに渡ったテキストや描画結果を検証する。
// 先頭の `// @vitest-environment jsdom` は、このファイルだけ DOM 環境で実行する指定。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidElement, type ReactNode } from 'react';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { act, render, renderHook, screen } from '@testing-library/react';
import { OpenTuiApp } from './opentui-app-shell.js';
import {
  getDialogMaxHeight,
  STATIC_EXTRA_HEIGHT,
} from '../utils/layoutUtils.js';
import { STATUS_INDICATOR_WIDTH } from './messages.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  logoutCommand,
  upgradeCommand,
} from '../commands/subscription-commands.js';
import {
  CONTEXT_FILES_ANNOUNCEMENT_PREFIX,
  hasSlashCommandPathSeparator,
} from '../utils/commandUtils.js';
import {
  ApprovalMode,
  ToolConfirmationOutcome,
  getRuntimeContentGenerator,
  runWithRuntimeContentGenerator,
} from '@qwen-code/qwen-code-core';
import type { Config } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from '../../config/settings.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import { CommandKind, type SlashCommand } from '../commands/types.js';
import type { OpenTuiDispatchOutcome } from './commands-dispatch.js';
import { createOpenTuiCommandContext } from './commands-context.js';
import type { OpenTuiAppHost } from './opentui-host.js';
import type { StatusLineState } from '../hooks/useStatusLine.js';
import { MessageType, StreamingState, type HistoryItem } from '../types.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';
import type { LiveHistoryItem } from './live-session-model.js';
import {
  markApiHistoryPrompt,
  getApiHistoryPromptId,
} from '@qwen-code/qwen-code-core/services/session-api-history.js';
import type { Content } from '@google/genai';
import { historyCommand } from '../commands/historyCommand.js';
import { restoreCommand } from '../commands/restoreCommand.js';
import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import { LlmClient } from '@qwen-code/qwen-code-core/core/client.js';
import { livePromptEvents } from './live-session.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import type { useProjectHooksApproval } from '../hooks/use-project-hooks-approval.js';
import { useOpenTuiLiveTurn, type OpenTuiSubmitOptions } from './live-turn.js';
import {
  applyCollapsePolicyAndSummary,
  expandCollapsedHistory,
} from '../utils/resumeHistoryUtils.js';
import { projectHistoryToStreamEvents } from './item-projection.js';
import type { OpenTuiComposerSlot } from './input-submission.js';
import {
  CLIPBOARD_PASTE_FRAMING,
  framePasteExpansion,
} from '../utils/paste-placeholders.js';

// 【補足】vi.hoisted() の中身は import より前（vi.mock のファクトリより前）に評価される。
// vi.mock() のファクトリはファイル先頭へ巻き上げられるため、通常の const を参照すると
// 未初期化エラーになる。そこで、モックとテストの両方から触る可変状態をここにまとめる。
// state の各フィールドは「スタブの振る舞いを切り替えるスイッチ」か「スタブが受け取った
// props・呼び出しの記録」のどちらか。beforeEach で毎回リセットされる。
const mocks = vi.hoisted(() => {
  const state = {
    handleResult: undefined as unknown,
    modBand: undefined as unknown,
    handleResults: [] as unknown[],
    handledTyped: [] as unknown[],
    loadCommandsOverride: null as null | (() => Promise<readonly unknown[]>),
    loadRejects: false,
    useRealDispatcher: false,
    deferDuringStreaming: false,
    deferGate: null as null | ((text: string) => boolean | Promise<boolean>),
    handledTexts: [] as string[],
    host: null as unknown,
    /** One entry per dispatcher construction: churn means the host was rebuilt. （ディスパッチャ生成ごとに 1 件。件数が増える＝ホストが作り直された） */
    hosts: [] as unknown[],
    dispatcherConstructions: 0,
    cancelCommand: vi.fn(),
    inputProps: null as Record<string, unknown> | null,
    dialogProps: null as Record<string, unknown> | null,
    toolConfirmProps: null as Record<string, unknown> | null,
    extensionSettingProps: null as Record<string, unknown> | null,
    extensionChoiceProps: null as Record<string, unknown> | null,
    shellConfirmProps: null as Record<string, unknown> | null,
    actionConfirmProps: null as Record<string, unknown> | null,
    mcpApprovalProps: null as Record<string, unknown> | null,
    /** The gated-server queue the shell's approval hook reports. （シェルの承認フックが報告する、承認待ち MCP サーバーのキュー） */
    mcpQueue: [] as Array<Record<string, unknown>>,
    handleMcpApprovalSelect: vi.fn(),
    hooksApprovalProps: null as Record<string, unknown> | null,
    /** Hook lines the project hooks approval hook reports as pending. （プロジェクトフック承認フックが「承認待ち」として報告するフック行） */
    pendingHookLines: null as string[] | null,
    handleProjectHooksApprovalSelect: vi.fn(),
    hooksAddNotice: undefined as Parameters<typeof useProjectHooksApproval>[2],
    bannerProps: null as Record<string, unknown> | null,
    footerProps: null as Record<string, unknown> | null,
    statusLineState: null as StatusLineState | null,
    statusVimMode: undefined as string | undefined,
    worktree: null as null | {
      slug: string;
      worktreePath: string;
      worktreeBranch: string;
      originalCwd: string;
      originalBranch: string;
      originalHeadCommit: string;
    },
    loadingProps: null as Record<string, unknown> | null,
    keyboardHandlers: [] as Array<(key: unknown) => void>,
    exitInProgress: false,
    /** Runs while a dispatched command is still awaiting its outcome. （ディスパッチしたコマンドが結果を待っている最中に実行される） */
    onHandle: null as null | ((text: string) => void),
    /** Resolved immediately, so the drain never blocks on a shell lane. （即座に resolve するので、キュー消化がシェル実行レーンで止まらない） */
    executeUserShell: vi.fn(() => Promise.resolve()),
    /** Holds the dispatcher's busy slot on this text until released. （このテキストの処理中はディスパッチャを「処理中」のまま保持し、解放されるまで待たせる） */
    holdHandleOn: null as string | null,
    releaseHandle: null as null | (() => void),
    /** ink's AUTO entry notices, spied so the shell's call is observable. （Ink 版の AUTO モード開始通知。シェルが呼んだかを観測できるよう spy にしている） */
    emitAutoModeEntryNotices: vi.fn(),
  };
  // 【補足】@opentui/react の JSX ランタイムの代替。OpenTUI 独自の要素（'box'/'text'）を
  // DOM の div/span に変換し、文字列・数値・真偽値の props を data-p 属性に JSON で残す。
  // これにより jsdom 上で描画しつつ、レイアウト系 props（高さ・幅など）をテストから読める。
  // jsx / jsxs / jsxDEV はコンパイラが出力する JSX 変換関数の名前（React 17 以降の新 JSX 変換）。
  async function buildJsxRuntime() {
    const React = await import('react');
    const jsx = (
      type: unknown,
      props: { children?: unknown; key?: React.Key } | null,
      key?: React.Key,
    ) => {
      const config = key === undefined ? props : { ...props, key };
      const children = (config?.children ?? null) as React.ReactNode;
      // Layout props are what the structural tests read, and the DOM nodes this
      // mock maps to would drop them: keep the primitives as a JSON attribute.
      // 構造系のテストが読むのはレイアウト用 props だが、このモックが変換した先の DOM ノードでは
      // それらが失われてしまう。そこでプリミティブ値だけを JSON 属性として残しておく。
      const captured = JSON.stringify(
        Object.fromEntries(
          Object.entries(props ?? {}).filter(
            ([, v]) =>
              typeof v === 'string' ||
              typeof v === 'number' ||
              typeof v === 'boolean',
          ),
        ),
      );
      if (type === 'box' || type === 'text') {
        return React.createElement(
          type === 'box' ? 'div' : 'span',
          {
            ...(key === undefined ? {} : { key }),
            'data-p': captured,
          },
          children,
        );
      }
      return React.createElement(
        type as React.ElementType,
        {
          ...(config as Record<string, unknown>),
          'data-p': captured,
        },
        children,
      );
    };
    return { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: React.Fragment };
  }
  return { state, buildJsxRuntime };
});

// 【補足】OpenTUI の React バインディングを最小限に置き換える。useKeyboard に渡された
// キーハンドラは keyboardHandlers に溜め、テストから直接キー入力を流し込めるようにする。
// 端末サイズは 120x40 に固定（レイアウト計算の結果を決定的にするため）。
vi.mock('@opentui/react', () => ({
  useKeyboard: (handler: (key: unknown) => void) => {
    mocks.state.keyboardHandlers.push(handler);
  },
  useTerminalDimensions: () => ({ width: 120, height: 40 }),
  useRenderer: () => ({
    addInputHandler: () => {},
    removeInputHandler: () => {},
  }),
}));
vi.mock('@opentui/react/jsx-runtime', () => mocks.buildJsxRuntime());
vi.mock('@opentui/react/jsx-dev-runtime', () => mocks.buildJsxRuntime());
// 【補足】Qwen サブスクリプションのサインイン状態をテストごとに切り替えるためのモック。
const isSubscriptionSignedIn = vi.hoisted(() => vi.fn(() => false));
vi.mock('@qwen-code/qwen-code-core/qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    isSignedIn = isSubscriptionSignedIn;
    onChange = () => () => {};
  },
}));
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

// Slash dispatcher: a submission resolves to the next queued handleResults
// entry, or to handleResult when that queue is empty; the constructor captures
// the host so history can be driven from a test.
// スラッシュディスパッチャ: 送信は handleResults キューの先頭の値に解決され、キューが空なら
// handleResult に解決される。コンストラクタはホストを記録するので、テストから履歴を操作できる。
// 【補足】useRealDispatcher=true のテストだけ本物の OpenTuiSlashDispatcher を使う。
// holdHandleOn/releaseHandle は「コマンド処理中」の状態を任意の長さだけ保つための仕掛けで、
// 処理中に届いた別の送信がどう扱われるか（保留・再生）を検証するのに使う。
vi.mock('./commands-dispatch.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./commands-dispatch.js')>();
  class StubDispatcher {
    constructor(
      host: unknown,
      _services: unknown,
      commands: readonly unknown[],
    ) {
      mocks.state.host = host;
      mocks.state.hosts.push(host);
      mocks.state.dispatcherConstructions += 1;
      this._commands = commands;
    }
    _commands: readonly unknown[];
    get commands() {
      return this._commands;
    }
    async loadCommands() {
      if (mocks.state.loadRejects) throw new Error('registry exploded');
      if (mocks.state.loadCommandsOverride)
        this._commands = await mocks.state.loadCommandsOverride();
    }
    async mustDeferDuringStreaming(text: string) {
      const gate = mocks.state.deferGate;
      return gate ? gate(text) : mocks.state.deferDuringStreaming;
    }
    // The shell's entry tag asks this predicate; mirror the real rule.
    // シェルが入力の種別タグ付けでこの判定を使うので、本物と同じ規則を再現する。
    // 【補足】'/' か '?' で始まればスラッシュコマンド扱い。ただし `/usr/bin` のように
    // パス区切りを含むものはファイルパスとみなしてコマンド扱いしない。
    takesAsSlashCommand(text: string) {
      const trimmed = text.trim();
      if (!trimmed.startsWith('/') && !trimmed.startsWith('?')) {
        return false;
      }
      return !(
        trimmed.startsWith('/') && hasSlashCommandPathSeparator(trimmed)
      );
    }
    cancel() {
      mocks.state.cancelCommand();
      mocks.state.releaseHandle?.();
    }
    dispose() {}
    async handle(text: string, typed?: unknown) {
      if (
        mocks.state.holdHandleOn === text &&
        mocks.state.releaseHandle === null
      ) {
        await new Promise<void>((resolve) => {
          mocks.state.releaseHandle = resolve;
        });
      }
      mocks.state.handledTexts.push(text);
      mocks.state.handledTyped.push(typed);
      mocks.state.onHandle?.(text);
      const queued = mocks.state.handleResults;
      return queued.length > 0 ? queued.shift() : mocks.state.handleResult;
    }
  }
  return {
    OpenTuiSlashDispatcher: vi
      .fn()
      .mockImplementation(
        (
          ...args: ConstructorParameters<typeof actual.OpenTuiSlashDispatcher>
        ) => {
          if (!mocks.state.useRealDispatcher)
            return new StubDispatcher(...args);
          mocks.state.host = args[0];
          mocks.state.hosts.push(args[0]);
          mocks.state.dispatcherConstructions += 1;
          return new actual.OpenTuiSlashDispatcher(...args);
        },
      ),
  };
});

// 【補足】livePromptEvents は本物の実装のまま vi.fn で包み、呼び出し引数を検証できるようにする（spy）。
vi.mock('./live-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./live-session.js')>();
  return { ...actual, livePromptEvents: vi.fn(actual.livePromptEvents) };
});

// Child widgets: string markers that also record their props for assertions.
// 子ウィジェット: 文字列マーカーに置き換え、検証用に受け取った props も記録する。
// 【補足】例えば入力欄は 'input-prompt' という文字列を描画するだけになり、テストは
// screen.getByText('input-prompt') で「入力欄が表示されているか」を判定できる。
// 渡された onSubmit などのコールバックは mocks.state.inputProps 経由で直接呼べる。
vi.mock('./shell-mode.js', () => ({
  executeUserShell: mocks.state.executeUserShell,
}));
vi.mock('./opentui-dialog-mount.js', () => ({
  OpenTuiDialogMount: (props: Record<string, unknown>) => {
    mocks.state.dialogProps = props;
    const request = props['request'] as { dialog: string };
    return `dialog:${request.dialog}`;
  },
}));
vi.mock('./mod-band.js', () => ({
  OpenTuiModBand: ({
    band,
    maxRows,
  }: {
    band?: { tree: { children?: string[] } };
    maxRows: number;
  }) =>
    band ? (
      <span>{`mod-band:${band.tree.children?.[0]}:${maxRows}`}</span>
    ) : null,
}));
vi.mock('../hooks/use-mod-band.js', () => ({
  useModBand: () => mocks.state.modBand,
}));
vi.mock('./input-prompt.js', () => ({
  OpenTuiInputPrompt: (props: Record<string, unknown>) => {
    mocks.state.inputProps = props;
    return 'input-prompt';
  },
}));
vi.mock('./opentui-header.js', () => ({
  OpenTuiBanner: (props: Record<string, unknown>) => {
    mocks.state.bannerProps = props;
    return <span>banner</span>;
  },
}));
vi.mock('./opentui-footer.js', () => ({
  OpenTuiFooter: (props: Record<string, unknown>) => {
    mocks.state.footerProps = props;
    return <span>footer</span>;
  },
  OpenTuiLoadingIndicator: (props: Record<string, unknown>) => {
    mocks.state.loadingProps = props;
    return <span>loading-indicator</span>;
  },
}));
vi.mock('./dialogs-confirm.js', () => ({
  OpenTuiToolConfirmation: (props: Record<string, unknown>) => {
    mocks.state.toolConfirmProps = props;
    return 'tool-confirm';
  },
  OpenTuiShellConfirmation: (props: Record<string, unknown>) => {
    mocks.state.shellConfirmProps = props;
    return 'shell-confirm';
  },
  OpenTuiActionConfirmation: (props: Record<string, unknown>) => {
    mocks.state.actionConfirmProps = props;
    return (
      <>
        <span>action-confirm</span>
        <span>{props['prompt'] as ReactNode}</span>
      </>
    );
  },
  OpenTuiMcpApprovalDialog: (props: Record<string, unknown>) => {
    mocks.state.mcpApprovalProps = props;
    return 'mcp-approval';
  },
  OpenTuiProjectHooksApprovalDialog: (props: Record<string, unknown>) => {
    mocks.state.hooksApprovalProps = props;
    return 'hooks-approval';
  },
}));
vi.mock('./ExtensionAcquisition.js', () => ({
  ExtensionPluginChoice: (props: Record<string, unknown>) => {
    mocks.state.extensionChoiceProps = props;
    const permission = props['permission'] as { marketplace: { name: string } };
    return <span>{`extension-choice:${permission.marketplace.name}`}</span>;
  },
  ExtensionSettingInput: (props: Record<string, unknown>) => {
    mocks.state.extensionSettingProps = props;
    const permission = props['permission'] as { setting: { name: string } };
    return <span>{`extension-setting:${permission.setting.name}`}</span>;
  },
}));
// 【補足】MCP サーバー承認・プロジェクトフック承認のフックは、mocks.state のキューや
// 保留行の有無だけで「ダイアログを開くか」を決めるよう単純化している。
vi.mock('../hooks/useMcpApproval.js', () => ({
  useMcpApproval: () => ({
    isMcpApprovalDialogOpen: mocks.state.mcpQueue.length > 0,
    currentMcpApproval: mocks.state.mcpQueue[0],
    pendingMcpApprovals: mocks.state.mcpQueue,
    mcpApprovalRemaining: Math.max(0, mocks.state.mcpQueue.length - 1),
    handleMcpApprovalSelect: mocks.state.handleMcpApprovalSelect,
  }),
}));
vi.mock('../hooks/use-project-hooks-approval.js', () => ({
  useProjectHooksApproval: (
    _config: unknown,
    _settings: unknown,
    addNotice?: Parameters<typeof useProjectHooksApproval>[2],
  ) => {
    mocks.state.hooksAddNotice = addNotice;
    return {
      isProjectHooksApprovalDialogOpen: mocks.state.pendingHookLines !== null,
      pendingProjectHooks: mocks.state.pendingHookLines
        ? { hooks: {}, lines: mocks.state.pendingHookLines }
        : undefined,
      handleProjectHooksApprovalSelect:
        mocks.state.handleProjectHooksApprovalSelect,
    };
  },
}));
vi.mock('./exit-lifecycle.js', () => ({
  isExitInProgress: () => mocks.state.exitInProgress,
}));
vi.mock('../hooks/useAutoAcceptIndicator.js', () => ({
  emitAutoModeEntryNotices: mocks.state.emitAutoModeEntryNotices,
}));
vi.mock('../hooks/useWorktreeSession.js', () => ({
  useWorktreeSession: () => mocks.state.worktree,
}));
vi.mock('../hooks/useGitBranchName.js', () => ({
  useGitBranchName: () => 'current-branch',
}));
vi.mock('../hooks/useStatusLine.js', () => ({
  useStatusLineState: ({
    state,
    vimMode,
  }: {
    state: StatusLineState;
    vimMode?: string;
  }) => {
    mocks.state.statusLineState = state;
    mocks.state.statusVimMode = vimMode;
    return {
      lines: [],
      useThemeColors: true,
      respectUserColors: false,
      hideContextIndicator: false,
    };
  },
}));

// 【補足】以下はテスト共通のフィクスチャ。Config は必要なゲッターだけを持つ偽オブジェクトを
// `as unknown as Config` で型を合わせて渡す（TypeScript の構造的型付けを二重キャストで回避する
// 定番の書き方。Java の強制キャストに近いが実行時チェックは無い）。
const extensionManager = {
  setRequestConsent: vi.fn(),
  setRequestSetting: vi.fn(),
  setRequestChoicePlugin: vi.fn(),
};
const CONFIG = {
  getResumedSessionData: () => undefined,
  getAuthType: () => 'openai',
  getExtensionManager: () => extensionManager,
  getSessionId: () => 'test-session',
  getContextFilePaths: () => [],
  getAccessibility: () => ({}),
  getTargetDir: () => '/repo',
  getModel: () => 'session-model',
  onModelChange: () => () => {},
  setSubscriptionPlan: () => {},
} as unknown as Config;
const SETTINGS = { merged: {} } as unknown as LoadedSettings;
const getSessionStats = () => ({}) as unknown as SessionStatsState;

// 【補足】Parameters<typeof F>[0] は関数 F の第 1 引数の型を取り出す TypeScript のユーティリティ型。
// renderApp() は既定 props に overrides を上書きして OpenTuiApp を描画するヘルパー。
// Partial<AppProps> は全プロパティを省略可能にした型。
type AppProps = Parameters<typeof OpenTuiApp>[0];
function renderApp(overrides: Partial<AppProps> = {}) {
  const props: AppProps = {
    config: CONFIG,
    settings: SETTINGS,
    logger: null,
    commands: [] as readonly SlashCommand[],
    getSessionStats,
    ...overrides,
  };
  return render(<OpenTuiApp {...props} />);
}

/** Flush the mount effect so the gateway attaches (or records init failure). （マウント時の effect を流し切り、ゲートウェイを接続させる（または初期化失敗を記録させる）） */
// 【補足】act() の中で Promise を 1 回待つことで、useEffect とその中の非同期処理
// （コマンド読み込みなど）のマイクロタスクを進め、React の状態更新を反映させる。
async function settle() {
  await act(async () => {
    await Promise.resolve();
  });
}

/** Run one composer submission and flush the async dispatch. （コンポーザーからの送信を 1 回行い、非同期ディスパッチを流し切る） */
// 【補足】入力欄スタブが記録した onSubmit(text, imagePaths, metadata) を直接呼ぶ。
// metadata を省略すると「表示テキスト＝入力テキスト」の通常入力として送る。
async function submit(
  text: string,
  imagePaths?: string[],
  metadata?: Pick<
    OpenTuiSubmitOptions,
    'displayText' | 'humanInput' | 'pasteExpansions' | 'restoredDraft'
  >,
): Promise<void> {
  const onSubmit = mocks.state.inputProps?.['onSubmit'] as (
    t: string,
    i?: string[],
    metadata?: OpenTuiSubmitOptions,
  ) => void;
  await act(async () => {
    onSubmit(
      text,
      imagePaths,
      metadata ?? { displayText: text, humanInput: { text } },
    );
    await Promise.resolve();
  });
}

// 【補足】メインのテストスイート。OpenTuiApp を描画し、入力 → ゲートウェイ → ディスパッチャ →
// 結果の適用（ダイアログ表示・プロンプト送信・終了など）という配線全体を検証する。
// beforeEach で mocks.state のスイッチと記録をすべて初期値に戻し、テスト間の干渉を防ぐ。
describe('OpenTuiApp shell wiring', () => {
  beforeEach(() => {
    isSubscriptionSignedIn.mockReturnValue(false);
    mocks.state.handleResult = { kind: 'handled' };
    mocks.state.handleResults.length = 0;
    mocks.state.loadCommandsOverride = null;
    mocks.state.loadRejects = false;
    mocks.state.useRealDispatcher = false;
    mocks.state.deferDuringStreaming = false;
    mocks.state.deferGate = null;
    mocks.state.handledTexts.length = 0;
    mocks.state.handledTyped.length = 0;
    mocks.state.host = null;
    mocks.state.hosts.length = 0;
    mocks.state.dispatcherConstructions = 0;
    mocks.state.cancelCommand.mockClear();
    mocks.state.inputProps = null;
    mocks.state.dialogProps = null;
    mocks.state.toolConfirmProps = null;
    mocks.state.shellConfirmProps = null;
    mocks.state.actionConfirmProps = null;
    mocks.state.mcpApprovalProps = null;
    mocks.state.mcpQueue.length = 0;
    mocks.state.handleMcpApprovalSelect.mockClear();
    mocks.state.hooksApprovalProps = null;
    mocks.state.pendingHookLines = null;
    mocks.state.hooksAddNotice = undefined;
    mocks.state.handleProjectHooksApprovalSelect.mockClear();
    mocks.state.bannerProps = null;
    mocks.state.footerProps = null;
    mocks.state.loadingProps = null;
    mocks.state.keyboardHandlers.length = 0;
    mocks.state.exitInProgress = false;
    mocks.state.onHandle = null;
    mocks.state.holdHandleOn = null;
    mocks.state.releaseHandle = null;
    mocks.state.executeUserShell.mockClear();
  });

  afterEach(() => {
    mocks.state.executeUserShell.mockImplementation(() => Promise.resolve());
  });

  // 【補足】Qwen サブスクリプションでサインイン済みのとき、入力欄の placeholder に /usage の案内が出る一方、
  // 「Try: /usage /status …」というヒント行は表示しないこと、かつ /usage 自体は普通に
  // ディスパッチャへ届くことを確認する（ヒント行を消しても機能は失われないことの保証）。
  it('keeps subscription commands working without the composer hint row', async () => {
    isSubscriptionSignedIn.mockReturnValue(true);
    renderApp({
      config: { ...CONFIG, getAuthType: () => 'qwen-subscription' } as Config,
    });
    await settle();
    expect(mocks.state.inputProps?.['placeholder']).toBe(
      '  Type your request, or /usage',
    );
    expect(document.body.textContent).not.toContain('Try:');
    expect(document.body.textContent).not.toContain(
      '/usage  /status  /upgrade  /logout',
    );
    expect(screen.getByText('footer')).toBeTruthy();
    await submit('/usage');
    expect(mocks.state.handledTexts).toEqual(['/usage']);
  });

  // 【補足】auth ダイアログ経由でログインし、成功通知が入り、さらに 1 ターン応答した後でも
  // ヒント行が復活しないことを確認する。streaming を true→false に切り替える rerender で
  // 「ターンの開始と終了」を擬似的に再現している。
  it('keeps hints absent after login and a response', async () => {
    const config = {
      ...CONFIG,
      getAuthType: () => 'qwen-subscription',
    } as Config;
    const props = {
      config,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
    };
    const ui = render(
      <OpenTuiApp {...props} initialDialog={{ dialog: 'auth' }} />,
    );
    await settle();
    act(() => {
      isSubscriptionSignedIn.mockReturnValue(true);
      (mocks.state.host as OpenTuiAppHost).addItem(
        {
          type: 'info',
          text: 'new login',
          presentation: 'subscription-success',
        },
        Date.now(),
      );
      (mocks.state.dialogProps?.['onClose'] as () => void)();
    });
    await settle();
    expect(document.body.textContent).not.toContain('Try:');
    ui.rerender(<OpenTuiApp {...props} streaming />);
    await settle();
    ui.rerender(<OpenTuiApp {...props} streaming={false} />);
    await settle();
    expect(document.body.textContent).not.toContain('Try:');
    expect(screen.getByText('footer')).toBeTruthy();
    ui.unmount();
  });

  // 【補足】/restore（チェックポイント復元）の実行中に、競合する別リクエストが割り込めないことを検証する。
  // 本物のディスパッチャ・restoreCommand・useOpenTuiLiveTurn を使い、ファイル履歴の rewind を
  // heldRestore で保留させて「復元の最中」を作る。kind ごとの意味:
  //   - control: 事前のターンなしで復元だけ行う基準ケース
  //   - retry  : 失敗したターンの後で復元し、復元中の「再試行（onRetry）」が無視されること
  //   - image  : ストリーミング中に /restore を送り、ターン終了後に復元が始まること、
  //              復元中に送った画像付きプロンプトが受け付けられないこと
  // 最後に、復元完了後にチェックポイントの API 履歴・UI 履歴へ置き換わり、記録されていた
  // ツール呼び出し（read_file）が 1 回だけ再実行（replay）されることを確認する。
  // 復元中に別ターンが走ると、復元した履歴と新しい応答が混ざって会話が壊れるため重要。
  it.each(['control', 'retry', 'image'] as const)(
    'restores once without admitting a competing %s request',
    async (kind) => {
      const originalLive =
        await vi.importActual<typeof import('./live-session.js')>(
          './live-session.js',
        );
      const scratch = mkdtempSync(join(tmpdir(), 'restore-admission-'));
      try {
        let releaseRestore!: () => void;
        const heldRestore = new Promise<void>((resolve) => {
          releaseRestore = resolve;
        });
        let releaseFirst: (() => void) | undefined;
        let owner!: ReturnType<typeof useOpenTuiLiveTurn>;
        let coreHistory: Content[] = [];
        let turnCount = 0;
        const completed: number[] = [];
        const replay = vi.fn(() => true);
        const rewind = vi.fn(async () => {
          await heldRestore;
          return { filesChanged: [], filesFailed: [] };
        });
        const config = makeFakeConfig({});
        config.getFileCheckpointingEnabled = () => true;
        config.getShellExecutionSandbox = () => undefined;
        config.getContextFilePaths = () => [];
        config.storage.getProjectTempCheckpointsDir = () => scratch;
        config.getChatRecordingService = () =>
          ({ recordSlashCommand: vi.fn() }) as unknown as ReturnType<
            Config['getChatRecordingService']
          >;
        config.getFileHistoryService = () =>
          ({ rewind }) as unknown as ReturnType<
            Config['getFileHistoryService']
          >;
        config.getFileReadCache = () =>
          ({ clear: vi.fn() }) as unknown as ReturnType<
            Config['getFileReadCache']
          >;
        config.getMemoryManager = () =>
          ({
            invalidatePendingExtract: vi.fn(),
            restoreMemoryBodiesPresentInHistory: vi.fn(),
          }) as unknown as ReturnType<Config['getMemoryManager']>;
        config.clearActiveTodoReminders = vi.fn();
        const client = new LlmClient(config);
        const chat = {
          setHistory(history: Content[]) {
            coreHistory = history;
          },
          getHistory: () => coreHistory,
          getHistoryShallow: () => coreHistory,
        };
        const getChat = vi
          .spyOn(client, 'getChat')
          .mockReturnValue(chat as ReturnType<LlmClient['getChat']>);
        const setHistory = vi.spyOn(client, 'setHistory');
        config.getLlmClient = () => client;
        let view: ReturnType<typeof render> | undefined;
        let pendingRestore: Promise<boolean> | undefined;
        try {
          const checkpointApi: Content[] = [
            { role: 'user', parts: [{ text: 'checkpoint-model' }] },
          ];
          const checkpointUi: HistoryItem[] = [
            { id: 800, type: 'user', text: 'checkpoint-ui', sentToModel: true },
          ];
          const toolArgs = { absolute_path: join(scratch, 'owned.txt') };
          writeFileSync(
            join(scratch, 'owned.json'),
            JSON.stringify({
              promptId: 'checkpoint-prompt',
              history: checkpointUi,
              clientHistory: checkpointApi,
              promptIds: ['checkpoint-prompt'],
              toolCall: { name: 'read_file', args: toolArgs },
            }),
          );
          const imagePath = join(scratch, 'image.png');
          writeFileSync(
            imagePath,
            Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF0cAAAAASUVORK5CYII=',
              'base64',
            ),
          );
          // 【補足】モデル通信の代わりのフェイク。AsyncGenerator（async function*）でストリームイベントを
          // yield する。image の 1 ターン目は releaseFirst が呼ばれるか中断されるまで待機し、
          // 「応答中」の状態を作る。retry の 1 ターン目はエラーイベントを返して失敗ターンを作る。
          vi.mocked(livePromptEvents).mockImplementation(
            async function* (
              _config,
              prompt,
              signal,
              options,
            ): AsyncGenerator<OpenTuiStreamEvent> {
              const turn = ++turnCount;
              options?.onPreparedRequest?.({
                content: prompt,
                inlineModelOverride: false,
              });
              if (kind === 'image' && turn === 1) {
                await new Promise<void>((resolve) => {
                  releaseFirst = resolve;
                  signal?.addEventListener('abort', () => resolve(), {
                    once: true,
                  });
                });
              }
              if (signal?.aborted) return;
              if (kind === 'retry' && turn === 1) {
                yield { type: 'error', text: 'failed seed request' };
              } else {
                coreHistory.push({
                  role: 'model',
                  parts: [{ text: `answer-${turn}` }],
                });
                yield { type: 'text', delta: `answer-${turn}` };
                yield { type: 'done' };
              }
              completed.push(turn);
            },
          );
          mocks.state.useRealDispatcher = true;
          const commands = [restoreCommand(config)!];
          // 【補足】本物のライブターンフック（useOpenTuiLiveTurn）と OpenTuiApp をつなぐテスト用コンポーネント。
          // 本番では start-opentui-ui.tsx 側がこの配線を行う。
          function Harness() {
            owner = useOpenTuiLiveTurn({ config });
            return (
              <OpenTuiApp
                config={config}
                settings={SETTINGS}
                logger={null}
                commands={commands}
                getSessionStats={getSessionStats}
                historyItems={owner.items}
                streaming={owner.streaming}
                onTranscriptEvent={owner.applyEvent}
                onTranscriptReset={owner.resetTranscript}
                onInputProcessed={owner.notifyInputProcessed}
                onRetryPrompt={owner.retryLastPrompt}
                onSubmitPrompt={owner.submit}
                onScheduleTool={replay}
                isCurrentHistory={owner.isCurrentHistory}
                onInterrupt={owner.interrupt}
                messageQueue={owner.messageQueue}
                onPopQueue={owner.popQueue}
              />
            );
          }
          const input = () =>
            mocks.state.inputProps!['onSubmit'] as (
              text: string,
              images?: string[],
              options?: OpenTuiSubmitOptions,
            ) => Promise<boolean>;
          view = render(<Harness />);
          await settle();
          if (kind !== 'control') {
            await act(async () => {
              expect(await input()('seed-request')).toBe(true);
            });
            await vi.waitFor(() => expect(turnCount).toBe(1));
            if (kind === 'retry') {
              await vi.waitFor(() => expect(owner.streaming).toBe(false));
              expect(owner.items.at(-1)).toMatchObject({
                kind: 'error',
                text: 'failed seed request',
              });
            } else expect(owner.streaming).toBe(true);
          }
          if (kind === 'image') {
            await act(async () => {
              expect(await input()('/restore owned')).toBe(true);
            });
            expect(rewind).not.toHaveBeenCalled();
            await act(async () => {
              releaseFirst!();
            });
          } else {
            act(() => {
              pendingRestore = input()('/restore owned');
            });
          }
          await vi.waitFor(() =>
            expect(rewind).toHaveBeenCalledExactlyOnceWith(
              'checkpoint-prompt',
              true,
            ),
          );
          const host = mocks.state.host as OpenTuiAppHost;
          expect(host.isIdle()).toBe(false);
          expect(owner.streaming).toBe(false);
          const expectedTurns = kind === 'control' ? 0 : 1;
          await act(async () => {
            expect(await input()('ordinary-while-restoring')).toBe(false);
          });
          expect(turnCount).toBe(expectedTurns);
          if (kind === 'retry') {
            await act(async () => {
              expect(
                (mocks.state.inputProps!['onRetry'] as () => void)(),
              ).toBeUndefined();
            });
          } else if (kind === 'image') {
            await act(async () => {
              expect(await input()('image-while-restoring', [imagePath])).toBe(
                false,
              );
            });
          }
          expect(turnCount).toBe(expectedTurns);
          expect(owner.streaming).toBe(false);
          expect(owner.messageQueue).toEqual([]);
          expect(setHistory).not.toHaveBeenCalled();
          expect(replay).not.toHaveBeenCalled();
          await act(async () => {
            releaseRestore();
            await pendingRestore;
          });
          await vi.waitFor(() =>
            expect(replay).toHaveBeenCalledExactlyOnceWith(
              'read_file',
              toolArgs,
            ),
          );
          expect(host.isIdle()).toBe(true);
          expect(structuredClone(coreHistory)).toEqual(checkpointApi);
          expect(getApiHistoryPromptId(coreHistory[0])).toBe(
            'checkpoint-prompt',
          );
          expect(
            owner.items
              .filter((item) => item.kind === 'user')
              .map((item) => item.text),
          ).toEqual(['checkpoint-ui']);
          expect(setHistory).toHaveBeenCalledOnce();
          expect(setHistory.mock.calls[0][0]).toBe(coreHistory);
          expect(setHistory.mock.results[0].value).toBeUndefined();
          expect(turnCount).toBe(expectedTurns);
          expect(completed).toEqual(kind === 'control' ? [] : [1]);
          expect(owner.messageQueue).toEqual([]);
          if (kind === 'retry') {
            await act(async () => {
              (mocks.state.inputProps!['onRetry'] as () => void)();
            });
            expect(turnCount).toBe(1);
            expect(owner.items.at(-1)).toMatchObject({
              kind: 'info',
              text: 'No failed request to retry.',
            });
            expect(setHistory).toHaveBeenCalledOnce();
            expect(replay).toHaveBeenCalledOnce();
          }
        } finally {
          releaseRestore();
          releaseFirst?.();
          try {
            await act(async () => {
              await pendingRestore;
            });
          } finally {
            view?.unmount();
            getChat.mockRestore();
            setHistory.mockRestore();
            vi.mocked(livePromptEvents).mockImplementation(
              originalLive.livePromptEvents,
            );
            mocks.state.useRealDispatcher = false;
          }
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  // 【補足】Mod（拡張 UI）のバンド領域が入力欄の上に描画され、ダイアログを開くと隠れることを確認する。
  // 'mod-band:forecast:13' の 13 はバンドに割り当てられた最大行数（maxRows）。
  it('draws the Mods band above the composer and hides it behind a dialog', async () => {
    mocks.state.modBand = {
      tree: { type: 'Text', children: ['forecast'] },
      owner: 'token-weather',
      revision: 1,
    };
    try {
      renderApp();
      await settle();
      // The band sits between the queued messages and the prompt input.
      // バンドはキュー済みメッセージと入力欄の間に置かれる。
      const text = document.body.textContent ?? '';
      expect(text.indexOf('mod-band:forecast:13')).toBeGreaterThan(-1);
      expect(text.indexOf('mod-band:forecast:13')).toBeLessThan(
        text.indexOf('input-prompt'),
      );
      mocks.state.handleResult = {
        kind: 'open_dialog',
        request: { dialog: 'help' },
      } satisfies OpenTuiDispatchOutcome;
      await submit('/help');
      expect(screen.getByText('dialog:help')).toBeTruthy();
      expect(screen.queryByText(/mod-band:/)).toBeNull();
    } finally {
      mocks.state.modBand = undefined;
    }
  });

  // 【補足】最小の描画確認。特別な props なしで入力欄（コンポーザー）が表示されること。
  it('renders the composer inside the error boundary by default', async () => {
    renderApp();
    await settle();
    expect(screen.getByText('input-prompt')).toBeTruthy();
  });

  // 【補足】host.setSessionName() で入力欄右上のセッション名ラベルが更新・消去されること、
  // かつその間にホストやディスパッチャが作り直されない（同一インスタンスのまま）ことを確認する。
  // 作り直されると、実行中コマンドの状態や登録済みコールバックが失われてしまう。
  it('updates and clears the composer title from the same session host', async () => {
    renderApp();
    await settle();
    const host = mocks.state.host as OpenTuiAppHost;
    expect(host.sessionName).toBeNull();
    expect(mocks.state.inputProps?.['topRightLabel']).toBeUndefined();

    act(() => host.setSessionName('owned session'));
    expect(mocks.state.inputProps?.['topRightLabel']).toBe('owned session');

    act(() => host.setSessionName('renamed session'));
    expect(mocks.state.inputProps?.['topRightLabel']).toBe('renamed session');

    act(() => host.setSessionName(null));
    expect(mocks.state.inputProps?.['topRightLabel']).toBeUndefined();
    expect(mocks.state.host).toBe(host);
    expect(mocks.state.dispatcherConstructions).toBe(1);
  });

  // 【補足】フォアグラウンドで動くシェル（PTY: 疑似端末）へのキー入力切り替えを検証する。
  //   1. Ctrl+F（\x06）でフォーカスを入力欄からシェルへ移す。入力欄の focus は false になる
  //   2. 通常キー・矢印・Enter は writeShellInput でシェルへ送られ、イベントは消費される
  //   3. 貼り付けもシェルへ、Ctrl+Shift+↑ はシェルのスクロールになる
  //   4. Ctrl+C / Ctrl+D は（入力欄に下書きが無ければ）アプリ側の終了処理に任せ、シェルへ送らない
  //   5. Shift+Tab は承認モード切り替えと同時にシェルへ Tab も送る、などの例外ルール
  // 最後に、シェルの端末幅（terminalWidth: 106）が UI 幅から算出されて設定されることも確認する。
  it('switches foreground PTY input without losing the composer and consumes focus keys', async () => {
    const owner = { callId: 'shell', pid: 4300, turn: 1 };
    const control = {
      foregroundShell: owner,
      promoteShellToBackground: vi.fn(() => false),
      writeShellInput: vi.fn((_owner: typeof owner, _input: string) => true),
      resizeShell: vi.fn(() => true),
      scrollShell: vi.fn(() => true),
    };
    const config = {
      ...CONFIG,
      getShellExecutionConfig: () => ({}),
      setShellExecutionConfig: vi.fn(),
      getApprovalMode: () => ApprovalMode.DEFAULT,
      setApprovalMode: vi.fn(),
    } as unknown as Config;
    const renderMain = vi.fn<NonNullable<AppProps['renderMain']>>(() => null);
    let draft = '';
    const composerHandle = {
      current: {
        getText: () => draft,
        setText: (text: string) => {
          draft = text;
        },
      },
    };
    const view = renderApp({
      config,
      foregroundShellControl: control,
      composerHandle,
      renderMain,
    });
    await settle();
    const event = (
      name: string,
      sequence: string,
      ctrl = false,
      shift = false,
    ) => ({
      name,
      sequence,
      ctrl,
      shift,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    expect(mocks.state.inputProps?.['focus']).toBe(true);
    const focus = event('f', '\x06', true);
    act(() =>
      expect(
        (mocks.state.inputProps!['onShellKey'] as (key: unknown) => boolean)(
          focus,
        ),
      ).toBe(true),
    );
    expect(mocks.state.inputProps?.['focus']).toBe(false);
    expect(renderMain.mock.calls.at(-1)?.[0]).toEqual({ owner, focused: true });
    expect(control.writeShellInput).not.toHaveBeenCalled();
    for (const key of [
      event('a', 'a'),
      event('left', '\x1b[D'),
      event('return', '\r'),
    ]) {
      act(() => mocks.state.keyboardHandlers.at(-1)!(key));
      expect(key.preventDefault).toHaveBeenCalledOnce();
      expect(key.stopPropagation).toHaveBeenCalledOnce();
    }
    expect(
      control.writeShellInput.mock.calls.map(([, bytes]) => bytes),
    ).toEqual(['a', '\x1b[D', '\r']);
    const paste = mocks.state.inputProps!['onShellPaste'] as (
      text: string,
    ) => boolean;
    act(() => expect(paste('hello\n世界')).toBe(true));
    expect(control.writeShellInput).toHaveBeenLastCalledWith(
      owner,
      'hello\n世界',
    );
    act(() =>
      mocks.state.keyboardHandlers.at(-1)!(event('up', '\x1b[A', true, true)),
    );
    expect(control.scrollShell).toHaveBeenCalledExactlyOnceWith(owner, -1);
    act(() => mocks.state.keyboardHandlers.at(-1)!(focus));
    expect(mocks.state.inputProps?.['focus']).toBe(true);
    expect(control.writeShellInput).toHaveBeenCalledTimes(4);
    act(() =>
      (mocks.state.inputProps!['onShellKey'] as (key: unknown) => boolean)(
        focus,
      ),
    );
    for (const exitKey of [
      event('c', '\x03', true),
      event('d', '\x04', true),
    ]) {
      act(() => mocks.state.keyboardHandlers.at(-1)!(exitKey));
      expect(control.writeShellInput).toHaveBeenCalledTimes(4);
      expect(exitKey.preventDefault).not.toHaveBeenCalled();
      expect(exitKey.stopPropagation).not.toHaveBeenCalled();
    }
    const approval = event('tab', '\x1b[Z', false, true);
    act(() => mocks.state.keyboardHandlers.at(-1)!(approval));
    expect(config.setApprovalMode).toHaveBeenCalledExactlyOnceWith(
      ApprovalMode.AUTO_EDIT,
    );
    expect(control.writeShellInput).toHaveBeenLastCalledWith(owner, '\t');
    expect(approval.stopPropagation).not.toHaveBeenCalled();
    for (const thinking of [
      event('o', '\x0f', true),
      { ...event('t', 't'), meta: true },
    ]) {
      act(() => mocks.state.keyboardHandlers.at(-1)!(thinking));
      expect(thinking.stopPropagation).not.toHaveBeenCalled();
      expect(thinking.preventDefault).not.toHaveBeenCalled();
    }
    expect(control.writeShellInput).toHaveBeenLastCalledWith(owner, '\x0f');
    draft = 'DRAFT';
    const eof = event('d', '\x04', true);
    act(() => mocks.state.keyboardHandlers.at(-1)!(eof));
    expect(control.writeShellInput).toHaveBeenCalledTimes(7);
    expect(control.writeShellInput).toHaveBeenLastCalledWith(owner, '\x04');
    expect(eof.preventDefault).not.toHaveBeenCalled();
    expect(eof.stopPropagation).not.toHaveBeenCalled();
    expect(config.setShellExecutionConfig).toHaveBeenCalledWith(
      expect.objectContaining({ terminalWidth: 106 }),
    );
    view.unmount();
  });

  // 【補足】フォアグラウンドシェルの持ち主（turn）が別ターンに替わったら、フォーカスを引き継がず
  // 入力欄へ戻すこと。また、ダイアログ表示中は Ctrl+B（バックグラウンド化）などのキーが
  // シェルへ届かないこと（ダイアログ操作中の誤入力防止）を確認する。
  it('keeps a foreground shell behind a dialog and does not transfer focus to a replacement owner', async () => {
    const config = {
      ...CONFIG,
      getShellExecutionConfig: () => ({}),
      setShellExecutionConfig: vi.fn(),
    } as unknown as Config;
    const owner = { callId: 'shell', pid: 4300, turn: 1 };
    const control = {
      foregroundShell: owner,
      promoteShellToBackground: vi.fn(() => true),
      writeShellInput: vi.fn(() => true),
      resizeShell: vi.fn(() => true),
      scrollShell: vi.fn(() => true),
    };
    const props = {
      config,
      settings: SETTINGS,
      logger: null,
      commands: [],
      getSessionStats,
      foregroundShellControl: control,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();
    const key = {
      name: 'f',
      sequence: '\x06',
      ctrl: true,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    };
    act(() =>
      (mocks.state.inputProps!['onShellKey'] as (key: unknown) => boolean)(key),
    );
    expect(mocks.state.inputProps?.['focus']).toBe(false);
    view.rerender(
      <OpenTuiApp
        {...props}
        foregroundShellControl={{
          ...control,
          foregroundShell: { ...owner, turn: 2 },
        }}
      />,
    );
    expect(mocks.state.inputProps?.['focus']).toBe(true);
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'help' },
    };
    await submit('/help');
    expect(mocks.state.dialogProps).not.toBeNull();
    const promote = { ...key, name: 'b', sequence: '\x02' };
    act(() => mocks.state.keyboardHandlers.at(-1)!(promote));
    expect(control.promoteShellToBackground).not.toHaveBeenCalled();
    expect(control.writeShellInput).not.toHaveBeenCalled();
    view.unmount();
  });

  // 【補足】シェルにフォーカスがある状態でプロジェクトフック承認ダイアログが出たら、
  // 文字入力や Ctrl+F / Ctrl+B がシェルへ漏れないこと（承認操作がシェルに入力されない）を確認する。
  it('keeps a focused foreground shell behind the project hooks approval', async () => {
    const owner = { callId: 'shell', pid: 4300, turn: 1 };
    const control = {
      foregroundShell: owner,
      promoteShellToBackground: vi.fn(() => true),
      writeShellInput: vi.fn(() => true),
      resizeShell: vi.fn(() => true),
      scrollShell: vi.fn(() => true),
    };
    const props = {
      config: {
        ...CONFIG,
        getShellExecutionConfig: () => ({}),
        setShellExecutionConfig: vi.fn(),
      } as unknown as Config,
      settings: SETTINGS,
      logger: null,
      commands: [],
      getSessionStats,
      foregroundShellControl: control,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();
    const key = (name: string, sequence: string, ctrl = false) => ({
      name,
      sequence,
      ctrl,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    act(() =>
      (mocks.state.inputProps!['onShellKey'] as (key: unknown) => boolean)(
        key('f', '\x06', true),
      ),
    );
    expect(mocks.state.inputProps?.['focus']).toBe(false);
    mocks.state.pendingHookLines = ['SessionStart  ./setup.sh'];
    const before = mocks.state.keyboardHandlers.length;
    view.rerender(<OpenTuiApp {...props} />);
    expect(screen.getByText('hooks-approval')).toBeTruthy();
    const handlers = mocks.state.keyboardHandlers.slice(before);
    for (const k of [
      key('a', 'a'),
      key('f', '\x06', true),
      key('a', 'a'),
      key('b', '\x02', true),
    ]) {
      for (const handler of handlers) act(() => handler(k));
    }
    expect(control.writeShellInput).not.toHaveBeenCalled();
    expect(control.promoteShellToBackground).not.toHaveBeenCalled();
    view.unmount();
  });

  // 【補足】入力欄でのキャンセル操作（Esc 等）が、実行中のスラッシュコマンドだけを止め、
  // モデルのターン中断（onInterrupt）は呼ばないことを確認する。実行中コマンドが無いときは
  // false を返して他のハンドラに処理を譲る。キャンセル後は次のコマンドが普通に実行できる。
  it('routes composer cancellation to the running command without interrupting the model', async () => {
    const onInterrupt = vi.fn();
    renderApp({ onInterrupt });
    await settle();
    const cancel = () =>
      (mocks.state.inputProps?.['onCancelCommand'] as () => boolean)();
    expect(cancel()).toBe(false);
    mocks.state.holdHandleOn = '/slow';
    await submit('/slow');
    expect(mocks.state.releaseHandle).not.toBeNull();
    await act(async () => {
      expect(cancel()).toBe(true);
    });
    expect(mocks.state.cancelCommand).toHaveBeenCalledOnce();
    expect(onInterrupt).not.toHaveBeenCalled();
    expect(cancel()).toBe(false);
    await submit('/next');
    expect(mocks.state.handledTexts).toEqual(['/slow', '/next']);
  });

  // 【補足】バナー（ヘッダー）とフッターが描画され、ストリーミング中フラグがフッターと
  // ローディング表示に渡ることを確認する。
  it('mounts the restored banner and footer, and feeds them the streaming flag', async () => {
    renderApp({ streaming: true });
    await settle();
    expect(screen.getByText('banner')).toBeTruthy();
    expect(screen.getByText('footer')).toBeTruthy();
    expect(mocks.state.footerProps?.['streaming']).toBe(true);
    expect(mocks.state.loadingProps?.['streaming']).toBe(true);
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest 相当）。
  // Vim モード（NORMAL/INSERT/未使用）がステータスライン計算とフッターの両方に渡ることを確認する。
  it.each(['NORMAL', 'INSERT', undefined] as const)(
    'passes current Vim mode %s to the status command and footer',
    async (vimMode) => {
      renderApp({ vimMode });
      await settle();
      expect(mocks.state.statusVimMode).toBe(vimMode);
      expect(mocks.state.footerProps?.['vimMode']).toBe(vimMode);
    },
  );

  // 【補足】セッション統計は getSessionStats()（古い値を返すことがある関数）ではなく、
  // 描画時に props で渡された最新の sessionStats を使うこと。ステータスラインと
  // /statusline ダイアログのプレビューの両方で同じ値になることを確認する。
  it('uses the current render statistics for status output and dialog preview', async () => {
    const stale = {
      sessionId: 'old',
      lastPromptTokenCount: 10,
    } as SessionStatsState;
    const current = {
      sessionId: 'new',
      lastPromptTokenCount: 500,
    } as SessionStatsState;
    renderApp({
      getSessionStats: () => stale,
      sessionStats: current,
      streaming: true,
    });
    await settle();
    expect(mocks.state.statusLineState?.sessionStats).toBe(current);
    expect(mocks.state.statusLineState?.streamingState).toBe(
      StreamingState.Responding,
    );
    expect(mocks.state.footerProps?.['sessionStats']).toBe(current);

    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'statusline' },
    };
    await submit('/statusline');
    expect(mocks.state.dialogProps?.['statusLineState']).toMatchObject({
      sessionStats: current,
      branchName: 'current-branch',
    });
  });

  // 【補足】サブエージェントなどが一時的にモデルを上書き（scoped override）しても、ステータス表示は
  // セッションのモデルのまま。明示的なモデル変更イベント（onModelChange）が来たときだけ
  // 表示を更新する。アンマウント時にはリスナー登録が解除される（メモリリーク防止）ことも確認する。
  it('keeps the session model across a scoped override and adopts model-change events', async () => {
    let model = 'session-model';
    const listeners = new Set<(model: string) => void>();
    const unsubscribe = vi.fn();
    const config = {
      ...CONFIG,
      getModel: () => model,
      onModelChange: (listener: (model: string) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          unsubscribe();
        };
      },
    } as unknown as Config;
    const props = {
      config,
      settings: SETTINGS,
      logger: null,
      commands: [],
      getSessionStats,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();
    model = 'fast-subagent';
    view.rerender(<OpenTuiApp {...props} streaming />);
    expect(mocks.state.statusLineState?.currentModel).toBe('session-model');
    act(() => listeners.forEach((listener) => listener('selected-model')));
    expect(mocks.state.statusLineState?.currentModel).toBe('selected-model');
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(2);
    expect(listeners.size).toBe(0);
  });

  // 【補足】/help の一覧に出るサブスクリプション系コマンド（/logout, /upgrade）が、認証方式の変化に
  // 合わせて出たり消えたりすることを確認する。認証方式の変化はモデル変更イベントを合図に再評価される。
  it('updates subscription entries in help as the connection changes', async () => {
    isSubscriptionSignedIn.mockReturnValue(true);
    let authType = AuthType.QWEN_SUBSCRIPTION;
    const listeners = new Set<(model: string) => void>();
    const config = {
      ...CONFIG,
      getAuthType: () => authType,
      onModelChange: (listener: (model: string) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as Config;
    renderApp({
      config,
      commands: [logoutCommand, upgradeCommand],
      initialDialog: { dialog: 'help' },
    });
    await settle();
    const entries = () =>
      mocks.state.dialogProps?.['commands'] as readonly SlashCommand[];
    expect(entries()).toEqual([logoutCommand, upgradeCommand]);

    act(() => {
      authType = AuthType.USE_OPENAI;
      listeners.forEach((listener) => listener('same-model'));
    });
    expect(entries()).toEqual([]);

    act(() => {
      authType = AuthType.QWEN_SUBSCRIPTION;
      listeners.forEach((listener) => listener('same-model'));
    });
    expect(entries()).toEqual([logoutCommand, upgradeCommand]);
  });

  // 【補足】ユーザー承認待ちで止まっている（parked）ツール呼び出しのフィクスチャ。
  // `as never` は型チェックを通すためのキャスト（テストでは必要なフィールドしか持たないため）。
  const parkedCall = {
    callId: 'call-1',
    name: 'run_shell_command',
    confirmationDetails: { type: 'info', title: 'ok?' },
  } as never;

  // 【補足】git worktree で作業中なら、その情報（slug・パス・ブランチ・元の cwd）がステータスラインの
  // 入力に渡ること、承認待ちツールがあれば状態が WaitingForConfirmation になることを確認する。
  it('projects active worktree details and confirmation state into the status command input', async () => {
    mocks.state.worktree = {
      slug: 'feature',
      worktreePath: '/repo/.worktrees/feature',
      worktreeBranch: 'feature/one',
      originalCwd: '/repo',
      originalBranch: 'main',
      originalHeadCommit: 'a'.repeat(40),
    };
    try {
      renderApp({ streaming: true, waitingToolCalls: [parkedCall] });
      await settle();
      expect(mocks.state.statusLineState).toMatchObject({
        streamingState: StreamingState.WaitingForConfirmation,
        activeWorktree: {
          slug: 'feature',
          path: '/repo/.worktrees/feature',
          branch: 'feature/one',
          originalCwd: '/repo',
        },
      });
    } finally {
      mocks.state.worktree = null;
    }
  });

  // 【補足】ローディング表示は、通常の入力欄表示時にもツール承認待ち表示時にも出ること。
  // 承認待ちのときは waiting=true が渡り「ユーザー待ち」と分かる表示になる。
  it('mounts the loading indicator for both the composer and a parked confirmation', async () => {
    renderApp({ waitingToolCalls: [parkedCall] });
    await settle();
    expect(screen.getByText('tool-confirm')).toBeTruthy();
    expect(mocks.state.loadingProps?.['waiting']).toBe(true);

    mocks.state.loadingProps = null;
    renderApp();
    await settle();
    expect(screen.getByText('input-prompt')).toBeTruthy();
    expect(mocks.state.loadingProps?.['waiting']).toBeUndefined();
  });

  // 【補足】入力欄の補完候補リストが開いている間はフッターを隠す（候補リストに行を譲るため）。
  // 入力欄から onSuggestionsVisibilityChange で通知される。
  it('hides the footer while the composer’s completion list is open', async () => {
    renderApp();
    await settle();
    expect(screen.getByText('footer')).toBeTruthy();

    const onVisibilityChange = mocks.state.inputProps?.[
      'onSuggestionsVisibilityChange'
    ] as (visible: boolean) => void;
    act(() => {
      onVisibilityChange(true);
    });
    await settle();
    expect(screen.queryByText('footer')).toBeNull();

    act(() => {
      onVisibilityChange(false);
    });
    await settle();
    expect(screen.getByText('footer')).toBeTruthy();
  });

  // 【補足】MCP サーバーの利用承認ダイアログが出ている間もフッターを隠すこと。
  it('hides the footer while the gated-server approval dialog is open', async () => {
    // ink's layout swaps the whole Composer — footer included — for the dialog
    // mount while any dialog is visible, and the approval is one of them. Here
    // the footer is a sibling with its own gate, so it needs the same term.
    // Ink 版のレイアウトは、何らかのダイアログが表示されている間はフッターを含む Composer 全体を
    // ダイアログのマウントに差し替える。この承認ダイアログもその 1 つ。こちらの実装では
    // フッターは独自の表示条件を持つ兄弟要素なので、同じ条件を入れる必要がある。
    mocks.state.mcpQueue.push({ name: 'acceptance-server' });
    renderApp();
    await settle();
    expect(screen.getByText('mcp-approval')).toBeTruthy();
    expect(screen.queryByText('footer')).toBeNull();
  });

  // 【補足】Ctrl+C を 1 回押した後の「もう一度押すと終了」警告は、ダイアログでフッターが
  // 隠れる場面でも表示し続けること。
  it('keeps an armed quit warning mounted while a dialog hides the footer', async () => {
    // A dialog unmounts the composer, so nothing intercepts Ctrl+C and the
    // app-level guard still arms. The warning has to survive the footer's
    // dialog gate, or a second press exits with nothing ever shown.
    // ダイアログは入力欄をアンマウントするので Ctrl+C を横取りする者がおらず、アプリ全体の
    // ガードが「終了待ち」状態になる。警告はフッターのダイアログ条件を越えて表示されねばならない。
    // そうしないと、2 回目の押下で何も表示されないまま終了してしまう。
    renderApp({ exitHint: 'Press Ctrl+C again to exit.' });
    await settle();
    expect(screen.getByText('footer')).toBeTruthy();

    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'help' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/help');
    expect(screen.getByText('dialog:help')).toBeTruthy();
    expect(screen.queryByText('input-prompt')).toBeNull();
    expect(screen.getByText('footer')).toBeTruthy();
    expect(mocks.state.footerProps?.['exitHint']).toBe(
      'Press Ctrl+C again to exit.',
    );
  });

  // 【補足】再描画を何度繰り返しても、ホスト（OpenTuiAppHost）とディスパッチャは 1 つだけ作られること。
  // logger の props が後から変わっても作り直さず、既存ホストの logger を差し替えるだけ。
  it('builds one host, and one dispatcher, across re-renders', async () => {
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      onTranscriptEvent: vi.fn(),
      onTranscriptReset: vi.fn(),
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    // A turn re-renders this component repeatedly. Every transcript seam prop
    // above is a stable identity (the live turn memoizes them with empty-dep
    // useCallbacks), so rebuilding the host here would mean the shell's own
    // memo broke — and a churning host loses `host.history` per render.
    // ターン中はこのコンポーネントが何度も再描画される。上で渡したトランスクリプト関連の props は
    // すべて同一性が安定している（ライブターンが依存配列の空な useCallback でメモ化している）ので、
    // ここでホストが作り直されたならシェル自身のメモ化が壊れたことを意味する。ホストが作り直され
    // 続けると、描画のたびに `host.history` が失われる。
    for (const streaming of [true, false, true, false]) {
      await act(async () => {
        view.rerender(<OpenTuiApp {...props} streaming={streaming} />);
        await Promise.resolve();
      });
    }

    const logger = {
      getPreviousUserMessages: vi.fn().mockResolvedValue([]),
    } as unknown as NonNullable<AppProps['logger']>;
    await act(async () => {
      view.rerender(<OpenTuiApp {...props} logger={logger} />);
    });

    expect(mocks.state.dispatcherConstructions).toBe(1);
    expect(new Set(mocks.state.hosts).size).toBe(1);
    expect((mocks.state.host as OpenTuiAppHost).logger).toBe(logger);
  });

  // 【補足】/rewind（会話の巻き戻し）の検証。復元時に折りたたまれた（collapsed）ホスト履歴の中で
  // 隠れているターンを、promptId または旧形式の rewindId で特定して巻き戻せること、
  // そして巻き戻しで捨てた側のコマンド行（/help など）が「展開」で復活しないことを確認する。
  // API 履歴（モデルに送る Content[]）と UI 履歴（HistoryItem[]）の両方が正しく切り詰められるかがポイント。
  it.each(['promptId', 'rewindId'] as const)(
    'rewinds a hidden %s turn from collapsed real host history and cannot expand discarded command rows',
    async (identityField) => {
      const targetKey =
        identityField === 'promptId' ? 'p2' : 'legacy-record:target';
      const api: Content[] = [
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'answer' }] },
        { role: 'user', parts: [{ text: 'second' }] },
      ];
      markApiHistoryPrompt(api[0], 'p1');
      markApiHistoryPrompt(api[2], targetKey);
      const truncateHistory = vi.fn();
      const rewindRecording = vi.fn();
      const getRewindTurnIndex = vi.fn((id: string) =>
        id === targetKey ? 3 : -1,
      );
      const config = {
        ...CONFIG,
        getLlmClient: () => ({ getHistoryShallow: () => api, truncateHistory }),
        getChatRecordingService: () => ({
          rewindRecording,
          getRewindTurnIndex,
        }),
        getFileHistoryService: () => ({ getSnapshots: () => [] }),
        getContextFilePaths: () => ['/repo/AGENTS.md'],
      } as unknown as Config;
      const owner = renderHook(() => useOpenTuiLiveTurn({ config }));
      const setText = vi.fn();
      const invalidateImportedInput = vi.fn();
      const props: AppProps = {
        config,
        settings: SETTINGS,
        logger: null,
        commands: [],
        startupHistory: [
          {
            id: 0,
            type: 'info',
            text: 'hidden retained source',
            display: { suppressOnRestore: true },
          },
        ],
        getSessionStats,
        initialDialog: { dialog: 'rewind' },
        onTranscriptEvent: owner.result.current.applyEvent,
        onTranscriptReset: owner.result.current.resetTranscript,
        onRewindTranscript: owner.result.current.rewindTranscript,
        onSubmitPrompt: vi.fn(() => true),
        isCurrentHistory: owner.result.current.isCurrentHistory,
        composerHandle: {
          current: { getText: () => '', setText, invalidateImportedInput },
        },
      };
      const view = render(
        <OpenTuiApp {...props} historyItems={owner.result.current.items} />,
      );
      await settle();
      const host = mocks.state.host as OpenTuiAppHost;
      let kept: readonly HistoryItem[];
      await act(async () => {
        host.addItem(
          { type: 'user', text: 'first', promptId: 'p1', sentToModel: true },
          1,
        );
        host.addItem({ type: 'user', text: '/help', sentToModel: false }, 2);
        host.addItem({ type: 'info', text: 'kept line one\nkept line two' }, 3);
        kept = [...host.getHistory()];
        host.addItem(
          {
            type: 'user',
            text: 'second',
            [identityField]: targetKey,
            sentToModel: true,
          },
          4,
        );
        host.addItem(
          { type: 'info', text: 'discarded line one\ndiscarded line two' },
          5,
        );
        host.addItem(
          { type: 'info', text: 'Read context files: /repo/AGENTS.md' },
          6,
        );
        const collapsed = applyCollapsePolicyAndSummary(
          [...host.getHistory()],
          true,
        );
        host.loadHistory(collapsed);
        host.resetTranscript(projectHistoryToStreamEvents(collapsed, {}));
      });
      view.rerender(
        <OpenTuiApp {...props} historyItems={owner.result.current.items} />,
      );
      const turns = mocks.state.dialogProps![
        'rewindTurns'
      ] as LiveHistoryItem[];
      const target = turns.find(
        (item) =>
          item.kind === 'user' &&
          item.canonicalHistoryItem?.type === 'user' &&
          (item.canonicalHistoryItem.promptId ??
            item.canonicalHistoryItem.rewindId) === targetKey,
      )!;
      expect(target.display?.suppressOnRestore).toBe(true);
      expect(turns.filter((item) => item.kind === 'user')).toHaveLength(2);
      const rewind = mocks.state.dialogProps!['onRewind'] as (
        turn: { id: string },
        option: 'conversation',
      ) => Promise<void>;
      await act(async () => {
        await rewind(target, 'conversation');
      });
      expect(truncateHistory).toHaveBeenCalledExactlyOnceWith(2);
      expect(getRewindTurnIndex).toHaveBeenCalledExactlyOnceWith(targetKey);
      expect(rewindRecording).toHaveBeenCalledExactlyOnceWith(
        3,
        { truncatedCount: 3 },
        [],
      );
      expect(host.getHistory()).toEqual(expandCollapsedHistory([...kept!]));
      expect(owner.result.current.items.at(-1)).toMatchObject({
        kind: 'info',
        text: expect.stringContaining('Conversation rewound'),
      });
      await vi.waitFor(() =>
        expect(setText).toHaveBeenCalledExactlyOnceWith('second'),
      );
      expect(invalidateImportedInput).toHaveBeenCalledOnce();
      expect(
        owner.result.current.items.every(
          (item) =>
            !item.display?.suppressOnRestore &&
            item.display?.kind !== 'collapse-summary',
        ),
      ).toBe(true);
      expect(
        owner.result.current.items.some(
          (item) => 'text' in item && item.text.includes('discarded'),
        ),
      ).toBe(false);
      expect(
        owner.result.current.items.some(
          (item) => 'text' in item && item.text.includes('kept line two'),
        ),
      ).toBe(true);
      mocks.state.handleResult = false;
      await submit('continue after rewind');
      expect(
        owner.result.current.items.filter(
          (item) =>
            item.kind === 'info' &&
            item.text.startsWith(CONTEXT_FILES_ANNOUNCEMENT_PREFIX),
        ),
      ).toHaveLength(1);
      await act(async () => {
        owner.result.current.applyEvent({
          type: 'user',
          text: 'new prompt after rewind',
          promptId: 'p3',
          sentToModel: true,
        });
        owner.result.current.applyEvent({ type: 'text', delta: 'new answer' });
        owner.result.current.applyEvent({ type: 'done' });
      });
      const newLiveRows = owner.result.current.items.slice(-2);
      // The command-only host has no later model rows. Expanding its restored
      // prefix must preserve the actual newer live rows and their identities.
      // コマンドしか持たないホストには、それより後のモデル行が無い。復元済みの先頭部分を展開しても、
      // 実際の新しいライブ行とその同一性（オブジェクト参照）は保たれなければならない。
      const afterRewind = [...host.getHistory()];
      const retained = host
        .getHistory()
        .map((item) => ({ ...item, display: { suppressOnRestore: true } }));
      host.loadHistory(retained);
      const context = createOpenTuiCommandContext(
        host,
        { config, settings: SETTINGS, logger: null },
        { wasIdleBeforeDispatch: true },
      );
      await act(async () => {
        await historyCommand.subCommands!.find(
          (command) => command.name === 'expand-now',
        )!.action!(context, '');
      });
      expect(context.ui.history.map((item) => item.id)).toEqual(
        afterRewind.map((item) => item.id),
      );
      for (const item of newLiveRows)
        expect(owner.result.current.items).toContain(item);
      expect(owner.result.current.items.at(-2)).toMatchObject({
        kind: 'user',
        text: 'new prompt after rewind',
        promptId: 'p3',
      });
      expect(owner.result.current.items.at(-1)).toMatchObject({
        kind: 'assistant',
        text: 'new answer',
        streaming: false,
      });
      expect(
        owner.result.current.items.some(
          (item) => 'text' in item && item.text === 'hidden retained source',
        ),
      ).toBe(true);
      expect(
        owner.result.current.items.some(
          (item) => 'text' in item && item.text.includes('discarded'),
        ),
      ).toBe(false);
      expect(
        owner.result.current.items.some(
          (item) => 'text' in item && item.text.includes('kept line two'),
        ),
      ).toBe(true);
    },
  );

  // 【補足】巻き戻しのファイル復元（fileRewind）が遅れて完了したとき、その間に状況が変わっていたら
  // 会話側の巻き戻しを破棄することを検証する。change の意味:
  //   - session            : セッション ID 自体が別物に切り替わった
  //   - same-session-resume: 同じセッションのまま履歴が差し替わった（再開など）
  //   - new-turn           : 新しいターンが始まった（streaming=true）
  // いずれの場合も、ファイル復元は済んでも API 履歴の切り詰め・記録の巻き戻し・
  // トランスクリプト操作は行わず、後から来た状態（successor）を壊さないことを確認する。
  // isCurrentHistory(snapshot) は「巻き戻し開始時の履歴がまだ現役か」を判定するコールバック。
  it.each(['session', 'same-session-resume', 'new-turn'] as const)(
    'discards delayed file rewind after %s without touching the successor',
    async (change) => {
      let sessionId = 'original';
      let release!: () => void;
      const filesRestored = vi.fn();
      const fileRewind = vi.fn(async () => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        filesRestored();
        return { filesChanged: ['owned.txt'], filesFailed: [] };
      });
      const api: Content[] = [{ role: 'user', parts: [{ text: 'first' }] }];
      markApiHistoryPrompt(api[0], 'p1');
      const truncateHistory = vi.fn();
      const rewindRecording = vi.fn();
      const onRewindTranscript = vi.fn();
      const onTranscriptEvent = vi.fn();
      const config = {
        ...CONFIG,
        getSessionId: () => sessionId,
        getLlmClient: () => ({ getHistoryShallow: () => api, truncateHistory }),
        getChatRecordingService: () => ({
          rewindRecording,
          getRewindTurnIndex: (id: string) => (id === 'p1' ? 0 : -1),
        }),
        getFileHistoryService: () => ({
          rewind: fileRewind,
          getSnapshots: () => [],
        }),
      } as unknown as Config;
      const initial: readonly LiveHistoryItem[] = [
        {
          kind: 'user',
          id: 'live-first',
          text: 'first',
          promptId: 'p1',
          sentToModel: true,
        },
      ];
      let currentItems = initial;
      const props: AppProps = {
        config,
        settings: SETTINGS,
        logger: null,
        commands: [],
        getSessionStats,
        initialDialog: { dialog: 'rewind' },
        onRewindTranscript,
        isCurrentHistory: (snapshot) => snapshot === currentItems,
        onTranscriptEvent,
      };
      const view = render(<OpenTuiApp {...props} historyItems={initial} />);
      await settle();
      const rewind = mocks.state.dialogProps!['onRewind'] as (
        turn: { id: string },
        option: 'both',
      ) => Promise<void>;
      let pending!: Promise<void>;
      act(() => {
        pending = rewind(initial[0], 'both');
      });
      expect(fileRewind).toHaveBeenCalledExactlyOnceWith('p1', true);
      const successor: readonly LiveHistoryItem[] = [
        {
          kind: 'user',
          id: 'successor',
          text: 'keep me',
          promptId: 'new',
          sentToModel: true,
        },
      ];
      currentItems = successor;
      if (change === 'session') sessionId = 'next';
      await act(async () => {
        view.rerender(
          <OpenTuiApp
            {...props}
            historyItems={successor}
            streaming={change === 'new-turn'}
          />,
        );
      });
      await act(async () => {
        release();
        await pending;
      });
      expect(filesRestored).toHaveBeenCalledOnce();
      expect(truncateHistory).not.toHaveBeenCalled();
      expect(rewindRecording).not.toHaveBeenCalled();
      expect(onRewindTranscript).not.toHaveBeenCalled();
      expect(onTranscriptEvent).not.toHaveBeenCalled();
      expect((mocks.state.host as OpenTuiAppHost).getHistory()).toEqual([]);
    },
  );

  // 【補足】アップデート通知の表示枠があり、ダイアログ表示中は隠れ、閉じると再表示されること。
  it('reserves the update-notification slot, hidden while a dialog is open', async () => {
    renderApp({ updateNotice: 'Update available: v1.2.3' });
    await settle();
    expect(screen.getByText('Update available: v1.2.3')).toBeTruthy();

    // A dialog opening must hide the banner (ink parity: !dialogsVisible).
    // ダイアログが開いたらバナーを隠さなければならない（Ink 版と同じ条件: !dialogsVisible）。
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'help' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/help');
    expect(screen.getByText('dialog:help')).toBeTruthy();
    expect(screen.queryByText('Update available: v1.2.3')).toBeNull();

    const onClose = mocks.state.dialogProps?.['onClose'] as () => void;
    await act(async () => {
      onClose();
    });
    expect(screen.getByText('Update available: v1.2.3')).toBeTruthy();
  });

  // 【補足】ディスパッチ結果 open_dialog で入力欄がダイアログに差し替わり、onClose で入力欄に戻る、
  // という最も基本的なダイアログの開閉配線を確認する。
  // `satisfies OpenTuiDispatchOutcome` は、値の型推論を保ったまま型に適合するかだけを検査する TS 構文。
  it('routes an open_dialog outcome to the dialog mount and closes it', async () => {
    renderApp();
    await settle();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'help' },
    } satisfies OpenTuiDispatchOutcome;

    await submit('/help');
    expect(screen.getByText('dialog:help')).toBeTruthy();
    expect(screen.queryByText('input-prompt')).toBeNull();

    const onClose = mocks.state.dialogProps?.['onClose'] as () => void;
    await act(async () => {
      onClose();
    });
    expect(screen.getByText('input-prompt')).toBeTruthy();
  });

  // 【補足】/settings ダイアログの各行（テーマ・エディタ・fast/vision モデル）を選ぶと、それぞれ専用の
  // ダイアログに切り替わることを確認する。該当しない設定行を選ぶとダイアログを閉じて入力欄に戻る。
  it('routes settings sub-dialog rows to their own dialogs (U-9)', async () => {
    renderApp();
    await settle();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'settings' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/settings');
    expect(screen.getByText('dialog:settings')).toBeTruthy();

    const onSelectSetting = mocks.state.dialogProps?.['onSelectSetting'] as (
      name: string,
    ) => void;
    expect(typeof onSelectSetting).toBe('function');

    // Ink DialogManager parity: each row opens the dialog ink opens, the
    // model rows in their own mode. Each selection replaces the current
    // request, so no close/re-open dance is needed between rows.
    // Ink の DialogManager と同じ挙動: 各行は Ink 版が開くのと同じダイアログを開き、モデル行は
    // それぞれのモードで開く。選択のたびに現在のリクエストを置き換えるので、行ごとに
    // 閉じて開き直す必要はない。
    const cases: Array<[string, Record<string, unknown>]> = [
      ['ui.theme', { dialog: 'theme' }],
      ['general.preferredEditor', { dialog: 'editor' }],
      ['fastModel', { dialog: 'model', mode: 'fast' }],
      ['visionModel', { dialog: 'model', mode: 'vision' }],
    ];
    for (const [name, request] of cases) {
      await act(async () => {
        onSelectSetting(name);
      });
      expect(mocks.state.dialogProps?.['request']).toEqual(request);
    }

    await act(async () => {
      onSelectSetting('some.other.setting');
    });
    expect(screen.getByText('input-prompt')).toBeTruthy();
  });

  // 【補足】ダイアログ（ここでは /arena のモデル選択）から入力欄へテキストを流し込む fillInput の検証。
  // 入力欄はダイアログ表示中アンマウントされているため、再マウントされるまでポーリングして
  // composerHandle.setText で書き込む。そのため 40ms 待ってから setText の呼び出しを確認している。
  it('fills the composer through the entry-owned handle (U-9)', async () => {
    const setText = vi.fn();
    const composerHandle = { current: { getText: () => '', setText } };
    renderApp({ composerHandle });
    await settle();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'arena', mode: 'start' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/arena start');
    expect(screen.getByText('dialog:arena')).toBeTruthy();

    // The picker unmounts the prompt before remounting it, so the shell
    // fills through the polling injector rather than the current handle.
    // ピッカーは入力欄をアンマウントしてから再マウントするので、シェルは現在のハンドルではなく
    // ポーリングする注入処理を通して入力欄を埋める。
    const fillInput = mocks.state.dialogProps?.['fillInput'] as (
      text: string,
    ) => void;
    expect(typeof fillInput).toBe('function');
    await act(async () => {
      fillInput('/arena start --models a,b ');
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(setText).toHaveBeenCalledWith('/arena start --models a,b ');
  });

  // 【補足】submit() と違い、onSubmit の戻り値（送信が受理されたか: boolean）を返すヘルパー。
  // false の場合、入力欄は下書きを消さずに残す仕様なので、受理/拒否の判定自体を検証したいときに使う。
  async function admit(
    text: string,
    images?: readonly string[],
    options?: { submittedPrompt?: string; deferUntilIdle?: boolean },
  ) {
    const callback = mocks.state.inputProps?.['onSubmit'] as (
      text: string,
      images?: readonly string[],
      options?: { submittedPrompt?: string; deferUntilIdle?: boolean },
    ) => Promise<boolean>;
    let accepted = false;
    await act(async () => {
      accepted = await callback(text, images, options);
    });
    return accepted;
  }

  // 【補足】プロンプトの受け手（onSubmitPrompt）が受理した場合だけ「受理」を返すこと。
  // 1 回目は受け手が false を返すので onSubmit も false、2 回目は true になる。
  it('acknowledges only an owner that accepts the complete prompt', async () => {
    mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
    const onSubmitPrompt = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    renderApp({ onSubmitPrompt });
    await settle();
    expect(await admit('retry', ['/tmp/a.png'])).toBe(false);
    expect(await admit('retry', ['/tmp/a.png'])).toBe(true);
    expect(onSubmitPrompt).toHaveBeenCalledTimes(2);
  });

  // 【補足】受け手（ライブターン）が配線されていない場合と、コマンド読み込み失敗でゲートウェイが
  // 受け付けない場合に、どちらも false（未受理）を返すことを確認する。前者では案内メッセージも表示する。
  it('rejects a missing live owner and failed gateway admission', async () => {
    mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
    const view = renderApp();
    await settle();
    expect(await admit('keep draft')).toBe(false);
    expect(
      screen.getByText('The live prompt turn is not wired in this shell.'),
    ).toBeTruthy();
    view.unmount();
    mocks.state.loadRejects = true;
    renderApp({ commands: undefined });
    await settle();
    expect(await admit('/help')).toBe(false);
  });

  // 【補足】画像が添付された '/help' は、スラッシュコマンドではなくモデルへのプロンプトとして扱う。
  // その際 submittedPrompt（元の生テキスト）と deferUntilIdle（アイドルまで待つ指定）をそのまま渡し、
  // ディスパッチャ（handledTexts）には届かないことを確認する。
  it('routes an attached slash prompt to the model with defer and raw provenance', async () => {
    const onSubmitPrompt = vi.fn(() => true);
    renderApp({ onSubmitPrompt, streaming: true });
    await settle();
    expect(
      await admit('/help', ['/tmp/a.png'], {
        submittedPrompt: '/help',
        deferUntilIdle: true,
      }),
    ).toBe(true);
    expect(mocks.state.handledTexts).toEqual([]);
    expect(onSubmitPrompt).toHaveBeenCalledExactlyOnceWith(
      '/help',
      ['/tmp/a.png'],
      { submittedPrompt: '/help', deferUntilIdle: true },
    );
  });

  // 【補足】シェルモード（`!` モード）で画像付き入力を送った場合、シェル実行もプロンプト送信も一切せず
  // 拒否すること。画像をシェルコマンドに渡す手段は無いので、一部だけ実行されるのは危険。
  it('rejects image-bearing shell input without executing or admitting any part', async () => {
    const onSubmitPrompt = vi.fn(() => true);
    renderApp({ onSubmitPrompt });
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });
    expect(await admit('echo unsafe', ['/tmp/a.png'])).toBe(false);
    expect(mocks.state.handledTexts).toEqual([]);
    expect(mocks.state.executeUserShell).not.toHaveBeenCalled();
    expect(onSubmitPrompt).not.toHaveBeenCalled();
    expect(screen.getByText(/Exit shell mode and try again/)).toBeTruthy();
  });

  // 【補足】`!` モードで実行中のローカルシェルコマンドを Ctrl+C / Esc で止める検証。
  // キーの「離した」イベント（release）では反応せず、「押した」（press）で中断シグナル（AbortSignal）
  // を発火させる。モデル側のターン中断（onInterrupt）は呼ばない（シェルとモデルは別レーン）。
  // executeUserShell のモックは受け取った signal を記録し、done が resolve されるまで終わらない。
  it.each([
    { name: 'c', ctrl: true, sequence: '\x03' },
    { name: 'escape', ctrl: false, sequence: '\x1b' },
  ])(
    'aborts the local shell signal on $name without cancelling the model lane',
    async (key) => {
      let release!: () => void;
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      const signals: AbortSignal[] = [];
      mocks.state.executeUserShell.mockImplementation(((
        _config: unknown,
        _command: string,
        _emit: unknown,
        signal: AbortSignal,
      ) => {
        signals.push(signal);
        return done;
      }) as unknown as () => Promise<void>);
      mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
      const onInterrupt = vi.fn();
      renderApp({ streaming: false, onInterrupt, onTranscriptEvent: vi.fn() });
      await settle();
      await act(async () => {
        (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
      });
      try {
        await submit('sleep 10');
        expect(signals).toHaveLength(1);
        expect(signals[0].aborted).toBe(false);
        await act(async () => {
          mocks.state.keyboardHandlers.at(-1)!({
            ...key,
            eventType: 'release',
            preventDefault: vi.fn(),
          });
        });
        expect(signals[0].aborted).toBe(false);
        expect(onInterrupt).not.toHaveBeenCalled();
        await act(async () => {
          mocks.state.keyboardHandlers.at(-1)!({
            ...key,
            eventType: 'press',
            preventDefault: vi.fn(),
          });
        });
        expect(signals[0].aborted).toBe(true);
        expect(onInterrupt).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          release();
          await done;
        });
        await settle();
      }
    },
  );

  // 【補足】シェル実行中にプロジェクトフック承認ダイアログが出た場合、Ctrl+C / Esc はダイアログ側の
  // 操作として扱い、実行中のシェルは中断しないこと。
  it.each([
    { name: 'c', ctrl: true, sequence: '\x03' },
    { name: 'escape', ctrl: false, sequence: '\x1b' },
  ])(
    'leaves the local shell running on $name while the project hooks approval is open',
    async (key) => {
      let release!: () => void;
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      const signals: AbortSignal[] = [];
      mocks.state.executeUserShell.mockImplementation(((
        _config: unknown,
        _command: string,
        _emit: unknown,
        signal: AbortSignal,
      ) => {
        signals.push(signal);
        return done;
      }) as unknown as () => Promise<void>);
      mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
      const props: AppProps = {
        config: CONFIG,
        settings: SETTINGS,
        logger: null,
        commands: [],
        getSessionStats,
        streaming: false,
        onTranscriptEvent: vi.fn(),
      };
      const view = render(<OpenTuiApp {...props} />);
      await settle();
      await act(async () => {
        (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
      });
      try {
        await submit('sleep 10');
        expect(signals).toHaveLength(1);
        mocks.state.pendingHookLines = ['SessionStart  ./setup.sh'];
        view.rerender(<OpenTuiApp {...props} />);
        await act(async () => {
          mocks.state.keyboardHandlers.at(-1)!({
            ...key,
            eventType: 'press',
            preventDefault: vi.fn(),
          });
        });
        expect(signals[0].aborted).toBe(false);
      } finally {
        await act(async () => {
          release();
          await done;
        });
        await settle();
      }
    },
  );

  // 【補足】モデル応答中（streaming=true）は Ctrl+C / Esc をモデル側が受け持つので、保留中のローカル
  // シェルは中断しない。モデルが落ち着いた（streaming=false）後の押下でシェルを中断する。
  // 1 つのキー入力が両方を同時に止めてしまう事故を防ぐ。
  it.each([
    { name: 'c', ctrl: true, sequence: '\x03' },
    { name: 'escape', ctrl: false, sequence: '\x1b' },
  ])(
    'keeps a held local shell alive while the model owns $name, then cancels it when the model settles',
    async (key) => {
      let release!: () => void;
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      const signals: AbortSignal[] = [];
      mocks.state.executeUserShell.mockImplementation(((
        _config: unknown,
        _command: string,
        _emit: unknown,
        signal: AbortSignal,
      ) => {
        signals.push(signal);
        return done;
      }) as unknown as () => Promise<void>);
      mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
      const onInterrupt = vi.fn();
      const props: AppProps = {
        config: CONFIG,
        settings: SETTINGS,
        logger: null,
        commands: [],
        getSessionStats,
        streaming: true,
        onInterrupt,
        onTranscriptEvent: vi.fn(),
      };
      const view = render(<OpenTuiApp {...props} />);
      await settle();
      try {
        await act(async () => {
          mocks.state.keyboardHandlers.at(-1)!({
            ...key,
            eventType: 'press',
            preventDefault: vi.fn(),
          });
        });
        expect(mocks.state.executeUserShell).not.toHaveBeenCalled();
        expect(onInterrupt).not.toHaveBeenCalled();
        await act(async () => {
          view.rerender(<OpenTuiApp {...props} streaming={false} />);
        });
        await act(async () => {
          (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
        });
        await submit('sleep 10');
        expect(signals).toHaveLength(1);
        expect(signals[0].aborted).toBe(false);
        await act(async () => {
          view.rerender(<OpenTuiApp {...props} streaming />);
        });
        await act(async () => {
          mocks.state.keyboardHandlers.at(-1)!({
            ...key,
            eventType: 'press',
            preventDefault: vi.fn(),
          });
        });
        expect(signals[0].aborted).toBe(false);
        expect(onInterrupt).not.toHaveBeenCalled();
        await act(async () => {
          view.rerender(<OpenTuiApp {...props} streaming={false} />);
        });
        await act(async () => {
          mocks.state.keyboardHandlers.at(-1)!({
            ...key,
            eventType: 'press',
            preventDefault: vi.fn(),
          });
        });
        expect(signals[0].aborted).toBe(true);
        expect(onInterrupt).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          release();
          await done;
        });
        view.unmount();
      }
    },
  );

  // 【補足】ダイアログ（/help）表示中の Ctrl+C / Esc はダイアログに譲り、シェルは中断しない。
  // ダイアログを閉じた後の押下で初めてシェルを中断する。
  it.each([
    { name: 'c', ctrl: true, sequence: '\x03' },
    { name: 'escape', ctrl: false, sequence: '\x1b' },
  ])(
    'leaves a held local shell to the dialog on $name until that dialog closes',
    async (key) => {
      let release!: () => void;
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      const signals: AbortSignal[] = [];
      mocks.state.executeUserShell.mockImplementation(((
        _config: unknown,
        _command: string,
        _emit: unknown,
        signal: AbortSignal,
      ) => {
        signals.push(signal);
        return done;
      }) as unknown as () => Promise<void>);
      mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
      const onInterrupt = vi.fn();
      renderApp({ streaming: false, onInterrupt, onTranscriptEvent: vi.fn() });
      await settle();
      await act(async () => {
        (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
      });
      try {
        await submit('sleep 10');
        expect(signals).toHaveLength(1);
        mocks.state.handleResult = {
          kind: 'open_dialog',
          request: { dialog: 'help' },
        } satisfies OpenTuiDispatchOutcome;
        await submit('/help');
        expect(screen.getByText('dialog:help')).toBeTruthy();
        await act(async () => {
          mocks.state.keyboardHandlers.at(-1)!({
            ...key,
            eventType: 'press',
            preventDefault: vi.fn(),
          });
        });
        expect(signals[0].aborted).toBe(false);
        expect(onInterrupt).not.toHaveBeenCalled();
        await act(async () => {
          (mocks.state.dialogProps?.['onClose'] as () => void)();
        });
        await settle();
        expect(screen.queryByText('dialog:help')).toBeNull();
        await act(async () => {
          mocks.state.keyboardHandlers.at(-1)!({
            ...key,
            eventType: 'press',
            preventDefault: vi.fn(),
          });
        });
        expect(signals[0].aborted).toBe(true);
        expect(onInterrupt).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          release();
          await done;
        });
        await settle();
      }
    },
  );

  // 【補足】ローカルシェル実行中は「失敗したプロンプトの再試行（onRetry）」を受け付けないこと。
  // シェルが終わってから再試行すると、ちゃんと onRetryPrompt が呼ばれる。
  it('does not retry while a held shell owns the local lane', async () => {
    let release!: () => void;
    const shellDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.state.executeUserShell.mockReturnValue(shellDone);
    mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
    const onRetryPrompt = vi.fn();
    renderApp({ onRetryPrompt, onTranscriptEvent: vi.fn() });
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });
    try {
      await submit('sleep 1');
      expect(mocks.state.executeUserShell).toHaveBeenCalledOnce();
      act(() => {
        (mocks.state.inputProps!['onRetry'] as () => void)();
      });
      expect(onRetryPrompt).not.toHaveBeenCalled();
      await act(async () => {
        release();
        await shellDone;
      });
      await settle();
      act(() => {
        (mocks.state.inputProps!['onRetry'] as () => void)();
      });
      expect(onRetryPrompt).toHaveBeenCalledOnce();
    } finally {
      await act(async () => {
        release();
        await shellDone;
      });
      await settle();
    }
  });

  // 【補足】シェル実行中に送ったプロンプトはキューに積まれて「受理」扱いになる。シェル終了後に
  // ライブターンへの送信（onSubmitPrompt）が失敗しても、そのプロンプトを捨てずにキューに残し、
  // onPopQueue（↑キー等でキューから入力欄に戻す操作）で画像・生テキストごと取り出せることを確認する。
  // 受理と返した入力を黙って失うと、ユーザーの入力が消えてしまうため。
  it('retains a previously accepted shell-blocked prompt when later live admission fails', async () => {
    let release!: () => void;
    const shellDone = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.state.executeUserShell.mockReturnValue(shellDone);
    mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
    const onSubmitPrompt = vi.fn(() => false);
    renderApp({ onSubmitPrompt, onTranscriptEvent: vi.fn() });
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });
    expect(await admit('sleep 1')).toBe(true);
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });
    expect(
      await admit('queued', ['/tmp/a.png'], {
        submittedPrompt: 'raw queued',
        deferUntilIdle: true,
      }),
    ).toBe(true);
    await act(async () => {
      release();
      await shellDone;
    });
    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);
    expect(mocks.state.inputProps?.['queueLength']).toBe(1);
    let popped: unknown;
    await act(async () => {
      popped = (mocks.state.inputProps?.['onPopQueue'] as () => unknown)();
    });
    expect(popped).toMatchObject({
      text: 'queued',
      imagePaths: ['/tmp/a.png'],
      submittedPrompt: 'raw queued',
    });
    expect(mocks.state.inputProps?.['queueLength']).toBe(0);
    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);
  });

  // 【補足】スラッシュコマンドの結果が submit_prompt（コマンドが生成したプロンプトをモデルへ送る）の場合、
  // その内容が onSubmitPrompt に渡ること。invocationEchoed: true は「コマンド呼び出し行は既に
  // 表示済みなので、生成プロンプトをユーザー行として再表示しない」という指示。
  it('sends a submit_prompt outcome to the live-turn seam', async () => {
    const onSubmitPrompt = vi.fn(() => true);
    renderApp({ onSubmitPrompt });
    await settle();
    mocks.state.handleResult = {
      kind: 'submit_prompt',
      content: 'rewind to checkpoint',
    } satisfies OpenTuiDispatchOutcome;

    await submit('/rewind apply');
    expect(onSubmitPrompt).toHaveBeenCalledWith(
      'rewind to checkpoint',
      undefined,
      {
        modelOverride: undefined,
        onComplete: undefined,
        refreshContextFilesOnWrite: undefined,
        // The recorded invocation is already on the transcript, so the live
        // turn must not echo the generated content as a second user row.
        // 記録されたコマンド呼び出しは既にトランスクリプトに出ているので、ライブターンは
        // 生成された内容を 2 つ目のユーザー行として重ねて表示してはならない。
        invocationEchoed: true,
      },
    );
  });

  // 【補足】submit_prompt に付いたターン単位のオプション（モデル上書き、書き込み時のコンテキストファイル
  // 再読込、完了コールバック、追加のプロンプト文脈）がそのまま onSubmitPrompt に渡ることを確認する。
  it("forwards a submit_prompt outcome's per-turn options to the seam", async () => {
    const onSubmitPrompt = vi.fn(() => true);
    const onComplete = async () => {};
    renderApp({ onSubmitPrompt });
    await settle();
    mocks.state.handleResult = {
      kind: 'submit_prompt',
      content: 'summarize',
      modelOverride: 'qwen3-max',
      refreshContextFilesOnWrite: true,
      onComplete,
      promptContext: ['Use the runbook'],
    } satisfies OpenTuiDispatchOutcome;

    await submit('/model summarize');
    expect(onSubmitPrompt).toHaveBeenCalledWith('summarize', undefined, {
      modelOverride: 'qwen3-max',
      refreshContextFilesOnWrite: true,
      onComplete,
      promptContext: ['Use the runbook'],
      invocationEchoed: true,
    });
  });

  // 【補足】スクリーンリーダーモードのときだけ、Shift+↑↓ / PageUp/Down / Ctrl+Home/End で会話履歴の
  // スクロールボックスを直接スクロールする（入力欄のフォーカスは動かさない）。通常モードでは
  // これらのキーを横取りしない。jsdom の要素に viewport や scrollBy を defineProperties で
  // 後付けし、OpenTUI の ScrollBox の API を模している。
  it.each([true, false])(
    'routes history keys only for screen-reader=%s without moving composer focus',
    async (screenReader) => {
      const view = renderApp({ screenReader });
      await settle();
      const scroll = view.container.querySelector('scrollbox')!;
      const scrollBy = vi.fn();
      const scrollTo = vi.fn();
      Object.defineProperties(scroll, {
        viewport: { value: { height: 18 }, configurable: true },
        scrollHeight: { value: 900, configurable: true },
        scrollBy: { value: scrollBy, configurable: true },
        scrollTo: { value: scrollTo, configurable: true },
      });
      for (const [name, shift, ctrl] of [
        ['up', true, false],
        ['down', true, false],
        ['pageup', false, false],
        ['pagedown', false, false],
        ['home', false, true],
        ['end', false, true],
      ] as const) {
        const key = {
          name,
          shift,
          ctrl,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
        };
        act(() => mocks.state.keyboardHandlers.at(-1)!(key));
        expect(key.preventDefault).toHaveBeenCalledTimes(screenReader ? 1 : 0);
      }
      expect(scrollBy.mock.calls).toEqual(
        screenReader ? [[-1], [1], [-18], [18]] : [],
      );
      expect(scrollTo.mock.calls).toEqual(screenReader ? [[0], [900]] : []);
      expect(mocks.state.inputProps?.['focus']).toBe(true);
    },
  );

  // 【補足】スクリーンリーダーモードでもダイアログ表示中は PageUp 等を履歴スクロールに使わない
  // （ダイアログ内のリスト操作を奪わないため）。
  it('keeps modal keys out of screen-reader history scrolling', async () => {
    const view = renderApp({ screenReader: true });
    await settle();
    const scroll = view.container.querySelector('scrollbox')!;
    const scrollBy = vi.fn();
    Object.defineProperties(scroll, {
      viewport: { value: { height: 18 }, configurable: true },
      scrollBy: { value: scrollBy, configurable: true },
    });
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'help' },
    };
    await submit('/help');
    act(() =>
      mocks.state.keyboardHandlers.at(-1)!({
        name: 'pageup',
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      }),
    );
    expect(scrollBy).not.toHaveBeenCalled();
  });

  // 【補足】quit 結果に含まれる「/quit を入力した履歴行の ID」（invocationItemId）が onQuit に
  // 第 2 引数として渡ること。終了処理側でその行を特定するのに使う。
  it('passes the builtin quit invocation identity to the entry', async () => {
    const onQuit = vi.fn();
    renderApp({ onQuit });
    await settle();
    const messages = [{ type: 'user', text: '/quit', id: 1 }] as never;
    mocks.state.handleResult = {
      kind: 'quit',
      messages,
      invocationItemId: 42,
    } satisfies OpenTuiDispatchOutcome;
    await submit('/quit');
    expect(onQuit).toHaveBeenCalledExactlyOnceWith(messages, 42);
  });

  // 【補足】quit 結果で onQuit（エントリー側の終了処理）にメッセージ一覧が渡ることを確認する。
  it('reaches the entry seam on a quit outcome', async () => {
    const onQuit = vi.fn();
    renderApp({ onQuit });
    await settle();
    const messages = [{ type: 'user', text: 'bye', id: 1 }] as never;
    mocks.state.handleResult = {
      kind: 'quit',
      messages,
    } satisfies OpenTuiDispatchOutcome;

    await submit('/quit');
    expect(onQuit).toHaveBeenCalledWith(messages);
  });

  // 【補足】設定 ui.disableWorkflowKeywordTrigger の変更が、再描画時に Config の
  // setWorkflowKeywordTriggerEnabled へ反映される（disable=true なら enabled=false）ことを確認する。
  it('applies live workflow opt-out changes to the selected Config', async () => {
    const apply = vi.fn();
    const config = {
      ...CONFIG,
      setWorkflowKeywordTriggerEnabled: apply,
    } as unknown as Config;
    const settings = {
      merged: { ui: { disableWorkflowKeywordTrigger: true } },
    } as LoadedSettings;
    const view = renderApp({ config, settings });
    await settle();
    expect(apply).toHaveBeenLastCalledWith(false);
    view.rerender(
      <OpenTuiApp
        config={config}
        settings={
          {
            merged: { ui: { disableWorkflowKeywordTrigger: false } },
          } as LoadedSettings
        }
        logger={null}
        commands={[]}
        getSessionStats={getSessionStats}
      />,
    );
    await settle();
    expect(apply).toHaveBeenLastCalledWith(true);
  });

  // 【補足】/settings で「再起動が必要」な変更をしたときの再起動要求は、通常の終了処理と同じ流れを通る。
  // キューを空にし（onPopQueue）、実行中ターンを中断し（onInterrupt）、その後で onQuit を呼ぶ順序を
  // invocationCallOrder（モック呼び出しの通し番号）で確認する。
  it('routes a settings restart through the existing quit cleanup flow', async () => {
    const onQuit = vi.fn();
    const onInterrupt = vi.fn();
    const onPopQueue = vi.fn();
    renderApp({ onQuit, onInterrupt, onPopQueue });
    await settle();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'settings' },
    } satisfies OpenTuiDispatchOutcome;

    await submit('/settings');
    const restart = mocks.state.dialogProps?.['onRestartRequest'];
    expect(restart).toBeTypeOf('function');
    act(() => (restart as () => void)());

    expect(onPopQueue).toHaveBeenCalledOnce();
    expect(onInterrupt).toHaveBeenCalledOnce();
    expect(onQuit).toHaveBeenCalledWith([]);
    expect(onInterrupt.mock.invocationCallOrder[0]).toBeLessThan(
      onQuit.mock.invocationCallOrder[0],
    );
  });

  // 【補足】ディスパッチャが false（スラッシュコマンドではない）を返した入力は、通常のプロンプトとして
  // onSubmitPrompt に送られる。submittedPrompt / displayText / humanInput の 3 種類のテキストが渡る。
  it('sends a non-slash input (dispatcher returns false) as a plain prompt', async () => {
    const onSubmitPrompt = vi.fn(() => true);
    renderApp({ onSubmitPrompt });
    await settle();
    mocks.state.handleResult = false;

    await submit('summarize the diff');
    expect(onSubmitPrompt).toHaveBeenCalledWith(
      'summarize the diff',
      undefined,
      {
        submittedPrompt: 'summarize the diff',
        displayText: 'summarize the diff',
        humanInput: { text: 'summarize the diff' },
      },
    );
  });

  // 【補足】長文を貼り付けると入力欄では "[Pasted Content 1200 chars]" のようなプレースホルダー表示になる。
  // モデルへは本文（body）を送りつつ、表示用テキスト・プレースホルダー→本文の対応表（pasteExpansions）・
  // 復元用の下書き（restoredDraft）もそのまま渡し、後でキューから入力欄に戻せるようにする。
  it('forwards a composer paste snapshot with the display projection into the live queue seam', async () => {
    mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
    const onSubmitPrompt = vi.fn();
    renderApp({ onSubmitPrompt });
    await settle();
    const displayText = '[Pasted Content 1200 chars]';
    const body = 'workflow payload'.padEnd(1200, 'x');
    const pasteExpansions = new Map([[displayText, body]]);
    const restoredDraft = {
      modelText: body,
      displayText,
      submittedPrompt: displayText,
      humanInput: { text: displayText },
      hasUnknownInput: false,
      pasteExpansions,
    };
    await submit(body, undefined, {
      displayText,
      humanInput: { text: displayText },
      pasteExpansions,
      restoredDraft,
    });
    expect(onSubmitPrompt).toHaveBeenCalledWith(body, undefined, {
      submittedPrompt: body,
      displayText,
      humanInput: { text: displayText },
      pasteExpansions,
      restoredDraft,
    });
  });

  // 【補足】スラッシュコマンドが生成したプロンプト（submit_prompt）には、入力欄の下書き情報
  // （restoredDraft / humanInput など）を付けないこと。生成プロンプトは人間の入力ではないため、
  // それを付けるとキューから戻したときに生成文が入力欄に出てしまう。
  it('does not forward restored composer metadata into a generated slash prompt', async () => {
    const onSubmitPrompt = vi.fn();
    renderApp({ onSubmitPrompt });
    await settle();
    mocks.state.handleResult = {
      kind: 'submit_prompt',
      content: 'generated prompt',
    };
    await submit('/generate', undefined, {
      displayText: '/generate',
      humanInput: { text: '/generate' },
      restoredDraft: {
        modelText: '/generate',
        displayText: '/generate',
        submittedPrompt: '/generate',
        humanInput: { text: '/generate' },
        hasUnknownInput: false,
      },
    });
    expect(onSubmitPrompt).toHaveBeenCalledOnce();
    const options = onSubmitPrompt.mock.calls[0]?.[2];
    expect(options).not.toHaveProperty('restoredDraft');
    expect(options).not.toHaveProperty('humanInput');
    expect(options).not.toHaveProperty('hasUnknownInput');
  });

  // 【補足】画像パスはテキストに埋め込まず、第 2 引数の配列として別に渡すこと。
  it('passes pasted image paths through structured, not folded into the text', async () => {
    const onSubmitPrompt = vi.fn(() => true);
    renderApp({ onSubmitPrompt });
    await settle();
    mocks.state.handleResult = false;

    await submit('what is in these', ['a.png', 'b.png']);
    // The shell has no business choosing an image encoding: the entry layer
    // builds the real parts (ink: attachments), so the paths stay separate.
    // シェルが画像のエンコード方法を決めるべきではない。実際の送信パーツはエントリー層が組み立てる
    // （Ink 版でいう attachments）ので、パスは分けたまま渡す。
    expect(onSubmitPrompt).toHaveBeenCalledWith(
      'what is in these',
      ['a.png', 'b.png'],
      {
        submittedPrompt: 'what is in these',
        displayText: 'what is in these',
        humanInput: { text: 'what is in these' },
      },
    );
  });

  // 【補足】`@src/a.ts` のようなファイル参照（@-mention）はシェルでは展開せず、そのまま渡すこと。
  it('forwards an @-mention raw, leaving expansion to the stream layer', async () => {
    const onSubmitPrompt = vi.fn(() => true);
    renderApp({ onSubmitPrompt });
    await settle();
    mocks.state.handleResult = false;

    // Expanding here would miss the text a turn queues mid-way, so the shell
    // hands over what was typed and `livePromptEvents` resolves the mentions.
    // ここで展開すると、ターンの途中でキューに積まれたテキストを取りこぼす。だからシェルは入力された
    // ままを渡し、`livePromptEvents`（live-session.ts）がメンションを解決する。
    await submit('summarize @src/a.ts');
    expect(onSubmitPrompt).toHaveBeenCalledWith(
      'summarize @src/a.ts',
      undefined,
      {
        submittedPrompt: 'summarize @src/a.ts',
        displayText: 'summarize @src/a.ts',
        humanInput: { text: 'summarize @src/a.ts' },
      },
    );
  });

  // 【補足】「Read context files: …」（読み込んだ AGENTS.md 等のコンテキストファイルの告知）は、
  // 表示中のトランスクリプトにつき 1 回だけ出す。履歴クリア後は再び 1 回出す。
  it('announces the context files once per visible transcript', async () => {
    const onTranscriptEvent = vi.fn();
    renderApp({
      config: {
        ...CONFIG,
        getContextFilePaths: () => ['/repo/AGENTS.md'],
      } as unknown as Config,
      onTranscriptEvent,
      onSubmitPrompt: vi.fn(),
    });
    await settle();
    mocks.state.handleResult = false;

    const announced = () =>
      onTranscriptEvent.mock.calls
        .map(([event]) => event as { type?: string; text?: string })
        .filter((event) => event.type === 'info')
        .map((event) => event.text)
        .filter((text) => text?.startsWith(CONTEXT_FILES_ANNOUNCEMENT_PREFIX));

    await submit('first prompt');
    expect(announced()).toEqual(['Read context files: /repo/AGENTS.md']);

    // The files stay attached for the whole session, so ink announces them
    // once rather than on every prompt.
    // ファイルはセッション中ずっと添付されたままなので、Ink 版はプロンプトごとではなく 1 回だけ告知する。
    await submit('second prompt');
    expect(announced()).toEqual(['Read context files: /repo/AGENTS.md']);

    // A clear wipes the emitted row, so ink re-arms and announces again.
    // クリアで告知行が消えるので、Ink 版は告知フラグを戻して再度告知する。
    const host = mocks.state.host as { clearItems: () => void };
    await act(async () => {
      host.clearItems();
    });
    await submit('third prompt');
    expect(announced()).toEqual([
      'Read context files: /repo/AGENTS.md',
      'Read context files: /repo/AGENTS.md',
    ]);
  });

  // 【補足】起動時の履歴（startup）やリセットで読み込んだ履歴（reset）に既に告知行があれば、
  // 「告知済み」フラグ（latch）を引き継ぎ、重複して告知しないことを確認する。
  it.each(['startup', 'reset'] as const)(
    'retains the context announcement latch from %s history',
    async (source) => {
      const history: HistoryItem[] = [
        {
          id: 1,
          type: 'info',
          text: 'Read context files: /repo/AGENTS.md',
          display: { suppressOnRestore: true },
        },
      ];
      const onTranscriptEvent = vi.fn();
      renderApp({
        config: {
          ...CONFIG,
          getContextFilePaths: () => ['/repo/AGENTS.md'],
        } as unknown as Config,
        startupHistory: source === 'startup' ? history : [],
        onTranscriptEvent,
        onSubmitPrompt: vi.fn(() => true),
      });
      await settle();
      const host = mocks.state.host as OpenTuiAppHost;
      if (source === 'reset') {
        act(() => {
          host.loadHistory(history);
          host.resetTranscript(projectHistoryToStreamEvents(history, {}));
        });
      }
      mocks.state.handleResult = false;
      await submit('after restore');
      expect(onTranscriptEvent).not.toHaveBeenCalled();
      act(() => host.clearItems());
      await submit('after clear');
      expect(onTranscriptEvent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          type: 'info',
          text: 'Read context files: /repo/AGENTS.md',
        }),
      );
    },
  );

  // 【補足】onSubmitPrompt が渡されていない（ライブターン未接続）状態で通常プロンプトを送ると、
  // 黙って捨てずに「接続されていない」旨の案内を表示すること。
  it('reports a not-wired notice for a plain prompt when no seam is provided', async () => {
    renderApp();
    await settle();
    mocks.state.handleResult = false;

    await submit('hello there');
    expect(
      screen.getByText('The live prompt turn is not wired in this shell.'),
    ).toBeTruthy();
  });

  // 【補足】古い Config のディスパッチャでコマンド再読み込み（reloadCommands）が進行中に、新しい Config へ
  // 切り替わった（ディスパッチャも作り直された）ケース。古い再読み込みが後から完了しても、
  // その結果（staleCommands）が新しいアプリのコマンド一覧を上書きしないことを確認する。
  // 非同期処理の「遅れて届く古い結果」による状態破壊を防ぐための典型的なテスト。
  it('does not publish a disposed dispatcher reload into the successor app command list', async () => {
    const initialCommands: readonly SlashCommand[] = [
      {
        name: 'before-reload',
        description: 'Before',
        kind: CommandKind.BUILT_IN,
      },
    ];
    const successorCommands: readonly SlashCommand[] = [
      {
        name: 'healthy-successor',
        description: 'Healthy',
        kind: CommandKind.BUILT_IN,
      },
    ];
    const staleCommands: readonly SlashCommand[] = [
      {
        name: 'abandoned-config',
        description: 'Old',
        kind: CommandKind.BUILT_IN,
      },
    ];
    let release!: (commands: readonly SlashCommand[]) => void;
    const held = new Promise<readonly SlashCommand[]>((resolve) => {
      release = resolve;
    });
    const firstConfig = {
      ...CONFIG,
      getTargetDir: () => '/owned/first',
      getSessionId: () => 'session-first',
    } as unknown as Config;
    const nextConfig = {
      ...CONFIG,
      getTargetDir: () => '/owned/next',
      getSessionId: () => 'session-next',
    } as unknown as Config;
    const props = {
      config: firstConfig,
      settings: SETTINGS,
      logger: null,
      commands: initialCommands,
      getSessionStats,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();
    const firstHost = mocks.state.host as OpenTuiAppHost;
    mocks.state.loadCommandsOverride = () => held;
    let pending!: Promise<void>;
    act(() => {
      pending = Promise.resolve(firstHost.reloadCommands()).catch(
        () => undefined,
      );
    });
    try {
      expect(mocks.state.dispatcherConstructions).toBe(1);
      await act(async () => {
        view.rerender(
          <OpenTuiApp
            {...props}
            config={nextConfig}
            commands={successorCommands}
          />,
        );
      });
      await settle();
      expect(mocks.state.dispatcherConstructions).toBe(2);
      expect(mocks.state.host).not.toBe(firstHost);
      expect(mocks.state.inputProps?.['config']).toBe(nextConfig);
      mocks.state.handleResult = {
        kind: 'open_dialog',
        request: { dialog: 'help' },
      } satisfies OpenTuiDispatchOutcome;
      await submit('/help');
      expect(screen.getByText('dialog:help')).toBeTruthy();
      expect(mocks.state.dialogProps?.['commands']).toEqual(successorCommands);
      await act(async () => {
        (mocks.state.dialogProps?.['onClose'] as () => void)();
      });
      await act(async () => {
        release(staleCommands);
        await pending;
      });
      await submit('/help');
      expect(screen.getByText('dialog:help')).toBeTruthy();
      expect(mocks.state.dialogProps?.['config']).toBe(nextConfig);
      expect(mocks.state.dialogProps?.['commands']).toEqual(successorCommands);
    } finally {
      release(staleCommands);
      await act(async () => {
        await pending;
      });
      view.unmount();
    }
  });

  // 【補足】コマンドレジストリの読み込みに失敗したら、以後の送信はモデルへ流さず、
  // 失敗理由（registry exploded）付きのエラーを表示して拒否する。
  it('rejects submissions after a failed dispatcher init', async () => {
    const onSubmitPrompt = vi.fn(() => true);
    mocks.state.loadRejects = true;
    renderApp({ commands: undefined, onSubmitPrompt });
    await settle();

    await submit('/help');
    expect(onSubmitPrompt).not.toHaveBeenCalled();
    expect(
      screen.getByText(/failed to initialize \(registry exploded\)/),
    ).toBeTruthy();
  });

  // 【補足】ホストに追加されたユーザー行が、入力欄の入力履歴（↑キーで呼び出す userMessages）に入ること。
  it('drives the composer history from the host transcript', async () => {
    renderApp();
    await settle();
    const host = mocks.state.host as {
      addItem: (item: unknown, ts: number) => void;
    };
    await act(async () => {
      host.addItem({ type: 'user', text: 'earlier question' }, 1000);
    });
    const userMessages = mocks.state.inputProps?.['userMessages'] as string[];
    expect(userMessages).toContain('earlier question');
  });

  // 【補足】入力履歴は「ログに保存された過去セッションの入力（logger.getPreviousUserMessages）」と
  // 「今回のセッションの入力（userMessages）」を新しい順にマージし、重複を除いたもの。
  // 保存済み履歴の再取得は、ストリーミング状態の変化では行わず、履歴が変わったときだけ行う
  // （無駄なディスク読み込みを避けるため）。
  it('merges newest real prompts and refreshes persisted history only when history changes', async () => {
    let past = ['X', 'A', 'Y'];
    const getPreviousUserMessages = vi.fn(async () => past);
    renderApp({
      userMessages: ['B', 'A', 'B'],
      logger: { getPreviousUserMessages } as unknown as AppProps['logger'],
    });
    await settle();
    expect(mocks.state.inputProps?.['userMessages']).toEqual([
      'Y',
      'X',
      'A',
      'B',
    ]);
    const host = mocks.state.host as OpenTuiAppHost;
    await act(async () => host.setStreaming(true));
    expect(getPreviousUserMessages).toHaveBeenCalledTimes(1);
    past = ['X'];
    await act(async () => {
      host.addItem({ type: 'info', text: 'History changed' }, 1);
    });
    expect(getPreviousUserMessages).toHaveBeenCalledTimes(2);
    expect(mocks.state.inputProps?.['userMessages']).toEqual(['X', 'A', 'B']);
  });

  // 【補足】古いセッションの履歴読み込みが、セッション切り替え後に遅れて完了しても、その結果（'stale'）で
  // 新しいセッションの入力履歴を上書きしないこと。
  it('ignores a late persisted-history result after session replacement', async () => {
    let finishOld!: (texts: string[]) => void;
    let sessionId = 'old';
    const getPreviousUserMessages = vi
      .fn()
      .mockReturnValueOnce(
        new Promise<string[]>((resolve) => {
          finishOld = resolve;
        }),
      )
      .mockResolvedValue(['fresh']);
    const props: AppProps = {
      config: { ...CONFIG, getSessionId: () => sessionId } as Config,
      settings: SETTINGS,
      logger: { getPreviousUserMessages } as unknown as AppProps['logger'],
      commands: [],
      getSessionStats,
      userMessages: [],
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();
    sessionId = 'new';
    await act(async () => view.rerender(<OpenTuiApp {...props} />));
    expect(mocks.state.inputProps?.['userMessages']).toEqual(['fresh']);
    await act(async () => finishOld(['stale']));
    expect(mocks.state.inputProps?.['userMessages']).toEqual(['fresh']);
  });

  // 【補足】入力履歴の呼び出しには、ライブ側の表示用テキスト（userMessages props）を優先して使い、
  // ホスト履歴の生テキストでは置き換えない。新しいセッション（userMessages=[]）では空になる。
  it('uses the live display projection for recall and clears it on a new session', async () => {
    const raw = '<system-reminder>literal</system-reminder> workflow';
    const view = renderApp({ userMessages: [raw] });
    await settle();
    const host = mocks.state.host as {
      addItem: (item: unknown, ts: number) => void;
    };
    await act(async () => {
      host.addItem({ type: 'user', text: 'old host history' }, 1000);
    });
    expect(mocks.state.inputProps?.['userMessages']).toEqual([raw]);
    view.rerender(
      <OpenTuiApp
        config={CONFIG}
        settings={SETTINGS}
        logger={null}
        commands={[]}
        getSessionStats={getSessionStats}
        userMessages={[]}
      />,
    );
    await settle();
    expect(mocks.state.inputProps?.['userMessages']).toEqual([]);
  });

  // 【補足】ホストへの履歴書き込み（addItem）が、ID を採番した正規の履歴項目（canonicalHistoryItem）を
  // 添えたイベントとして onTranscriptEvent に届くこと。同一オブジェクト参照であることも確認する
  // （ライブ側が同じ項目を共有することで、後の巻き戻し等で突き合わせができる）。
  it('routes a host history write to the live transcript (U-28)', async () => {
    const onTranscriptEvent = vi.fn();
    renderApp({ onTranscriptEvent });
    await settle();
    const host = mocks.state.host as OpenTuiAppHost;
    await act(async () => {
      host.addItem({ type: 'info', text: 'Report filed.' }, 1000);
    });
    const history = host.getHistory();
    expect(history).toEqual([
      { type: 'info', text: 'Report filed.', id: 1001 },
    ]);
    expect(onTranscriptEvent).toHaveBeenCalledExactlyOnceWith({
      type: 'info',
      text: 'Report filed.',
      historyId: history[0].id,
      canonicalHistoryItem: history[0],
    });
    expect(onTranscriptEvent.mock.calls[0][0].canonicalHistoryItem).toBe(
      history[0],
    );
  });

  // 【補足】ホストの履歴クリア（/clear 等）が、空配列でのトランスクリプトリセットとして届くこと。
  it('routes a host clear to an empty transcript reset (U-29)', async () => {
    const onTranscriptReset = vi.fn();
    renderApp({ onTranscriptReset });
    await settle();
    const host = mocks.state.host as { clearItems: () => void };
    await act(async () => {
      host.clearItems();
    });
    expect(onTranscriptReset).toHaveBeenCalledWith([]);
  });

  // 【補足】新しいセッション開始（startNewSession）で、エントリー側の onStartNewSession に新 ID が渡ること。
  it('routes the session re-key to the entry seam', async () => {
    const onStartNewSession = vi.fn();
    renderApp({ onStartNewSession });
    await settle();
    const host = mocks.state.host as {
      startNewSession: (id: string) => void;
    };
    await act(async () => {
      host.startNewSession('sess-2');
    });
    expect(onStartNewSession).toHaveBeenCalledWith('sess-2');
    expect(screen.queryByText(/not re-keyed/)).toBeNull();
  });

  // 【補足】onStartNewSession が未接続なら、UI 側の状態が新セッションに切り替わっていないことを
  // 警告として表示する（黙って古い状態を使い続けないため）。
  it('reports when no owner is wired to re-key the session state', async () => {
    renderApp();
    await settle();
    const host = mocks.state.host as {
      startNewSession: (id: string) => void;
    };
    await act(async () => {
      host.startNewSession('sess-2');
    });
    expect(
      screen.getByText('Session state was not re-keyed for the new session.'),
    ).toBeTruthy();
  });

  // 【補足】拡張機能（extension）のマーケットプレイスから「どのプラグインを入れるか」をユーザーに
  // 選ばせる要求の検証。ExtensionManager に setRequestChoicePlugin でコールバックを登録しておき、
  // 拡張機能側がそれを呼ぶと UI に選択ダイアログ（ExtensionPluginChoice）が出て、選択結果で
  // Promise が解決される。同意（consent）・設定入力（setting）の要求と同じ FIFO キューを共有する。
  // owner() はこれら 3 種類の登録関数をモックした Config を作るヘルパー。
  describe('direct marketplace choice owner', () => {
    type Manager = ReturnType<Config['getExtensionManager']>;
    type ChoiceRequest = Parameters<Manager['setRequestChoicePlugin']>[0];
    type SettingRequest = NonNullable<
      Parameters<Manager['setRequestSetting']>[0]
    >;
    type ConsentRequest = Parameters<Manager['setRequestConsent']>[0];
    const marketplace: Parameters<ChoiceRequest>[0] = {
      name: 'Owned marketplace',
      owner: { name: 'Owned', email: 'owned@example.invalid' },
      plugins: [
        {
          name: 'alpha',
          version: '1.0.0',
          source: './alpha',
          description: 'Owned Alpha',
        },
        {
          name: 'beta',
          version: '1.0.0',
          source: './beta',
          description: 'Owned Beta',
        },
      ],
    };
    function owner() {
      const register = vi.fn<(request: ChoiceRequest) => void>();
      const setting = vi.fn<(request: SettingRequest) => void>();
      const consent = vi.fn<(request: ConsentRequest) => void>();
      const config = {
        ...CONFIG,
        getExtensionManager: () => ({
          setRequestChoicePlugin: register,
          setRequestSetting: setting,
          setRequestConsent: consent,
        }),
      } as unknown as Config;
      return {
        config,
        register,
        request: () => register.mock.calls.at(-1)![0],
        setting: () => setting.mock.calls.at(-1)![0],
        consent: () => consent.mock.calls.at(-1)![0],
      };
    }
    function shell(config: Config, streaming = false) {
      return (
        <OpenTuiApp
          config={config}
          settings={SETTINGS}
          logger={null}
          commands={[]}
          getSessionStats={getSessionStats}
          streaming={streaming}
        />
      );
    }
    function permission() {
      return mocks.state.extensionChoiceProps!['permission'] as {
        resolve: (name: string) => void;
        cancel: () => void;
      };
    }
    // 【補足】選択したプラグイン名で Promise が解決されること、再描画しても登録が作り直されず
    // 保留中の選択が失われないこと、解決後は入力欄に戻ることを確認する。
    it('resolves the selected plugin and preserves pending choice across rerenders', async () => {
      const o = owner();
      const view = render(shell(o.config));
      await settle();
      let pending!: Promise<string>;
      await act(async () => {
        pending = o.request()(marketplace);
      });
      expect(
        screen.getByText('extension-choice:Owned marketplace'),
      ).toBeTruthy();
      expect(screen.queryByText('input-prompt')).toBeNull();
      view.rerender(shell(o.config, true));
      await settle();
      expect(o.register).toHaveBeenCalledTimes(1);
      await act(async () => permission().resolve('beta'));
      await expect(pending).resolves.toBe('beta');
      expect(screen.getByText('input-prompt')).toBeTruthy();
    });
    // 【補足】キャンセル時は空文字で解決せず、エラーで reject すること（空名を正当な選択と誤解させない）。
    it('rejects cancellation rather than supplying an empty plugin name', async () => {
      const o = owner();
      render(shell(o.config));
      await settle();
      let pending!: Promise<string>;
      await act(async () => {
        pending = o.request()(marketplace);
      });
      const rejected = pending.catch((error: unknown) => error);
      await act(async () => permission().cancel());
      await expect(rejected).resolves.toMatchObject({
        message: 'Plugin selection cancelled.',
      });
      expect(screen.getByText('input-prompt')).toBeTruthy();
    });
    // 【補足】連続した 2 つの選択要求は順番に 1 つずつ表示され、1 つ目のダイアログの古いハンドルから
    // 後で resolve が呼ばれても 2 つ目の結果に混ざらないことを確認する。
    it('keeps consecutive choices independent and ignores a stale submit', async () => {
      const o = owner();
      render(shell(o.config));
      await settle();
      let first!: Promise<string>;
      let second!: Promise<string>;
      await act(async () => {
        first = o.request()(marketplace);
        second = o.request()({ ...marketplace, name: 'Second marketplace' });
      });
      const old = permission();
      expect(
        screen.queryByText('extension-choice:Second marketplace'),
      ).toBeNull();
      await act(async () => old.resolve('alpha'));
      await expect(first).resolves.toBe('alpha');
      expect(
        screen.getByText('extension-choice:Second marketplace'),
      ).toBeTruthy();
      const next = permission();
      expect(next).not.toBe(old);
      await act(async () => old.resolve('stale'));
      expect(
        screen.getByText('extension-choice:Second marketplace'),
      ).toBeTruthy();
      await act(async () => next.resolve('beta'));
      await expect(second).resolves.toBe('beta');
    });
    // 【補足】同意・選択・設定入力の要求を同時に出したとき、到着順（FIFO）に 1 つずつ表示され、
    // それぞれの Promise が自分の結果だけで解決されることを確認する。
    it('shares FIFO with consent and setting without mixing resolutions', async () => {
      const o = owner();
      render(shell(o.config));
      await settle();
      let consent!: Promise<void>;
      let choice!: Promise<string>;
      let setting!: Promise<string>;
      await act(async () => {
        consent = o.consent()({
          extensionConfig: { name: 'consent-first', version: '1.0.0' },
          originSource: 'QwenCode',
        });
        choice = o.request()(marketplace);
        setting = o.setting()({
          name: 'Final setting',
          description: 'Owned',
          envVar: 'OWNED_VALUE',
        });
      });
      expect(
        screen.getByText(/Installing extension "consent-first"/),
      ).toBeTruthy();
      expect(
        screen.queryByText('extension-choice:Owned marketplace'),
      ).toBeNull();
      await act(async () =>
        (
          mocks.state.actionConfirmProps!['onResolve'] as (yes: boolean) => void
        )(true),
      );
      await expect(consent).resolves.toBeUndefined();
      expect(
        screen.getByText('extension-choice:Owned marketplace'),
      ).toBeTruthy();
      expect(screen.queryByText('extension-setting:Final setting')).toBeNull();
      await act(async () => permission().resolve('beta'));
      await expect(choice).resolves.toBe('beta');
      expect(screen.getByText('extension-setting:Final setting')).toBeTruthy();
      await act(async () =>
        (
          mocks.state.extensionSettingProps!['permission'] as {
            resolve: (value: string) => void;
          }
        ).resolve('value'),
      );
      await expect(setting).resolves.toBe('value');
    });
    // 【補足】シェルが別 Config に置き換わった（replacement）か、アンマウントされた（unmount）とき、
    // 保留中の選択要求も、古い登録関数（captured）による新規要求も「キャンセル」で reject されること。
    // 古いダイアログのハンドルが後から resolve しても無視され、新しい Config 側は独立して動く。
    // これが無いと、画面が消えた後も拡張機能のインストール処理が永久に待ち続けてしまう。
    it.each(['replacement', 'unmount'] as const)(
      'rejects pending and captured choices on %s',
      async (change) => {
        const old = owner();
        const next = owner();
        const view = render(shell(old.config));
        await settle();
        const captured = old.request();
        let pending!: Promise<string>;
        await act(async () => {
          pending = captured(marketplace);
        });
        const rejected = pending.catch((error: unknown) => error);
        const late = permission().resolve;
        await act(async () => {
          if (change === 'replacement') view.rerender(shell(next.config));
          else view.unmount();
        });
        await expect(rejected).resolves.toMatchObject({
          message: 'Plugin selection cancelled.',
        });
        await expect(captured(marketplace)).rejects.toThrow(
          'Plugin selection cancelled.',
        );
        await act(async () => late('stale'));
        if (change === 'replacement') {
          let fresh!: Promise<string>;
          await act(async () => {
            fresh = next.request()(marketplace);
          });
          await act(async () => permission().resolve('beta'));
          await expect(fresh).resolves.toBe('beta');
          expect(next.register).toHaveBeenCalledTimes(1);
        }
      },
    );
  });

  // 【補足】拡張機能が必要とする設定値（環境変数など）の入力をユーザーに求める要求の検証。
  // 構造は上の「プラグイン選択」と同じで、setRequestSetting に登録したコールバック経由で
  // ExtensionSettingInput ダイアログを出し、入力値で Promise を解決する。
  describe('direct extension setting owner', () => {
    type Manager = ReturnType<Config['getExtensionManager']>;
    type SettingRequest = NonNullable<
      Parameters<Manager['setRequestSetting']>[0]
    >;
    type ConsentRequest = Parameters<Manager['setRequestConsent']>[0];
    const setting = {
      name: 'Owned label',
      description: 'Required label',
      envVar: 'OWNED_LABEL',
    };
    function owner() {
      const register = vi.fn<(request: SettingRequest) => void>();
      const consent = vi.fn<(request: ConsentRequest) => void>();
      const config = {
        ...CONFIG,
        getExtensionManager: () => ({
          setRequestSetting: register,
          setRequestChoicePlugin: vi.fn(),
          setRequestConsent: consent,
        }),
      } as unknown as Config;
      return {
        config,
        register,
        request: () => register.mock.calls.at(-1)![0],
        consent: () => consent.mock.calls.at(-1)![0],
      };
    }
    function shell(config: Config, streaming = false) {
      return (
        <OpenTuiApp
          config={config}
          settings={SETTINGS}
          logger={null}
          commands={[]}
          getSessionStats={getSessionStats}
          streaming={streaming}
        />
      );
    }
    function permission() {
      return mocks.state.extensionSettingProps!['permission'] as {
        resolve: (value: string) => void;
        cancel: () => void;
      };
    }
    // 【補足】設定入力ダイアログが入力欄の代わりに表示され、再描画でも登録が維持され、
    // 入力した値がそのまま（加工されずに）返ることを確認する。
    it('owns setting input instead of composer and keeps exact value across rerenders', async () => {
      const o = owner();
      const view = render(shell(o.config));
      await settle();
      let pending!: Promise<string>;
      await act(async () => {
        pending = o.request()(setting);
      });
      expect(screen.getByText('extension-setting:Owned label')).toBeTruthy();
      expect(screen.queryByText('input-prompt')).toBeNull();
      view.rerender(shell(o.config, true));
      await settle();
      expect(o.register).toHaveBeenCalledTimes(1);
      await act(async () => permission().resolve('owned-value'));
      await expect(pending).resolves.toBe('owned-value');
      expect(screen.getByText('input-prompt')).toBeTruthy();
    });
    // 【補足】設定入力と同意要求が 1 つの FIFO キューで順番に処理され、結果が混ざらないこと。
    it('keeps settings and consent in one FIFO without sharing resolution', async () => {
      const o = owner();
      render(shell(o.config));
      await settle();
      let value!: Promise<string>;
      let consent!: Promise<void>;
      await act(async () => {
        value = o.request()(setting);
        consent = o.consent()({
          extensionConfig: { name: 'queued', version: '1.0.0' },
          originSource: 'QwenCode',
        });
      });
      expect(screen.getByText('extension-setting:Owned label')).toBeTruthy();
      expect(screen.queryByText(/Installing extension "queued"/)).toBeNull();
      await act(async () => permission().resolve('exact'));
      await expect(value).resolves.toBe('exact');
      expect(screen.getByText(/Installing extension "queued"/)).toBeTruthy();
      await act(async () =>
        (
          mocks.state.actionConfirmProps!['onResolve'] as (yes: boolean) => void
        )(true),
      );
      await expect(consent).resolves.toBeUndefined();
    });
    // 【補足】連続した設定入力要求が独立して処理され、古いダイアログからの遅れた送信が無視されること。
    it('keeps consecutive setting requests independent and ignores the old submit', async () => {
      const o = owner();
      render(shell(o.config));
      await settle();
      let first!: Promise<string>;
      let second!: Promise<string>;
      await act(async () => {
        first = o.request()(setting);
        second = o.request()({
          ...setting,
          name: 'Second label',
          envVar: 'SECOND_LABEL',
        });
      });
      const old = permission();
      expect(screen.queryByText('extension-setting:Second label')).toBeNull();
      await act(async () => old.resolve('first-value'));
      await expect(first).resolves.toBe('first-value');
      expect(screen.getByText('extension-setting:Second label')).toBeTruthy();
      const next = permission();
      expect(next).not.toBe(old);
      await act(async () => old.resolve('stale-value'));
      expect(screen.getByText('extension-setting:Second label')).toBeTruthy();
      await act(async () => next.resolve('second-value'));
      await expect(second).resolves.toBe('second-value');
    });
    // 【補足】キャンセル時は値を確定させず reject し、入力欄に戻ること。
    it('rejects a cancelled setting without committing a value', async () => {
      const o = owner();
      render(shell(o.config));
      await settle();
      let pending!: Promise<string>;
      await act(async () => {
        pending = o.request()(setting);
      });
      const rejected = pending.catch((error: unknown) => error);
      await act(async () => permission().cancel());
      await expect(rejected).resolves.toMatchObject({
        message: 'Setting input cancelled',
      });
      expect(screen.getByText('input-prompt')).toBeTruthy();
    });
    // 【補足】置き換え・アンマウント時に保留中・古い登録関数経由の設定要求がキャンセル扱いになること
    // （プラグイン選択の同名テストと同じ趣旨）。
    it.each(['replacement', 'unmount'] as const)(
      'rejects stale setting ownership on %s',
      async (change) => {
        const old = owner();
        const next = owner();
        const view = render(shell(old.config));
        await settle();
        const captured = old.request();
        let pending!: Promise<string>;
        await act(async () => {
          pending = captured(setting);
        });
        const rejected = pending.catch((error: unknown) => error);
        const late = permission().resolve;
        await act(async () => {
          if (change === 'replacement') view.rerender(shell(next.config));
          else view.unmount();
        });
        await expect(rejected).resolves.toMatchObject({
          message: 'Setting input cancelled',
        });
        await expect(captured(setting)).rejects.toThrow(
          'Setting input cancelled',
        );
        await act(async () => late('stale'));
        if (change === 'replacement') {
          let fresh!: Promise<string>;
          await act(async () => {
            fresh = next.request()(setting);
          });
          await act(async () => permission().resolve('new'));
          await expect(fresh).resolves.toBe('new');
          expect(next.register).toHaveBeenCalledTimes(1);
        }
      },
    );
  });

  // 【補足】拡張機能インストール時の同意（「この拡張をインストールしますか？」）要求の検証。
  // setRequestConsent に登録したコールバックが呼ばれると、OpenTuiActionConfirmation（Yes/No の確認）
  // が表示され、Yes なら resolve、No なら「Installation cancelled」で reject される。
  // answer(yes) はその確認ダイアログの onResolve を直接呼ぶヘルパー。
  describe('direct extension consent owner', () => {
    type Consent = Parameters<
      ReturnType<Config['getExtensionManager']>['setRequestConsent']
    >[0];
    const options = (name: string) => ({
      extensionConfig: { name, version: '1.0.0' },
      originSource: 'QwenCode' as const,
    });
    function owner() {
      const register = vi.fn<(request: Consent) => void>();
      const config = {
        ...CONFIG,
        getExtensionManager: () => ({
          setRequestConsent: register,
          setRequestSetting: vi.fn(),
          setRequestChoicePlugin: vi.fn(),
        }),
      } as unknown as Config;
      return {
        config,
        register,
        request: () => register.mock.calls.at(-1)![0],
      };
    }
    function shell(config: Config, streaming = false) {
      return (
        <OpenTuiApp
          config={config}
          settings={SETTINGS}
          logger={null}
          commands={[]}
          getSessionStats={getSessionStats}
          streaming={streaming}
        />
      );
    }
    const answer = (yes: boolean) =>
      (mocks.state.actionConfirmProps!['onResolve'] as (yes: boolean) => void)(
        yes,
      );

    // 【補足】同意プロンプトが文字列ではなく OpenTUI のネイティブテキスト要素（モックでは span）として
    // 渡されること、再描画しても保留中の要求が維持されることを確認する。
    it('formats direct consent and preserves its pending owner on ordinary rerenders', async () => {
      const o = owner();
      const view = render(shell(o.config));
      await settle();
      let pending!: Promise<void>;
      await act(async () => {
        pending = o.request()(options('owned'));
      });
      const prompt = mocks.state.actionConfirmProps!['prompt'];
      expect(isValidElement(prompt)).toBe(true);
      if (!isValidElement(prompt))
        throw new Error('native prompt node missing');
      // buildJsxRuntime maps native text to span; raw strings still fail above.
      // buildJsxRuntime はネイティブの text 要素を span に変換する。生の文字列なら上の isValidElement で失敗する。
      expect(prompt.type).toBe('span');
      expect(screen.getByText(/Installing extension "owned"/)).toBeTruthy();
      view.rerender(shell(o.config, true));
      await settle();
      expect(o.register).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/Installing extension "owned"/)).toBeTruthy();
      await act(async () => answer(true));
      await expect(pending).resolves.toBeUndefined();
    });

    // 【補足】2 つの同意要求が順に表示され、1 つ目の Yes と 2 つ目の No がそれぞれ自分の Promise だけに
    // 反映されることを確認する。
    it('keeps independent FIFO Yes and No resolutions', async () => {
      const o = owner();
      render(shell(o.config));
      await settle();
      let first!: Promise<void>;
      let second!: Promise<void>;
      await act(async () => {
        first = o.request()(options('first'));
        second = o.request()(options('second'));
      });
      const rejected = second.catch((error: unknown) => error);
      expect(screen.getByText(/Installing extension "first"/)).toBeTruthy();
      expect(screen.queryByText(/Installing extension "second"/)).toBeNull();
      await act(async () => answer(true));
      await expect(first).resolves.toBeUndefined();
      expect(screen.getByText(/Installing extension "second"/)).toBeTruthy();
      await act(async () => answer(false));
      await expect(rejected).resolves.toMatchObject({
        message: expect.stringContaining('Installation cancelled'),
      });
    });

    // 【補足】置き換え・アンマウント時に保留中の同意要求と古い登録関数がキャンセル扱いになり、
    // 古いダイアログの遅れた Yes が新しい側に影響しないことを確認する。
    it.each(['replacement', 'unmount'] as const)(
      'rejects pending and captured stale callbacks on %s',
      async (change) => {
        const old = owner();
        const next = owner();
        const view = render(shell(old.config));
        await settle();
        const captured = old.request();
        let pending!: Promise<void>;
        await act(async () => {
          pending = captured(options('old'));
        });
        const rejected = pending.catch((error: unknown) => error);
        const late = mocks.state.actionConfirmProps!['onResolve'] as (
          yes: boolean,
        ) => void;
        await act(async () => {
          if (change === 'replacement') view.rerender(shell(next.config));
          else view.unmount();
        });
        await expect(rejected).resolves.toMatchObject({
          message: expect.stringContaining('Installation cancelled'),
        });
        await expect(captured(options('stale'))).rejects.toThrow(
          'Extension installation cancelled',
        );
        await act(async () => late(true));
        if (change === 'replacement') {
          expect(screen.queryByText(/Installing extension "old"/)).toBeNull();
          let fresh!: Promise<void>;
          await act(async () => {
            fresh = next.request()(options('new'));
          });
          await act(async () => answer(true));
          await expect(fresh).resolves.toBeUndefined();
          expect(next.register).toHaveBeenCalledTimes(1);
        }
      },
    );
  });

  // 【補足】確認ブリッジの検証。ホストの presentShellConfirmation（コマンドがシェル実行の許可を求める）で
  // 本物のモーダルが入力欄の代わりに表示され、ダイアログの選択結果で返り値の Promise が解決されること。
  // 後半では presentActionConfirmation（汎用の Yes/No 確認）でも同様に true で解決されることを確認する。
  it('renders the shell confirmation modal and settles with its resolution', async () => {
    renderApp();
    await settle();
    const host = mocks.state.host as {
      presentShellConfirmation: (
        commands: readonly string[],
      ) => Promise<{ outcome: ToolConfirmationOutcome }>;
      presentActionConfirmation: (prompt: unknown) => Promise<boolean>;
    };

    const pending = host.presentShellConfirmation([
      'rm -rf build',
      'npm publish',
    ]);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('shell-confirm')).toBeTruthy();
    expect(screen.queryByText('input-prompt')).toBeNull();
    const resolution = {
      outcome: ToolConfirmationOutcome.ProceedOnce,
      approvedCommands: ['rm -rf build', 'npm publish'],
    };
    await act(async () => {
      (mocks.state.shellConfirmProps?.['onResolve'] as (r: unknown) => void)(
        resolution,
      );
    });
    await expect(pending).resolves.toEqual(resolution);
    expect(screen.getByText('input-prompt')).toBeTruthy();

    const actionPending = host.presentActionConfirmation('delete?');
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('action-confirm')).toBeTruthy();
    await act(async () => {
      (mocks.state.actionConfirmProps?.['onResolve'] as (c: boolean) => void)(
        true,
      );
    });
    await expect(actionPending).resolves.toBe(true);
  });

  // 【補足】拡張機能アップデート確認（addConfirmUpdateExtensionRequest）のキュー管理。
  // 要求 A に AbortSignal と isCurrent（まだ有効か）を持たせ、
  //   - abort       : シグナルの中断
  //   - current loss: isCurrent() が false になった後の再描画
  // のどちらでも A だけを「拒否（false）」で 1 回だけ確定して取り除き、後続の B は残ること、
  // A の古いダイアログから遅れて届いた Yes/No は無視されることを確認する。
  it.each(['abort', 'current loss'] as const)(
    'removes only owned A on %s and rejects stale callbacks',
    async (mode) => {
      const view = renderApp();
      await settle();
      const host = mocks.state.host as OpenTuiAppHost;
      const controller = new AbortController();
      let current = true;
      const a = vi.fn();
      const b = vi.fn();
      await act(async () => {
        host.addConfirmUpdateExtensionRequest({
          prompt: 'owned A',
          signal: controller.signal,
          isCurrent: () => current,
          onConfirm: a,
        });
        host.addConfirmUpdateExtensionRequest({
          prompt: 'owned B',
          onConfirm: b,
        });
      });
      expect(screen.getByText('owned A')).toBeTruthy();
      const lateA = mocks.state.actionConfirmProps!['onResolve'] as (
        value: boolean,
      ) => void;
      if (mode === 'abort') {
        await act(async () => controller.abort());
      } else {
        current = false;
        view.rerender(
          <OpenTuiApp
            config={CONFIG}
            settings={SETTINGS}
            logger={null}
            commands={[]}
            getSessionStats={getSessionStats}
          />,
        );
        await settle();
      }
      expect(a.mock.calls).toEqual([[false]]);
      expect(screen.queryByText('owned A')).toBeNull();
      expect(screen.getByText('owned B')).toBeTruthy();
      await act(async () => {
        lateA(true);
        lateA(false);
      });
      expect(a.mock.calls).toEqual([[false]]);
      expect(b).not.toHaveBeenCalled();
      expect(screen.getByText('owned B')).toBeTruthy();
      await act(async () =>
        (
          mocks.state.actionConfirmProps!['onResolve'] as (
            value: boolean,
          ) => void
        )(true),
      );
      expect(b.mock.calls).toEqual([[true]]);
      expect(screen.getByText('input-prompt')).toBeTruthy();
    },
  );

  // 【補足】isCurrent() が false になった直後、まだ再描画される前に古いダイアログから Yes が届いても、
  // 承認せず false で確定させること（描画タイミングに依存して誤承認しないため）。
  it('denies an owned late yes even before current loss has rendered', async () => {
    renderApp();
    await settle();
    let current = true;
    const onConfirm = vi.fn();
    await act(async () =>
      (mocks.state.host as OpenTuiAppHost).addConfirmUpdateExtensionRequest({
        prompt: 'owned',
        isCurrent: () => current,
        onConfirm,
      }),
    );
    const late = mocks.state.actionConfirmProps!['onResolve'] as (
      value: boolean,
    ) => void;
    current = false;
    await act(async () => late(true));
    expect(onConfirm.mock.calls).toEqual([[false]]);
    expect(screen.queryByText('owned')).toBeNull();
  });

  // 【補足】既に中断済みのシグナル付き要求は表示せず即座に false で確定すること。
  // また、アンマウント時に表示中の要求は false で 1 回だけ確定し、その後の abort や遅れた Yes で
  // 二重に確定しないことを確認する。
  it('does not render pre-aborted consent and denies owned consent once on unmount', async () => {
    const view = renderApp();
    await settle();
    const host = mocks.state.host as OpenTuiAppHost;
    const dead = new AbortController();
    dead.abort();
    const live = new AbortController();
    const a = vi.fn();
    const b = vi.fn();
    await act(async () => {
      host.addConfirmUpdateExtensionRequest({
        prompt: 'dead',
        signal: dead.signal,
        onConfirm: a,
      });
      host.addConfirmUpdateExtensionRequest({
        prompt: 'live',
        signal: live.signal,
        onConfirm: b,
      });
    });
    expect(a.mock.calls).toEqual([[false]]);
    expect(screen.queryByText('dead')).toBeNull();
    expect(screen.getByText('live')).toBeTruthy();
    const late = mocks.state.actionConfirmProps!['onResolve'] as (
      value: boolean,
    ) => void;
    view.unmount();
    await act(async () => {
      live.abort();
      late(true);
    });
    expect(b.mock.calls).toEqual([[false]]);
  });

  // 【補足】承認待ちのツール呼び出しがあれば入力欄より優先して確認ダイアログを出し、
  // 確定（onSettled）すると呼び出し ID 付きで onToolCallSettled が呼ばれることを確認する。
  it('gives a waiting tool call priority over the composer and settles it', async () => {
    const onToolCallSettled = vi.fn();
    const call = {
      callId: 'call-1',
      name: 'run_shell_command',
      confirmationDetails: { type: 'info', title: 'ok?' },
    } as never;
    renderApp({
      waitingToolCalls: [call],
      onToolCallSettled,
    });
    await settle();
    expect(screen.getByText('tool-confirm')).toBeTruthy();
    expect(screen.queryByText('input-prompt')).toBeNull();

    await act(async () => {
      (mocks.state.toolConfirmProps?.['onSettled'] as () => void)();
    });
    expect(onToolCallSettled).toHaveBeenCalledWith('call-1');
  });

  // 【補足】ダイアログの優先順位の検証: MCP サーバー承認 ＞ ツール承認。承認ダイアログの選択結果は
  // useMcpApproval フックの handleMcpApprovalSelect に渡ること。
  it('outranks a parked tool call and routes the choice to the approval hook', async () => {
    // ink's dialog order ranks the gated-server approval above both the shell
    // and the tool confirmation, so a startup queue takes the slot outright.
    // Ink 版のダイアログ優先順位では、MCP サーバー承認がシェル確認・ツール確認のどちらよりも上位。
    // だから起動時のキューがあれば、表示枠をそのまま占有する。
    mocks.state.mcpQueue.push({ name: 'acceptance-server' });
    renderApp({
      waitingToolCalls: [
        {
          callId: 'call-1',
          name: 'run_shell_command',
          confirmationDetails: { type: 'info', title: 'ok?' },
        } as never,
      ],
      onToolCallSettled: vi.fn(),
    });
    await settle();
    expect(screen.getByText('mcp-approval')).toBeTruthy();
    expect(screen.queryByText('tool-confirm')).toBeNull();
    expect(mocks.state.mcpApprovalProps?.['server']).toEqual({
      name: 'acceptance-server',
    });
    expect(mocks.state.mcpApprovalProps?.['remaining']).toBe(0);

    const onSelect = mocks.state.mcpApprovalProps?.['onSelect'] as
      | ((choice: string) => void)
      | undefined;
    if (typeof onSelect !== 'function') {
      throw new Error('approval dialog was not given onSelect');
    }
    onSelect('approve');
    expect(mocks.state.handleMcpApprovalSelect).toHaveBeenCalledWith('approve');
  });

  // 【補足】優先順位: MCP サーバー承認 ＞ プロジェクトフック承認 ＞ ツール承認。
  // 両方の承認待ちがある場合は MCP 側だけが表示される。
  it('shows the project hooks approval below MCP, above a parked tool call, without the footer', async () => {
    mocks.state.pendingHookLines = ['SessionStart  ./setup.sh'];
    mocks.state.mcpQueue.push({ name: 'acceptance-server' });
    renderApp({
      waitingToolCalls: [
        {
          callId: 'call-1',
          name: 'run_shell_command',
          confirmationDetails: { type: 'info', title: 'ok?' },
        } as never,
      ],
      onToolCallSettled: vi.fn(),
    });
    await settle();
    expect(screen.getByText('mcp-approval')).toBeTruthy();
    expect(screen.queryByText('hooks-approval')).toBeNull();
  });

  // 【補足】プロジェクトフック承認がツール承認より優先して表示され（フッターも隠す）、
  // 対象のフック行が渡り、選択結果が handleProjectHooksApprovalSelect に届くこと。
  it('routes the project hooks choice to the approval hook', async () => {
    mocks.state.pendingHookLines = ['SessionStart  ./setup.sh'];
    renderApp({
      waitingToolCalls: [
        {
          callId: 'call-1',
          name: 'run_shell_command',
          confirmationDetails: { type: 'info', title: 'ok?' },
        } as never,
      ],
      onToolCallSettled: vi.fn(),
    });
    await settle();
    expect(screen.getByText('hooks-approval')).toBeTruthy();
    expect(screen.queryByText('tool-confirm')).toBeNull();
    expect(screen.queryByText('footer')).toBeNull();
    expect(mocks.state.hooksApprovalProps?.['lines']).toEqual([
      'SessionStart  ./setup.sh',
    ]);
    const onSelect = mocks.state.hooksApprovalProps?.['onSelect'] as
      | ((choice: string) => void)
      | undefined;
    if (typeof onSelect !== 'function') {
      throw new Error('hooks approval dialog was not given onSelect');
    }
    onSelect('approve');
    expect(mocks.state.handleProjectHooksApprovalSelect).toHaveBeenCalledWith(
      'approve',
    );
  });

  // 【補足】フック承認処理から出る通知（INFO / WARNING）がトランスクリプトに info / warning
  // イベントとして書き込まれること。
  it('writes hooks approval notices to the transcript', async () => {
    const onTranscriptEvent = vi.fn();
    renderApp({ onTranscriptEvent });
    await settle();
    await act(async () => {
      mocks.state.hooksAddNotice?.({
        type: MessageType.INFO,
        text: 'Project hooks were not loaded.',
      });
      mocks.state.hooksAddNotice?.({
        type: MessageType.WARNING,
        text: 'A project hook was skipped.',
      });
    });
    expect(onTranscriptEvent).toHaveBeenCalledWith({
      type: 'info',
      text: 'Project hooks were not loaded.',
    });
    expect(onTranscriptEvent).toHaveBeenCalledWith({
      type: 'warning',
      text: 'A project hook was skipped.',
    });
  });

  // 【補足】ストリーミング状態と中断コールバックが入力欄にそのまま渡ること。
  it('passes streaming state and interrupt through to the composer', async () => {
    const onInterrupt = vi.fn();
    renderApp({ streaming: true, onInterrupt });
    await settle();
    expect(mocks.state.inputProps?.['streaming']).toBe(true);
    (mocks.state.inputProps?.['onInterrupt'] as () => void)();
    expect(onInterrupt).toHaveBeenCalled();
  });

  // A command's isIdleRef reads host.isStreaming() live, and the shell's
  // mirror is its only writer: it must follow the prop, never the dispatch.
  // コマンドの isIdleRef は host.isStreaming() をその都度読みに行き、その値を書き込むのはシェルの
  // ミラー処理だけ。したがってミラーは streaming prop にだけ従い、ディスパッチ状態には従ってはならない。
  // 【補足】ディスパッチャが「処理中」（setIsProcessing(true)）になっても isStreaming() は false の
  // ままで、コマンド自身から見た isIdleRef は true（＝モデルは動いていない）であるべき。
  it('mirrors only the streaming prop onto the host a command reads', async () => {
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
    };
    const view = render(<OpenTuiApp {...props} streaming={false} />);
    await settle();
    const rerender = (streaming: boolean) =>
      act(async () => {
        view.rerender(<OpenTuiApp {...props} streaming={streaming} />);
        await Promise.resolve();
      });
    const host = mocks.state.host as OpenTuiAppHost;

    // The dispatcher samples idle, then marks itself processing.
    // ディスパッチャはアイドル状態を記録してから、自分を「処理中」にする。
    const context = createOpenTuiCommandContext(
      host,
      { config: CONFIG, settings: SETTINGS, logger: null },
      { wasIdleBeforeDispatch: host.isIdle() },
    );
    await act(async () => {
      host.setIsProcessing(true);
    });
    expect(host.isIdle()).toBe(false);
    expect(host.isStreaming()).toBe(false);
    expect(context.ui.isIdleRef.current).toBe(true);

    await rerender(true);
    expect(host.isStreaming()).toBe(true);
    expect(context.ui.isIdleRef.current).toBe(false);

    await rerender(false);
    expect(host.isStreaming()).toBe(false);
    expect(context.ui.isIdleRef.current).toBe(true);
  });

  // 【補足】次の入力候補（フォローアップ提案）とその却下コールバックが入力欄に渡ること。
  it('passes the follow-up suggestion and its dismiss through (U-7)', async () => {
    const onPromptSuggestionDismiss = vi.fn();
    renderApp({ promptSuggestion: 'Run the tests', onPromptSuggestionDismiss });
    await settle();
    expect(mocks.state.inputProps?.['promptSuggestion']).toBe('Run the tests');
    (mocks.state.inputProps?.['onPromptSuggestionDismiss'] as () => void)();
    expect(onPromptSuggestionDismiss).toHaveBeenCalledTimes(1);
  });

  // 【補足】ターン応答中に送った（ターン中実行を許可していない）スラッシュコマンドは即実行せず
  // 「Queued /compress」と表示して保留し、streaming が false になった時点で実行されること。
  it('holds a mid-turn slash command until the turn ends', async () => {
    mocks.state.deferDuringStreaming = true;
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    await submit('/compress');
    expect(mocks.state.handledTexts).toEqual([]);
    expect(screen.getByText(/Queued \/compress/)).toBeTruthy();

    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual(['/compress']);
  });

  // 【補足】`?` で始まる入力（Mod 向けの問い合わせ形式）が保留後に実行され、Mod に拒否（refused）
  // された場合、入力を捨てずに入力欄へ戻す（restoreSubmission）こと。
  it('hands a queued ?-form command the Mods refused back to the composer', async () => {
    mocks.state.deferDuringStreaming = true;
    mocks.state.handleResults.push({ kind: 'refused' });
    const restoreSubmission = vi.fn();
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
      composerHandle: {
        current: { getText: () => '', setText: vi.fn(), restoreSubmission },
      },
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    await submit('?compress now');
    expect(screen.getByText(/Queued \?compress now/)).toBeTruthy();
    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(restoreSubmission).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: '?compress now' }),
      ),
    );
    expect(mocks.state.handledTexts).toEqual(['?compress now']);
  });

  // 【補足】拒否された `?` 形式の入力が複数ある場合、送った順に 1 回ずつ、貼り付け内容
  // （pasteExpansions）も含めて入力欄へ戻されること。
  it('hands refused queued ?-form inputs back once, in the order sent, with their pastes', async () => {
    mocks.state.deferDuringStreaming = true;
    mocks.state.handleResults.push({ kind: 'refused' }, { kind: 'refused' });
    const restoreSubmission = vi.fn();
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
      composerHandle: {
        current: { getText: () => '', setText: vi.fn(), restoreSubmission },
      },
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    const entry = (name: string) => {
      const placeholder = `[Pasted Content ${name}]`;
      const pastes = new Map([[placeholder, `${name} `.repeat(300)]]);
      const displayText = `?compress ${placeholder}`;
      return {
        framed: framePasteExpansion(displayText, pastes),
        displayText,
        pastes,
      };
    };
    const alpha = entry('alpha');
    const beta = entry('beta');
    for (const { framed, displayText, pastes } of [alpha, beta]) {
      await submit(framed, undefined, {
        displayText,
        pasteExpansions: pastes,
      });
    }
    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(restoreSubmission).toHaveBeenCalled());
    expect(restoreSubmission).toHaveBeenCalledOnce();
    // The hooks were offered what the composer showed.
    // フック（ディスパッチャ）には入力欄に表示されていたとおりの内容が渡された。
    expect(mocks.state.handledTyped).toEqual([
      { displayText: alpha.displayText, pasteExpansions: alpha.pastes },
      { displayText: beta.displayText, pasteExpansions: beta.pastes },
    ]);
    const restored = restoreSubmission.mock.calls[0][0];
    expect(restored.text).toBe(`${alpha.displayText}\n\n${beta.displayText}`);
    expect(restored.restoredDraft.pasteExpansions).toEqual(
      new Map([...alpha.pastes, ...beta.pastes]),
    );
    // What the resubmit sends carries both pastes, framed once.
    // 再送信される内容には両方の貼り付けが含まれ、貼り付けの囲み（framing）は 1 回だけ付く。
    const modelText: string = restored.restoredDraft.modelText;
    for (const { pastes } of [alpha, beta])
      expect(modelText).toContain([...pastes.values()][0]);
    expect(modelText.endsWith(CLIPBOARD_PASTE_FRAMING)).toBe(true);
    expect(modelText.split(CLIPBOARD_PASTE_FRAMING)).toHaveLength(2);
  });

  // 【補足】拒否された保留入力を戻そうとした時点で、後続のコマンドがダイアログを開いて入力欄が
  // アンマウントされる場合、restoreSubmission は呼ばずに composerHandle.returned に預けておき、
  // 入力欄が再マウントされたときに戻す。入力欄が無いタイミングで戻すと内容が失われるため。
  it('keeps refused queued input for the composer a dialog opened behind it unmounts', async () => {
    mocks.state.deferDuringStreaming = true;
    mocks.state.handleResults.push(
      { kind: 'refused' },
      { kind: 'open_dialog', request: { dialog: 'help' } },
    );
    const restoreSubmission = vi.fn();
    const composerHandle: OpenTuiComposerSlot = {
      current: { getText: () => '', setText: vi.fn(), restoreSubmission },
    };
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
      composerHandle,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    await submit('?compress now');
    await submit('/help');
    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    await vi.waitFor(() =>
      expect(screen.getByText('dialog:help')).toBeTruthy(),
    );
    expect(mocks.state.handledTexts).toEqual(['?compress now', '/help']);
    // The composer is about to unmount, so the text waits for its next mount.
    // 入力欄はこれからアンマウントされるので、テキストは次のマウントまで待機する。
    expect(restoreSubmission).not.toHaveBeenCalled();
    expect(composerHandle.returned).toEqual(
      expect.objectContaining({ text: '?compress now' }),
    );
  });

  // 【補足】アイドル時に送った `?` 形式の入力が即座に拒否された場合、onSubmit は false を返し、
  // 入力欄は下書きを消さずに残す（ユーザーが編集し直せる）。
  it('keeps ?-form input the Mods refused at once in the composer', async () => {
    mocks.state.handleResults.push({ kind: 'refused' });
    renderApp({ streaming: false });
    await settle();
    const onSubmit = mocks.state.inputProps?.['onSubmit'] as (
      t: string,
      i?: string[],
      metadata?: OpenTuiSubmitOptions,
    ) => Promise<boolean>;
    let accepted: boolean | undefined;
    await act(async () => {
      accepted = await onSubmit('?btw key AKIA1', undefined, {
        displayText: '?btw key AKIA1',
      });
    });
    expect(mocks.state.handledTexts).toEqual(['?btw key AKIA1']);
    // Not accepted, so the composer keeps the draft to edit.
    // 受理されなかったので、入力欄は編集用に下書きを残す。
    expect(accepted).toBe(false);
  });

  // 【補足】ターン中実行を許可しているコマンド（deferDuringStreaming=false）は保留せず即実行される。
  it('runs a mid-turn slash command that opted into streaming at once', async () => {
    renderApp({ streaming: true });
    await settle();
    await submit('/help');
    expect(mocks.state.handledTexts).toEqual(['/help']);
  });

  // 【補足】シェルモード中でも `?btw …`（ターン中にモデルへ横から質問する機能）はシェルコマンドではなく
  // ディスパッチャが処理する。保留もせず、アイドルになってもシェルで実行されないこと。
  it('claims a mid-turn shell-mode ?btw for the dispatcher, not the shell', async () => {
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });

    await submit('?btw why');
    expect(mocks.state.handledTexts).toEqual(['?btw why']);
    expect(screen.queryByText(/Queued/)).toBeNull();

    // The idle edge must not resurrect it on the shell lane either.
    // アイドルに戻った瞬間に、シェルのレーンでそれが復活して実行されてもいけない。
    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual(['?btw why']);
    expect(mocks.state.executeUserShell).not.toHaveBeenCalled();
  });

  // 【補足】シェルモードで `/usr/bin/ls` のようなパスを送った場合、スラッシュコマンドではなく
  // シェルコマンドとして保留し、アイドル後にシェルで実行する。その際の PTY サイズは
  // 端末幅から入力欄の左インジケーター幅（STATUS_INDICATOR_WIDTH）を引いた幅になる。
  it('keeps a slash-prefixed path on the shell lane when queued mid-turn', async () => {
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
      onTranscriptEvent: vi.fn(),
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });

    await submit('/usr/bin/ls --color');
    expect(screen.getByText(/Queued \/usr\/bin\/ls/)).toBeTruthy();

    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual([]);
    expect(mocks.state.executeUserShell).toHaveBeenCalledWith(
      CONFIG,
      '/usr/bin/ls --color',
      props.onTranscriptEvent,
      expect.any(AbortSignal),
      // The `!` row renders behind the 2-col input indicator, so the child
      // runs over that inner width (R1-42).
      // `!` 行は 2 桁幅の入力インジケーターの後ろに描画されるので、子プロセスはその内側の幅で動く（R1-42）。
      expect.objectContaining({
        width: 120 - STATUS_INDICATOR_WIDTH,
        height: 40,
      }),
    );
  });

  // 【補足】シェルモードでも `/help` のような（パス区切りを含まない）スラッシュコマンドは
  // シェルで実行せずディスパッチャへ送る。
  it('dispatches a slash command instead of running it as shell at idle (U-33)', async () => {
    render(
      <OpenTuiApp
        config={CONFIG}
        settings={SETTINGS}
        logger={null}
        commands={[] as readonly SlashCommand[]}
        getSessionStats={getSessionStats}
        streaming={false}
      />,
    );
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });

    await submit('/help');
    expect(mocks.state.handledTexts).toEqual(['/help']);
    expect(mocks.state.executeUserShell).not.toHaveBeenCalled();
  });

  // 【補足】シェルコマンド実行中の 2 つ目の送信は保留され、/quit で終了するときには
  // 保留分を破棄し、実行中コマンドの AbortSignal も中断されることを確認する。
  it('holds a second shell submission and quit aborts every command', async () => {
    const signals: AbortSignal[] = [];
    mocks.state.executeUserShell.mockImplementation(((
      _config: unknown,
      _command: string,
      _emit: unknown,
      signal: AbortSignal,
    ) => {
      signals.push(signal);
      return new Promise<void>(() => {});
    }) as unknown as () => Promise<void>);
    mocks.state.handleResults.push(false as unknown as OpenTuiDispatchOutcome, {
      kind: 'quit',
      messages: [],
    } satisfies OpenTuiDispatchOutcome);
    const onQuit = vi.fn();
    const onInterrupt = vi.fn();
    const onSubmitPrompt = vi.fn(() => true);
    renderApp({
      onQuit,
      onInterrupt,
      onSubmitPrompt,
      onTranscriptEvent: vi.fn(),
    });
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });

    await submit('sleep 10');
    // While the command runs, a second submission must queue behind it
    // instead of starting a concurrent model turn or a racing shell.
    // コマンド実行中は、2 つ目の送信がモデルのターンを並行して始めたり、シェルを競合実行したり
    // せずに、その後ろに並ばなければならない。
    await submit('hello');
    expect(screen.getByText(/Queued hello/)).toBeTruthy();
    expect(onSubmitPrompt).not.toHaveBeenCalled();
    expect(signals).toHaveLength(1);

    await submit('/quit');
    expect(onQuit).toHaveBeenCalledWith([]);
    // Nothing survives the exit: the queued command is discarded and the
    // running one's controller is aborted (a single-slot ref keeps only the
    // newest and orphans the first).
    // 終了後には何も残らない: 保留中のコマンドは破棄され、実行中のコマンドのコントローラは中断される
    // （1 つしか入らない ref で管理すると最新のものしか保持できず、最初のものが取り残される）。
    expect(mocks.state.handledTexts).toEqual(['sleep 10', '/quit']);
    expect(signals[0]?.aborted).toBe(true);
  });

  // 【補足】シェルコマンド実行中にシェルモードを解除して送った通常プロンプトは、シェルの完了まで保留し、
  // 完了後にライブターンへ送る。
  it('routes a prompt held behind a running shell command to the turn seam (R5-5)', async () => {
    let releaseShell: () => void = () => {};
    const shellDone = new Promise<void>((resolve) => {
      releaseShell = resolve;
    });
    mocks.state.executeUserShell.mockImplementation(() => shellDone);
    mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
    const onTranscriptEvent = vi.fn();
    const onSubmitPrompt = vi.fn(() => true);
    renderApp({ onSubmitPrompt, onTranscriptEvent });
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });

    await submit('sleep 10');
    // Shell mode was toggled off while the command still runs (the Esc path):
    // the plain prompt must not start a turn behind the `!` command, whose
    // completion injects LLM history between sends — a concurrent turn turns
    // that write into a mid-turn addHistory (R5-5).
    // コマンド実行中にシェルモードが解除された（Esc による経路）。通常のプロンプトが `!` コマンドの
    // 後ろでターンを始めてはならない。`!` コマンドは完了時に送信と送信の間へ LLM 履歴を差し込むので、
    // 並行するターンがあるとその書き込みがターン途中の addHistory になってしまう（R5-5）。
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });
    await submit('hello');
    expect(screen.getByText(/Queued hello/)).toBeTruthy();
    expect(onSubmitPrompt).not.toHaveBeenCalled();

    await act(async () => {
      releaseShell();
      await shellDone;
    });
    expect(onSubmitPrompt).toHaveBeenCalledWith(
      'hello',
      undefined,
      expect.objectContaining({
        submittedPrompt: 'hello',
        displayText: 'hello',
        humanInput: { text: 'hello' },
      }),
    );
  });

  // 【補足】上のテストの修正で生じた問題の回帰テスト。保留されたプロンプトが後で送られる際に、
  // 画像添付と restoredDraft が失われずに引き継がれることを確認する。
  it('carries a held prompt image attachments through the drain (R5-5 fix-induced)', async () => {
    let releaseShell: () => void = () => {};
    const shellDone = new Promise<void>((resolve) => {
      releaseShell = resolve;
    });
    mocks.state.executeUserShell.mockImplementation(() => shellDone);
    mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
    const onTranscriptEvent = vi.fn();
    const onSubmitPrompt = vi.fn(() => true);
    renderApp({ onSubmitPrompt, onTranscriptEvent });
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });

    await submit('sleep 10');
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });
    const restoredDraft = {
      modelText: 'original expanded model copy',
      displayText: 'explain this',
      submittedPrompt: 'explain this',
      humanInput: { text: 'explain this' },
      hasUnknownInput: false,
    };
    await submit('explain this', ['/tmp/screenshot.png'], {
      displayText: 'explain this',
      humanInput: { text: 'explain this' },
      restoredDraft,
    });
    expect(screen.getByText(/Queued explain this/)).toBeTruthy();
    expect(onSubmitPrompt).not.toHaveBeenCalled();

    await act(async () => {
      releaseShell();
      await shellDone;
    });
    expect(onSubmitPrompt).toHaveBeenCalledWith(
      'explain this',
      ['/tmp/screenshot.png'],
      expect.objectContaining({
        submittedPrompt: 'explain this',
        displayText: 'explain this',
        humanInput: { text: 'explain this' },
        restoredDraft,
      }),
    );
  });

  // 【補足】保留キューの消化（drain）中にダイアログが開いたら、残りの項目は消化を止めて待つこと。
  // 消化ループは 1 件ごとにゲート（実行可否）を再確認する必要がある。手順:
  //   1. ストリーミング中にシェルコマンド make と /chat save を保留
  //   2. アイドルになり消化開始。make の実行待ちの間に /theme（ターン中実行可）を送るとダイアログが開く
  //   3. make 完了後も、ダイアログが開いている間は /chat save を実行しない
  it('re-checks the gate between drain entries so a mid-drain dialog holds the remainder (R6-4)', async () => {
    let releaseShell: () => void = () => {};
    const shellDone = new Promise<void>((resolve) => {
      releaseShell = resolve;
    });
    mocks.state.executeUserShell.mockImplementation(() => shellDone);
    // `/theme` models a canRunDuringStreaming command: admitted during the
    // shell entry's await window, everything else defers behind the turn.
    // `/theme` はターン中でも実行可能（canRunDuringStreaming）なコマンドの例: シェル項目の await 待ちの
    // 間でも受け付けられ、それ以外はターンの後ろへ延期される。
    mocks.state.deferGate = (text: string) => text !== '/theme';
    mocks.state.handleResults.push({
      kind: 'open_dialog',
      request: { dialog: 'theme' },
    } satisfies OpenTuiDispatchOutcome);
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
      onTranscriptEvent: vi.fn(),
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });

    await submit('make');
    await submit('/chat save ckpt');
    expect(mocks.state.handledTexts).toEqual([]);

    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    // The drain started and is parked on the shell entry's await window; the
    // mid-drain `/theme` is admitted straight through the gate and opens the
    // dialog.
    // 消化処理は開始済みで、シェル項目の await 待ちで止まっている。消化途中の `/theme` は
    // ゲートをそのまま通過して受け付けられ、ダイアログを開く。
    await submit('/theme');
    expect(mocks.state.handledTexts).toEqual(['/theme']);
    expect(screen.getByText('dialog:theme')).toBeTruthy();

    await act(async () => {
      releaseShell();
      await shellDone;
      await Promise.resolve();
    });
    // The second entry must not dispatch behind the dialog the drain's own
    // entry gate would refuse.
    // 2 つ目の項目は、消化処理自身の項目ゲートなら拒否するはずのダイアログの裏でディスパッチされてはならない。
    expect(mocks.state.handledTexts).toEqual(['/theme']);

    await act(async () => {
      (mocks.state.dialogProps?.['onClose'] as () => void)();
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual(['/theme', '/chat save ckpt']);
  });

  // 【補足】消化（drain）実行中に新たに送ったコマンドは、消化ループの後ろに並び、2 つ目の消化処理を
  // 並行して起動しないこと。並行すると一方が「既に実行中」として捨てられてしまう。
  it('runs a command queued during a drain after the drain, not beside it (R5-6)', async () => {
    // A third submission queued while the drain runs must wait for the busy
    // slot instead of a second drain instance racing the first (R5-6): the
    // loser would be dropped with the gateway's busy rejection.
    // 消化中に積まれた 3 つ目の送信は、2 つ目の消化インスタンスが 1 つ目と競合するのではなく、
    // 処理中スロットが空くのを待たねばならない（R5-6）。競合に負けた側はゲートウェイの
    // 「処理中」拒否で捨てられてしまう。
    let releaseShell: () => void = () => {};
    const shellDone = new Promise<void>((resolve) => {
      releaseShell = resolve;
    });
    mocks.state.holdHandleOn = '/review';
    mocks.state.deferDuringStreaming = true;
    mocks.state.executeUserShell.mockImplementation(() => shellDone);
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
      onTranscriptEvent: vi.fn(),
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });

    await submit('make');
    await submit('/review');
    expect(mocks.state.handledTexts).toEqual([]);

    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    // The drain started: `make` runs on the shell lane while /review waits
    // behind it in the same drain.
    // 消化が始まった: `make` がシェルのレーンで実行され、/review は同じ消化の中でその後ろに待つ。
    expect(mocks.state.executeUserShell).toHaveBeenCalledTimes(1);

    await submit('/status');

    await act(async () => {
      releaseShell();
      await shellDone;
      // The revision bump from the release re-arms the drain while the busy
      // slot is still held for /review.
      // シェル完了による revision の更新で消化が再度起動可能になるが、処理中スロットはまだ /review が保持している。
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // /review's dispatch holds the busy slot (the mock took the hold), so
    // nothing has run to completion yet.
    // /review のディスパッチが処理中スロットを保持している（モックが保留している）ので、まだ何も完了していない。
    expect(mocks.state.releaseHandle).not.toBeNull();
    expect(mocks.state.handledTexts).toEqual([]);

    await act(async () => {
      mocks.state.releaseHandle?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.state.handledTexts).toEqual(['/review', '/status']);
    expect(screen.queryByText(/already running/)).toBeNull();
  });

  // 【補足】シェルの起動自体が失敗（Promise が reject）した場合、エラーをトランスクリプトに表示し、
  // シェルの実行ゲートを解放すること。解放しないと以後のコマンドが永久に「保留」のままになる。
  it('reports an executeUserShell rejection and releases the shell gate (R5-7)', async () => {
    const onTranscriptEvent = vi.fn();
    mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
    renderApp({ onTranscriptEvent });
    await settle();
    mocks.state.executeUserShell.mockImplementation(() =>
      Promise.reject(new Error('spawn failed')),
    );
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });

    await submit('boom');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const errorEvent = onTranscriptEvent.mock.calls
      .map((call) => call[0] as { type: string; text: string })
      .find((event) => event.type === 'error');
    expect(errorEvent?.text).toContain('spawn failed');

    // The controller left the gate set: a later command still runs instead of
    // queueing behind a lane wedged for the rest of the session.
    // コントローラがゲートを解放した: 後続のコマンドは、セッションの残りずっと詰まったレーンの後ろに
    // 並ぶのではなく、ちゃんと実行される。
    const second = vi.fn(() => Promise.resolve());
    mocks.state.executeUserShell.mockImplementation(second);
    await submit('echo ok');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(second).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Queued echo ok/)).toBeNull();
  });

  // 【補足】コマンド読み込みに失敗した状態でシェルモードから `/quit` を送った場合、bash で `/quit` を
  // 実行したり終了したりせず、初期化失敗のエラーで拒否すること。
  it('sends shell-mode slash input to the init error when the stack failed (R5-8)', async () => {
    mocks.state.loadRejects = true;
    const onQuit = vi.fn();
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: undefined as unknown as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
      onQuit,
      onTranscriptEvent: vi.fn(),
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();
    await act(async () => {
      (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
    });

    await submit('/quit');
    // No dispatcher exists to tag the submission, so the shell lane must not
    // claim it: the recorded init-error rejection is the truthful answer
    // (R5-8), not a bash execution of `/quit`.
    // 送信を分類するディスパッチャが存在しないので、シェルのレーンがそれを引き受けてはならない。
    // 正しい応答は記録済みの初期化エラーによる拒否であり（R5-8）、`/quit` を bash で実行することではない。
    expect(screen.getByText(/failed to initialize/)).toBeTruthy();
    expect(screen.queryByText(/Queued/)).toBeNull();

    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.state.executeUserShell).not.toHaveBeenCalled();
    expect(onQuit).not.toHaveBeenCalled();
  });

  // 【補足】ターン中の /quit は保留せず、まずターンを中断（onInterrupt）してから終了（onQuit）する。
  it('stops the turn and exits on a mid-turn quit instead of queueing it', async () => {
    const onQuit = vi.fn();
    const onInterrupt = vi.fn();
    // The dispatcher exempts the quit family from the mid-turn gate, so the
    // shell has to reach the exit while the turn is still responding.
    // ディスパッチャは quit 系コマンドをターン中ゲートの対象外にしているので、シェルはターンの応答中でも
    // 終了処理に到達しなければならない。
    renderApp({ streaming: true, onQuit, onInterrupt });
    await settle();
    mocks.state.handleResult = {
      kind: 'quit',
      messages: [],
    } satisfies OpenTuiDispatchOutcome;

    await submit('/quit');
    expect(mocks.state.handledTexts).toEqual(['/quit']);
    expect(screen.queryByText(/Queued/)).toBeNull();
    expect(onQuit).toHaveBeenCalledWith([]);
    // Cancel before exiting: the drain must not race a stream still writing.
    // 終了前に中断する: まだ書き込み中のストリームと消化処理が競合してはならない。
    expect(onInterrupt.mock.invocationCallOrder[0]).toBeLessThan(
      onQuit.mock.invocationCallOrder[0],
    );
  });

  // 【補足】`exit` / `quit` / `:q` / `:wq!` などの終了トークンは、ゲート判定とディスパッチの前に
  // `/quit` へ正規化されること。ゲートに渡された文字列が `/quit` であることで順序を確認している。
  it('normalizes bare quit tokens ahead of the mid-turn gate and the dispatch', async () => {
    // ink normalizes the whole quit family where its handleFinalSubmit puts the
    // check — before the queue — so an `exit` typed mid-response stops the stream
    // instead of queueing behind it or reaching the model as text. The text the
    // gate is asked about is the ordering witness: `/quit`, never `exit`.
    // Ink 版は quit 系をまとめて、handleFinalSubmit がチェックを置く位置（キューの前）で正規化する。
    // そのため応答中に入力した `exit` はキューに並んだりモデルへ文章として送られたりせず、ストリームを
    // 止める。ゲートに問い合わせられるテキストが順序の証拠になる: 常に `/quit` で、`exit` ではない。
    const gateSeen: string[] = [];
    mocks.state.deferGate = (text) => {
      gateSeen.push(text);
      const command = text.trim();
      return command.startsWith('/') && command !== '/quit';
    };
    const onQuit = vi.fn();
    const onSubmitPrompt = vi.fn(() => true);
    renderApp({ streaming: true, onQuit, onSubmitPrompt });
    await settle();
    mocks.state.handleResult = {
      kind: 'quit',
      messages: [],
    } satisfies OpenTuiDispatchOutcome;

    const tokens = ['exit', 'quit', ':q', ':q!', ':wq', ':wq!'];
    for (const token of tokens) await submit(token);

    expect(gateSeen).toEqual(tokens.map(() => '/quit'));
    expect(mocks.state.handledTexts).toEqual(tokens.map(() => '/quit'));
    expect(onQuit).toHaveBeenCalledTimes(tokens.length);
    expect(onSubmitPrompt).not.toHaveBeenCalled();
    expect(screen.queryByText(/Queued/)).toBeNull();
  });

  // 【補足】ゲートの「保留すべきか」判定が非同期で、ターン終了後に「保留」の結論が届くケース。
  // その時点で既にアイドルなので、次のストリーミング遷移を待たずに即実行されることを確認する。
  it('drains a held command whose defer verdict lands after the idle edge', async () => {
    // The gate awaits the command registry, so its verdict can land after the
    // turn it was asked about has already ended (R1-1).
    // ゲートはコマンドレジストリを await するので、判定は問い合わせ対象のターンが終わった後に届くことがある（R1-1）。
    const gate: { release: (defer: boolean) => void } = {
      release: () => {
        throw new Error('the mid-turn gate never asked for a verdict');
      },
    };
    mocks.state.deferGate = () =>
      new Promise<boolean>((resolve) => {
        gate.release = resolve;
      });
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    const onSubmit = mocks.state.inputProps?.['onSubmit'] as (
      t: string,
    ) => void;
    await act(async () => {
      onSubmit('/compress');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual([]);

    // The turn ends while the verdict is still outstanding.
    // 判定が未確定のままターンが終わる。
    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual([]);

    // The verdict queues the command onto an already-idle session; it must run
    // without waiting for another streaming transition. The macrotask flush
    // lets the resumed submission's queue push re-render and re-run the drain.
    // 判定によってコマンドが既にアイドルなセッションのキューに積まれる。次のストリーミング遷移を
    // 待たずに実行されねばならない。マクロタスクまで流す（setTimeout 0）ことで、再開した送信の
    // キュー追加が再描画を起こし、消化処理が再実行される。
    await act(async () => {
      gate.release(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.state.handledTexts).toEqual(['/compress']);
  });

  // 【補足】Mod（対話型の拡張）が自分でモデルに投げたいプロンプトを持つ場合の実行タイミングの検証。
  // interactive-mod-session.ts の getInteractiveModSession を spy で差し替え、待機中の件数（waiting）と
  // 購読（subscribePrompts）を持つ偽セッションを返す。installMods() がそれを作り、queue() で
  // 待機件数を増やして購読者に通知する。runner() は 1 件消費して true を返す onRunModPrompt の偽物。
  // Mod のプロンプトは「アイドルで、人間の入力やゴールの処理と競合しないとき」だけ実行される。
  describe("a Mod's own prompts", () => {
    afterEach(() => {
      vi.mocked(interactiveMods.getInteractiveModSession).mockRestore?.();
    });
    function installMods(waiting: number) {
      const listeners = new Set<() => void>();
      const mods = {
        waiting,
        notePersonPrompt: vi.fn(),
        subscribePrompts: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        get hasSubmittedPrompts() {
          return mods.waiting > 0;
        },
      };
      vi.spyOn(interactiveMods, 'getInteractiveModSession').mockReturnValue(
        mods as unknown as ReturnType<
          typeof interactiveMods.getInteractiveModSession
        >,
      );
      const queue = async (count = 1) => {
        mods.waiting += count;
        await act(async () => {
          for (const listener of listeners) listener();
          await Promise.resolve();
        });
      };
      return { mods, queue };
    }
    const runner = (mods: { waiting: number }) =>
      vi.fn(() => {
        if (mods.waiting === 0) return false;
        mods.waiting -= 1;
        return true;
      });

    // 【補足】ストリーミング中は実行せず、アイドルになったら 1 件実行し、次が積まれたらすぐ実行すること。
    it('runs one once idle, and the next when it is queued', async () => {
      const { mods, queue } = installMods(0);
      const onRunModPrompt = runner(mods);
      const props = {
        config: CONFIG,
        settings: SETTINGS,
        logger: null,
        commands: [] as readonly SlashCommand[],
        getSessionStats,
        onRunModPrompt,
        streaming: true,
      };
      const view = render(<OpenTuiApp {...props} />);
      await settle();
      await queue();
      expect(onRunModPrompt).not.toHaveBeenCalled();

      await act(async () => {
        view.rerender(<OpenTuiApp {...props} streaming={false} />);
        await Promise.resolve();
      });
      expect(onRunModPrompt).toHaveBeenCalledTimes(1);

      await queue();
      expect(onRunModPrompt).toHaveBeenCalledTimes(2);
      expect(mods.waiting).toBe(0);
      expect(mods.notePersonPrompt).not.toHaveBeenCalled();
    });

    // #7156: a subagent's progress update, made inside its agent frame, can
    // batch into the commit that runs the drain, and the Mod's turn would
    // then resolve the subagent's model.
    // #7156: サブエージェントの進捗更新（そのエージェント用の実行フレーム内で行われる）が、消化を走らせる
    // コミットにまとめられることがあり、そうなると Mod のターンがサブエージェントのモデルを使ってしまう。
    // 【補足】runWithRuntimeContentGenerator は AsyncLocalStorage 風に「現在のモデル設定」を
    // 一時的に差し替える仕組み。Mod のターン開始時にはその影響が無い（undefined）ことを確認する。
    it("starts the Mod's turn outside a subagent's frame", async () => {
      const { mods, queue } = installMods(0);
      let runtimeView: unknown = 'unset';
      const onRunModPrompt = vi.fn(() => {
        runtimeView = getRuntimeContentGenerator();
        mods.waiting -= 1;
        return true;
      });
      renderApp({ onRunModPrompt });
      await settle();
      const subagentView = {
        contentGenerator: {},
        contentGeneratorConfig: { model: 'small-default' },
      } as never;
      await runWithRuntimeContentGenerator(subagentView, () => queue());

      expect(onRunModPrompt).toHaveBeenCalledTimes(1);
      expect(runtimeView).toBeUndefined();
    });

    // 【補足】ゴール（Goal: 自律的に複数ターンを回す機能）が active の間は Mod のプロンプトを実行せず、
    // ゴールが complete になったら実行すること。
    it('waits while a Goal owns the turns, and runs once it lets go', async () => {
      const { mods, queue } = installMods(0);
      const onRunModPrompt = runner(mods);
      const goalListeners = new Set<() => void>();
      let goalStatus: 'active' | 'complete' = 'active';
      const goalRuntime = {
        getSnapshot: () => ({
          v: 2,
          goal: { status: goalStatus },
          activity: 'idle',
        }),
        subscribe: (listener: () => void) => {
          goalListeners.add(listener);
          return () => goalListeners.delete(listener);
        },
      };
      renderApp({
        config: {
          ...CONFIG,
          getGoalRuntime: () => goalRuntime,
        } as unknown as Config,
        onRunModPrompt,
      });
      await settle();
      await queue();
      // Core would run it as the person's Goal turn.
      // （ここで実行すると）コアはそれを人間のゴールターンとして実行してしまう。
      expect(onRunModPrompt).not.toHaveBeenCalled();

      goalStatus = 'complete';
      await act(async () => {
        for (const listener of goalListeners) listener();
        await Promise.resolve();
      });
      expect(onRunModPrompt).toHaveBeenCalledTimes(1);
      expect(mods.waiting).toBe(0);
    });

    // 【補足】人間が送ったコマンドがまだ処理中の間は Mod のプロンプトを実行しない。人間の入力は
    // notePersonPrompt で記録される（処理中に拒否された入力は数えない）。コマンド完了後に Mod を実行する。
    it("waits for the person's command still being routed, which resets the count", async () => {
      const { mods, queue } = installMods(0);
      const onRunModPrompt = runner(mods);
      renderApp({ onRunModPrompt });
      await settle();
      mocks.state.holdHandleOn = '/slow';
      await submit('/slow');
      expect(mods.notePersonPrompt).toHaveBeenCalledTimes(1);
      await queue();
      expect(onRunModPrompt).not.toHaveBeenCalled();
      // Input refused while it runs is no prompt of the person's.
      // コマンド実行中に拒否された入力は、人間のプロンプトとしては数えない。
      await submit('/other');
      await submit('look', ['/tmp/a.png']);
      expect(mods.notePersonPrompt).toHaveBeenCalledTimes(1);

      await act(async () => {
        mocks.state.releaseHandle?.();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(mocks.state.handledTexts).toEqual(['/slow']);
      expect(onRunModPrompt).toHaveBeenCalledTimes(1);
    });

    // 【補足】通常プロンプトはシェル側では人間の入力として数えず、ライブターン開始時に数える（二重計上の防止）。
    it("leaves a plain prompt's count to its turn", async () => {
      const { mods } = installMods(0);
      mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
      const onSubmitPrompt = vi.fn(() => true);
      renderApp({ onSubmitPrompt });
      await settle();
      await submit('hello');
      expect(onSubmitPrompt).toHaveBeenCalledTimes(1);
      // The live turn counts it when it starts, as ink's submitQuery does.
      // Ink 版の submitQuery と同様に、ライブターンが開始時にそれを数える。
      expect(mods.notePersonPrompt).not.toHaveBeenCalled();
    });

    // 【補足】ターン終了時点で人間のコマンドの保留判定がまだ出ていなければ、Mod はアイドルの瞬間を
    // 横取りせずに待ち、コマンド実行の後に動くこと（order で実行順を記録して確認）。
    it('waits for a command whose defer verdict is still out when the turn ends', async () => {
      const { mods } = installMods(1);
      const order: string[] = [];
      const onRunModPrompt = vi.fn(() => {
        order.push('mod');
        mods.waiting = 0;
        return true;
      });
      const gate: { release: (defer: boolean) => void } = {
        release: () => {
          throw new Error('the mid-turn gate never asked for a verdict');
        },
      };
      mocks.state.deferGate = () =>
        new Promise<boolean>((resolve) => {
          gate.release = resolve;
        });
      mocks.state.onHandle = (text) => order.push(text);
      const props = {
        config: CONFIG,
        settings: SETTINGS,
        logger: null,
        commands: [] as readonly SlashCommand[],
        getSessionStats,
        onRunModPrompt,
        streaming: true,
      };
      const view = render(<OpenTuiApp {...props} />);
      await settle();
      await submit('/compress');
      await act(async () => {
        view.rerender(<OpenTuiApp {...props} streaming={false} />);
        await Promise.resolve();
      });
      // The person's command has not been queued or run yet; the Mod's
      // prompt must not take the idle moment from it.
      // 人間のコマンドはまだキューにも積まれず実行もされていない。Mod のプロンプトがそのアイドルの
      // 瞬間を奪ってはならない。
      expect(order).toEqual([]);

      await act(async () => {
        gate.release(true);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(order).toEqual(['/compress', 'mod']);
    });

    // 【補足】ターンのせいで保留されていた人間のコマンドが先に実行され、Mod はその後に動くこと。
    it("runs after the person's commands held back by the turn", async () => {
      const { mods } = installMods(1);
      const order: string[] = [];
      const onRunModPrompt = vi.fn(() => {
        order.push('mod');
        mods.waiting = 0;
        return true;
      });
      mocks.state.deferDuringStreaming = true;
      mocks.state.onHandle = (text) => order.push(text);
      const props = {
        config: CONFIG,
        settings: SETTINGS,
        logger: null,
        commands: [] as readonly SlashCommand[],
        getSessionStats,
        onRunModPrompt,
        streaming: true,
      };
      const view = render(<OpenTuiApp {...props} />);
      await settle();
      await submit('/compress');
      expect(order).toEqual([]);

      await act(async () => {
        view.rerender(<OpenTuiApp {...props} streaming={false} />);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(order).toEqual(['/compress', 'mod']);
    });

    // 【補足】ダイアログ表示中は Mod のプロンプトを実行せず、閉じたら実行すること。
    it('waits while a dialog is open, and runs once it closes', async () => {
      const { mods, queue } = installMods(0);
      const onRunModPrompt = runner(mods);
      renderApp({ onRunModPrompt, initialDialog: { dialog: 'help' } });
      await settle();
      await queue();
      expect(onRunModPrompt).not.toHaveBeenCalled();

      await act(async () => {
        (mocks.state.dialogProps?.['onClose'] as () => void)();
        await Promise.resolve();
      });
      expect(onRunModPrompt).toHaveBeenCalledTimes(1);
    });

    // 【補足】人間の `!` シェルコマンドは人間の入力として数え、実行中は Mod を待たせること。
    it("counts the person's `!` command and waits while it runs", async () => {
      const { mods, queue } = installMods(0);
      const onRunModPrompt = runner(mods);
      let release!: () => void;
      const shellDone = new Promise<void>((resolve) => {
        release = resolve;
      });
      mocks.state.executeUserShell.mockReturnValue(shellDone);
      mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
      renderApp({ onRunModPrompt, onTranscriptEvent: vi.fn() });
      await settle();
      await act(async () => {
        (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
      });
      await submit('sleep 1');
      expect(mocks.state.executeUserShell).toHaveBeenCalledOnce();
      expect(mods.notePersonPrompt).toHaveBeenCalledTimes(1);
      await queue();
      expect(onRunModPrompt).not.toHaveBeenCalled();

      await act(async () => {
        release();
        await shellDone;
      });
      await settle();
      expect(onRunModPrompt).toHaveBeenCalledTimes(1);
    });

    // 【補足】ターンで保留された `!` コマンドは、保留時ではなく実際に実行されるときに数えること。
    it("counts the person's `!` command the turn held back when it runs", async () => {
      const { mods } = installMods(0);
      const props = {
        config: CONFIG,
        settings: SETTINGS,
        logger: null,
        commands: [] as readonly SlashCommand[],
        getSessionStats,
        streaming: true,
        onTranscriptEvent: vi.fn(),
      };
      const view = render(<OpenTuiApp {...props} />);
      await settle();
      await act(async () => {
        (mocks.state.inputProps?.['onToggleShellMode'] as () => void)();
      });
      await submit('ls');
      expect(mocks.state.executeUserShell).not.toHaveBeenCalled();
      expect(mods.notePersonPrompt).not.toHaveBeenCalled();

      await act(async () => {
        view.rerender(<OpenTuiApp {...props} streaming={false} />);
        await Promise.resolve();
      });
      expect(mocks.state.executeUserShell).toHaveBeenCalledOnce();
      expect(mods.notePersonPrompt).toHaveBeenCalledTimes(1);
    });

    // 【補足】コマンド一覧の読み込み中に人間が送った入力は、読み込み完了まで待ってから処理され、
    // Mod はその後に実行されること。
    it("waits for the person's submission while the command stack loads", async () => {
      const { mods, queue } = installMods(0);
      const onRunModPrompt = runner(mods);
      let load!: () => void;
      const loaded = new Promise<readonly unknown[]>((resolve) => {
        load = () => resolve([]);
      });
      mocks.state.loadCommandsOverride = () => loaded;
      mocks.state.handleResult = false as unknown as OpenTuiDispatchOutcome;
      const onSubmitPrompt = vi.fn(() => true);
      renderApp({ commands: undefined, onRunModPrompt, onSubmitPrompt });
      await settle();
      // The dispatch waits for the command stack before the gateway is busy.
      // ディスパッチは、ゲートウェイが処理中になる前にコマンド一式の読み込みを待つ。
      await submit('hello');
      await queue();
      expect(onSubmitPrompt).not.toHaveBeenCalled();
      expect(onRunModPrompt).not.toHaveBeenCalled();

      await act(async () => {
        load();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(onSubmitPrompt).toHaveBeenCalledTimes(1);
      expect(onRunModPrompt).toHaveBeenCalledTimes(1);
    });
  });

  // 【補足】保留されたコマンドはアイドル時に送信順で再生される。ただし再生した 1 つ目が submit_prompt で
  // 新しいターンを始めたら、2 つ目はそのターンが終わるまで待つ（ストリームと競合させない）。
  it('replays held commands in submission order, pausing behind a submit_prompt', async () => {
    const onSubmitPrompt = vi.fn(() => true);
    mocks.state.deferDuringStreaming = true;
    mocks.state.handleResults = [
      { kind: 'submit_prompt', content: 'generated' },
      { kind: 'handled' },
    ] satisfies OpenTuiDispatchOutcome[];
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
      onSubmitPrompt,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    await submit('/first');
    await submit('/second');
    expect(mocks.state.handledTexts).toEqual([]);

    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual(['/first']);
    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);

    // The first outcome started a turn, so the command behind it waits for
    // that turn rather than racing the stream it just opened (R1-5).
    // 1 つ目の結果がターンを開始したので、その後ろのコマンドは、開いたばかりのストリームと競合せず、
    // そのターンを待つ（R1-5）。
    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={true} />);
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual(['/first']);

    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual(['/first', '/second']);
    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);
  });

  // 【補足】再生中に 1 つ目のコマンドがダイアログを開いたら、2 つ目はダイアログが閉じるまで待つこと。
  it('holds the queue behind a dialog the drain opened, resuming on close', async () => {
    mocks.state.deferDuringStreaming = true;
    mocks.state.handleResults = [
      { kind: 'open_dialog', request: { dialog: 'theme' } },
      { kind: 'open_dialog', request: { dialog: 'resume' } },
    ] satisfies OpenTuiDispatchOutcome[];
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    await submit('/theme');
    await submit('/resume');
    expect(mocks.state.handledTexts).toEqual([]);

    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    // The first dialog owns the UI; the second must not overwrite it (R1-7).
    // 1 つ目のダイアログが UI を占有している。2 つ目がそれを上書きしてはならない（R1-7）。
    expect(mocks.state.handledTexts).toEqual(['/theme']);
    expect(screen.getByText('dialog:theme')).toBeTruthy();
    expect(screen.queryByText('dialog:resume')).toBeNull();

    const onClose = mocks.state.dialogProps?.['onClose'] as () => void;
    await act(async () => {
      onClose();
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual(['/theme', '/resume']);
    expect(screen.getByText('dialog:resume')).toBeTruthy();
  });

  // 【補足】ユーザーが操作中のダイアログの上に、保留コマンドを再生して割り込ませないこと。
  it('does not replay a held command over a dialog the user is in', async () => {
    // `/settings` opts into mid-turn streaming, so its dialog opens while the
    // turn still streams; the held `/model` must wait for it to close (R1-12).
    // `/settings` はターン中実行を許可しているので、ターンがまだストリーミング中でもダイアログが開く。
    // 保留された `/model` はそのダイアログが閉じるのを待たねばならない（R1-12）。
    mocks.state.deferGate = (text) => text === '/model';
    mocks.state.handleResults = [
      { kind: 'open_dialog', request: { dialog: 'settings' } },
      { kind: 'handled' },
    ] satisfies OpenTuiDispatchOutcome[];
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    await submit('/model');
    expect(mocks.state.handledTexts).toEqual([]);
    // The composer unmounts once a dialog opens, so this is the reachable
    // order: held first, dialog second.
    // ダイアログが開くと入力欄はアンマウントされるので、実際に起こり得る順序は「保留が先、ダイアログが後」。
    await submit('/settings');
    expect(mocks.state.handledTexts).toEqual(['/settings']);
    expect(screen.getByText('dialog:settings')).toBeTruthy();

    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual(['/settings']);
    expect(screen.getByText('dialog:settings')).toBeTruthy();

    const onClose = mocks.state.dialogProps?.['onClose'] as () => void;
    await act(async () => {
      onClose();
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual(['/settings', '/model']);
  });

  // 【補足】ターン中に /quit したら、保留中のスラッシュコマンドのキューと、ターン中に積まれた
  // 通常プロンプトのキュー（steering queue）の両方を破棄すること。中断より前に破棄する順序が重要。
  it('drops both mid-turn queues when a quit exits during the turn', async () => {
    const onQuit = vi.fn();
    const onInterrupt = vi.fn();
    const onPopQueue = vi.fn(() => ({ text: 'queued prompt' }));
    mocks.state.deferDuringStreaming = true;
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
      onQuit,
      onInterrupt,
      onPopQueue,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    await submit('/compress');
    expect(screen.getByText(/Queued \/compress/)).toBeTruthy();

    // Quit is exempt from the gate, so it reaches the exit while streaming.
    // quit はゲートの対象外なので、ストリーミング中でも終了処理に到達する。
    mocks.state.deferDuringStreaming = false;
    mocks.state.handleResult = {
      kind: 'quit',
      messages: [],
    } satisfies OpenTuiDispatchOutcome;
    await submit('/quit');
    expect(onQuit).toHaveBeenCalledWith([]);

    // The interrupt ends the turn, which is the idle edge that wakes the drain:
    // the held command must not replay into the exit cleanup (R1-8), and the
    // steering queue must not be promoted into a fresh turn by the same abort
    // (R1-10) — so it is discarded before the interrupt fires.
    // 中断でターンが終わり、それが消化処理を起こすアイドルの瞬間になる。保留コマンドが終了処理の中へ
    // 再生されてはならず（R1-8）、同じ中断によってステアリングキューが新しいターンに昇格しても
    // ならない（R1-10）。だから中断が発火する前にキューを破棄する。
    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await Promise.resolve();
    });
    expect(mocks.state.handledTexts).toEqual(['/quit']);
    expect(onPopQueue.mock.invocationCallOrder[0]).toBeLessThan(
      onInterrupt.mock.invocationCallOrder[0],
    );
  });

  // 【補足】Ctrl+C 2 回押しなど、/quit 以外の経路で終了処理が始まった後は、アイドルに戻っても
  // 保留コマンドを再生しないこと。共有の終了フラグ（isExitInProgress）を消化処理が確認する。
  it('does not replay held commands once an exit drain is in flight', async () => {
    // The Ctrl+C/Ctrl+D double press and render-error exits never pass through
    // this shell's quit branch, so they cannot clear the ref at the source —
    // the drain itself must consult the shared exit latch (R2-1).
    // Ctrl+C / Ctrl+D の 2 回押しや描画エラーによる終了は、このシェルの quit 分岐を通らないので、
    // 発生源で ref をクリアできない。消化処理自身が共有の終了フラグ（latch）を確認しなければならない（R2-1）。
    mocks.state.deferDuringStreaming = true;
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    await submit('/first');
    await submit('/second');
    expect(mocks.state.handledTexts).toEqual([]);

    // The exit drain starts (exitSession), then the idle edge the drain waits
    // on crosses — the snapshot must not dispatch behind the teardown.
    // 終了用の消化（exitSession）が始まり、その後で消化処理が待っていたアイドルの瞬間が来る。
    // 保存してあった保留分を、後片付けの裏でディスパッチしてはならない。
    mocks.state.exitInProgress = true;
    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.state.handledTexts).toEqual([]);
  });

  // 【補足】保留コマンドの再生中、1 つ目の処理の最中に終了が始まったら、2 つ目は実行しないこと。
  // onHandle で 1 つ目の処理中に exitInProgress を true にして、その状況を作っている。
  it('stops between dispatches when the exit starts while one is in flight', async () => {
    // The crossing the edge check cannot see: the drain is already past it,
    // and the exit begins while '/first' awaits its outcome. Only the in-loop
    // latch check keeps '/second' back (R4-1).
    // アイドル到達時のチェックでは捉えられない交差: 消化処理は既にそのチェックを通過しており、
    // '/first' が結果を待っている間に終了が始まる。'/second' を止められるのはループ内での
    // 終了フラグ確認だけ（R4-1）。
    mocks.state.deferDuringStreaming = true;
    const props = {
      config: CONFIG,
      settings: SETTINGS,
      logger: null,
      commands: [] as readonly SlashCommand[],
      getSessionStats,
      streaming: true,
    };
    const view = render(<OpenTuiApp {...props} />);
    await settle();

    await submit('/first');
    await submit('/second');
    expect(mocks.state.handledTexts).toEqual([]);

    mocks.state.onHandle = () => {
      mocks.state.exitInProgress = true;
    };
    await act(async () => {
      view.rerender(<OpenTuiApp {...props} streaming={false} />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.state.handledTexts).toEqual(['/first']);
  });

  // 【補足】子ツリー（メイン表示）で描画中に例外が出ても、エラーバウンダリで捕捉して
  // 「Something went wrong while rendering.」を表示し、アプリ全体を落とさないこと。
  // React がエラーを console.error に出すので、テスト出力を汚さないよう一時的に黙らせている。
  it('catches a subtree render error inside the error boundary', async () => {
    const boom = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ThrowingView = () => {
      throw new Error('transcript blew up');
    };
    renderApp({ renderMain: () => <ThrowingView /> });
    await settle();
    expect(
      screen.getByText('Something went wrong while rendering.'),
    ).toBeTruthy();
    boom.mockRestore();
  });
});

// 【補足】承認モード（ApprovalMode: ツール実行時にユーザー確認をどこまで省くか）を Shift+Tab で
// 順に切り替える機能の検証。モードは DEFAULT → AUTO_EDIT → AUTO → YOLO → PLAN → … と巡回する。
// fakeConfig() は現在モードを保持し、setApprovalMode の書き込み履歴（writes）を記録する偽 Config。
// refuse: true のときは書き込みで例外を投げ、「モードが固定されている」状況を作る。
describe('OpenTuiApp approval-mode cycling (F-2)', () => {
  beforeEach(() => {
    mocks.state.handleResult = { kind: 'handled' };
    mocks.state.handleResults.length = 0;
    mocks.state.handledTexts.length = 0;
    mocks.state.handledTyped.length = 0;
    mocks.state.host = null;
    mocks.state.hosts.length = 0;
    mocks.state.dispatcherConstructions = 0;
    mocks.state.inputProps = null;
    mocks.state.dialogProps = null;
    mocks.state.footerProps = null;
    mocks.state.exitInProgress = false;
    mocks.state.emitAutoModeEntryNotices.mockClear();
    mocks.state.mcpApprovalProps = null;
    mocks.state.mcpQueue.length = 0;
    mocks.state.handleMcpApprovalSelect.mockClear();
    mocks.state.hooksApprovalProps = null;
    mocks.state.pendingHookLines = null;
    mocks.state.hooksAddNotice = undefined;
    mocks.state.handleProjectHooksApprovalSelect.mockClear();
  });

  function fakeConfig(
    initial: ApprovalMode,
    options: { refuse?: boolean } = {},
  ) {
    let mode = initial;
    const writes: ApprovalMode[] = [];
    const config = {
      ...CONFIG,
      getApprovalMode: () => mode,
      setApprovalMode(next: ApprovalMode) {
        if (options.refuse) throw new Error('approval mode is pinned');
        writes.push(next);
        mode = next;
      },
    } as unknown as Config;
    return { config, writes };
  }

  /** The Windows bare-Tab fallback is the one cycle route the composer keeps. （Windows 向けの「Tab 単体」による代替手段だけは、入力欄側に残された切り替え経路である） */
  // 【補足】入力欄に渡された onCycleApprovalMode を直接呼んで 1 段階切り替えるヘルパー。
  async function cycleOnce() {
    const cycle = mocks.state.inputProps?.['onCycleApprovalMode'] as
      | (() => void)
      | undefined;
    if (typeof cycle !== 'function') {
      throw new Error('composer was not given a cycle handler');
    }
    await act(async () => {
      cycle();
    });
  }

  /** Drives the shell's own useKeyboard registration; the mock pushes a fresh
   * handler per render, so only the last one is the live subscription.
   *
   * 日本語
   * シェル自身の useKeyboard 登録を駆動する。モックは描画のたびに新しいハンドラを追加するので、
   * 有効な購読は最後のものだけ。 */
  async function pressKey(key: Record<string, unknown>) {
    const handler = mocks.state.keyboardHandlers.at(-1);
    if (!handler) {
      throw new Error('shell registered no keyboard handler');
    }
    const event = { preventDefault: vi.fn(), ...key };
    await act(async () => {
      handler(event);
    });
    return event;
  }

  const pressShiftTab = () =>
    pressKey({ name: 'tab', shift: true, sequence: '\x1b[Z' });

  // 【補足】Shift+Tab で DEFAULT から AUTO_EDIT へ切り替わること。
  it('cycles the mode on Shift+Tab', async () => {
    const { config, writes } = fakeConfig(ApprovalMode.DEFAULT);
    renderApp({ config, approvalMode: ApprovalMode.DEFAULT });
    await settle();
    await pressShiftTab();
    expect(writes).toEqual([ApprovalMode.AUTO_EDIT]);
  });

  // 【補足】Shift なしの Tab はシェルで処理せず入力欄（補完など）に任せること。
  it('leaves a bare Tab to the composer', async () => {
    const { config, writes } = fakeConfig(ApprovalMode.DEFAULT);
    renderApp({ config, approvalMode: ApprovalMode.DEFAULT });
    await settle();
    await pressKey({ name: 'tab', sequence: '\t' });
    expect(writes).toEqual([]);
  });

  // 【補足】ダイアログ表示中（入力欄がアンマウント）でも Shift+Tab でモードが切り替わること。
  // キー処理を入力欄ではなくアプリ全体のレベルで持っている理由の確認。
  it('still cycles while a dialog has the composer unmounted', async () => {
    // ink keeps useAutoAcceptIndicator mounted at App level, so Shift+Tab cycles
    // through /help too. The composer owning the keystroke dropped it: the
    // ternary unmounts the composer whenever a dialog is open.
    // Ink 版は useAutoAcceptIndicator を App レベルにマウントしたままなので、/help の表示中でも
    // Shift+Tab で切り替わる。キー入力を入力欄が持っていた実装ではそれが失われていた:
    // ダイアログが開いている間は三項演算子が入力欄をアンマウントするため。
    const { config, writes } = fakeConfig(ApprovalMode.YOLO);
    renderApp({ config, approvalMode: ApprovalMode.YOLO });
    await settle();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'help' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/help');
    expect(screen.getByText('dialog:help')).toBeTruthy();
    expect(screen.queryByText('input-prompt')).toBeNull();

    await pressShiftTab();
    // YOLO is the last entry of core's APPROVAL_MODES, so it wraps to PLAN.
    // YOLO はコアの APPROVAL_MODES の最後の要素なので、先頭の PLAN に戻る。
    expect(writes).toEqual([ApprovalMode.PLAN]);
  });

  // 【補足】承認待ちのツール呼び出しがある状態でモードを YOLO（全自動承認）にしたら、その呼び出しを
  // ProceedOnce で自動承認して確定させること。AUTO_EDIT→AUTO ではシェル呼び出しは承認されない。
  it('releases a parked call when the cycle reaches YOLO', async () => {
    // ink pairs the mode switch with confirming whatever is already parked.
    // Which calls qualify is selectAutoApprovals' rule, covered in
    // live-session.test.ts; this pins the wiring, which had no caller.
    // Ink 版はモード切り替えと同時に、既に待機中のものを承認する。どの呼び出しが対象になるかは
    // selectAutoApprovals の規則で、live-session.test.ts で検証済み。ここでは、それまで呼び出し元が
    // 無かった配線そのものを固定する。
    const onToolCallSettled = vi.fn();
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const { config } = fakeConfig(ApprovalMode.AUTO_EDIT);
    renderApp({
      config,
      approvalMode: ApprovalMode.AUTO_EDIT,
      waitingToolCalls: [
        {
          callId: 'call-1',
          name: 'run_shell_command',
          confirmationDetails: { type: 'info', title: 'ok?', onConfirm },
        } as never,
      ],
      onToolCallSettled,
    });
    await settle();
    // AUTO_EDIT → AUTO releases nothing: ink's rule names only AUTO_EDIT and
    // YOLO, and a shell call is not an edit either way.
    // AUTO_EDIT → AUTO では何も承認されない: Ink 版の規則が対象にするのは AUTO_EDIT と YOLO だけで、
    // いずれにせよシェル呼び出しは編集（edit）ではない。
    await pressShiftTab();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onToolCallSettled).not.toHaveBeenCalled();
    // AUTO → YOLO does.
    // AUTO → YOLO では承認される。
    await pressShiftTab();
    expect(onConfirm).toHaveBeenCalledWith(ToolConfirmationOutcome.ProceedOnce);
    expect(onToolCallSettled).toHaveBeenCalledWith('call-1');
  });

  // 【補足】切り替えで Config に書き込むと同時に、入力欄とフッターの表示も即座に更新されること。
  it('writes the next mode and repaints both chrome rows', async () => {
    const { config, writes } = fakeConfig(ApprovalMode.DEFAULT);
    renderApp({ config, approvalMode: ApprovalMode.DEFAULT });
    await settle();
    await cycleOnce();
    expect(writes).toEqual([ApprovalMode.AUTO_EDIT]);
    // The shell holds the mode locally, so the cycle repaints without waiting
    // for the entry to re-render with a fresh `approvalMode` prop.
    // シェルはモードをローカルに保持しているので、エントリーが新しい `approvalMode` prop で
    // 再描画するのを待たずに、切り替えだけで表示が更新される。
    expect(mocks.state.inputProps?.['approvalMode']).toBe(
      ApprovalMode.AUTO_EDIT,
    );
    expect(mocks.state.footerProps?.['approvalMode']).toBe(
      ApprovalMode.AUTO_EDIT,
    );
  });

  // 【補足】AUTO モードに入ったとき、Ink 版と同じ案内通知（emitAutoModeEntryNotices）を出すこと。
  it('explains entering AUTO the way ink does', async () => {
    const { config } = fakeConfig(ApprovalMode.AUTO_EDIT);
    renderApp({ config, approvalMode: ApprovalMode.AUTO_EDIT });
    await settle();
    await cycleOnce();
    expect(mocks.state.emitAutoModeEntryNotices).toHaveBeenCalledTimes(1);
  });

  // 【補足】AUTO 以外へ切り替えたときは案内を出さないこと。
  it('stays quiet when the cycle does not enter AUTO', async () => {
    const { config } = fakeConfig(ApprovalMode.DEFAULT);
    renderApp({ config, approvalMode: ApprovalMode.DEFAULT });
    await settle();
    await cycleOnce();
    expect(mocks.state.emitAutoModeEntryNotices).not.toHaveBeenCalled();
  });

  // 【補足】起動時から AUTO モード（CLI 引数や設定による）の場合も、マウント時に 1 回案内を出すこと。
  it('announces a session that starts already in AUTO', async () => {
    const { config } = fakeConfig(ApprovalMode.AUTO);
    renderApp({ config, approvalMode: ApprovalMode.AUTO });
    await settle();
    // No keystroke: --approval-mode auto and tools.approvalMode both land here
    // before any handler could run.
    // キー入力なし: --approval-mode auto も tools.approvalMode も、どのハンドラも動く前にここへ到達する。
    expect(mocks.state.emitAutoModeEntryNotices).toHaveBeenCalledTimes(1);
  });

  // 【補足】AUTO 以外で起動した場合はマウント時に案内を出さないこと。
  it('does not announce on mount when the session starts outside AUTO', async () => {
    const { config } = fakeConfig(ApprovalMode.DEFAULT);
    renderApp({ config, approvalMode: ApprovalMode.DEFAULT });
    await settle();
    expect(mocks.state.emitAutoModeEntryNotices).not.toHaveBeenCalled();
  });

  // 【補足】Config がモード変更を拒否（例外）した場合、表示を変えずに、理由を info として
  // トランスクリプトに表示すること（実際と違うモードを表示しない）。
  it('reports a refused change instead of repainting a mode it does not hold', async () => {
    const { config, writes } = fakeConfig(ApprovalMode.DEFAULT, {
      refuse: true,
    });
    const events: unknown[] = [];
    renderApp({
      config,
      approvalMode: ApprovalMode.DEFAULT,
      onTranscriptEvent: (event) => {
        events.push(event);
      },
    });
    await settle();
    await cycleOnce();
    expect(writes).toEqual([]);
    expect(mocks.state.footerProps?.['approvalMode']).toBe(
      ApprovalMode.DEFAULT,
    );
    expect(events).toContainEqual({
      type: 'info',
      text: 'approval mode is pinned',
    });
  });

  // 【補足】/approval-mode ダイアログで選んだモードも、Shift+Tab と同じローカル状態に反映され、
  // ダイアログを閉じた後の入力欄・フッターに表示されること。
  it('takes the dialog’s choice into the same state the composer cycles', async () => {
    const { config } = fakeConfig(ApprovalMode.DEFAULT);
    renderApp({ config, approvalMode: ApprovalMode.DEFAULT });
    await settle();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'approval-mode' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/approval-mode');

    const onChanged = mocks.state.dialogProps?.['onApprovalModeChanged'] as
      | ((mode: ApprovalMode) => void)
      | undefined;
    if (typeof onChanged !== 'function') {
      throw new Error('dialog mount was not given onApprovalModeChanged');
    }
    await act(async () => {
      onChanged(ApprovalMode.YOLO);
    });
    // The footer is unmounted while a dialog is open, so close it first: the
    // staleness this guards against is the chrome the user sees afterwards.
    // ダイアログ表示中はフッターがアンマウントされているので、まず閉じる。ここで防ぎたい
    // 「古い表示」は、ユーザーがその後に見る周辺 UI（chrome）のこと。
    await act(async () => {
      (mocks.state.dialogProps?.['onClose'] as () => void)();
    });
    expect(mocks.state.footerProps?.['approvalMode']).toBe(ApprovalMode.YOLO);
    expect(mocks.state.inputProps?.['approvalMode']).toBe(ApprovalMode.YOLO);
  });

  // 【補足】既に AUTO のときにダイアログで再び AUTO を選んでも、案内を重複して出さないこと。
  it('does not re-announce when the dialog re-picks the AUTO it already holds', async () => {
    const { config } = fakeConfig(ApprovalMode.AUTO);
    renderApp({ config, approvalMode: ApprovalMode.AUTO });
    await settle();
    expect(mocks.state.emitAutoModeEntryNotices).toHaveBeenCalledTimes(1);

    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'approval-mode' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/approval-mode');

    const onChanged = mocks.state.dialogProps?.['onApprovalModeChanged'] as
      | ((mode: ApprovalMode) => void)
      | undefined;
    if (typeof onChanged !== 'function') {
      throw new Error('dialog mount was not given onApprovalModeChanged');
    }
    // The dialog opens with the mode it already holds selected, so a bare Enter
    // re-picks AUTO. The stripped-rules notice is not idempotent, and ink
    // guards both of its routes against reprinting it.
    // ダイアログは現在のモードを選択した状態で開くので、Enter だけで AUTO を選び直すことになる。
    // 「ルールが外された」旨の通知は冪等ではなく、Ink 版は両方の経路で再表示を防いでいる。
    await act(async () => {
      onChanged(ApprovalMode.AUTO);
    });
    expect(mocks.state.emitAutoModeEntryNotices).toHaveBeenCalledTimes(1);
  });
});

// 【補足】画面レイアウトの検証。OpenTUI は代替スクリーン（alt-screen）で全画面を自前で描くため、
// 「会話はスクロール領域（scrollbox）、入力欄・フッターなどの周辺 UI（chrome）は固定」という
// 分割をレイアウト props で表現する必要がある。モックの JSX ランタイムが data-p 属性に残した
// レイアウト props を layoutOf() で読み取り、readLayout() で領域・列・chrome を取り出して検証する。
describe('OpenTuiApp transcript scroll region', () => {
  beforeEach(() => {
    mocks.state.handleResult = { kind: 'handled' };
    mocks.state.handleResults.length = 0;
    mocks.state.handledTexts.length = 0;
    mocks.state.handledTyped.length = 0;
    mocks.state.host = null;
    mocks.state.hosts.length = 0;
    mocks.state.dispatcherConstructions = 0;
    mocks.state.inputProps = null;
    mocks.state.dialogProps = null;
    mocks.state.footerProps = null;
    mocks.state.exitInProgress = false;
    mocks.state.emitAutoModeEntryNotices.mockClear();
    mocks.state.mcpApprovalProps = null;
    mocks.state.mcpQueue.length = 0;
    mocks.state.handleMcpApprovalSelect.mockClear();
    mocks.state.hooksApprovalProps = null;
    mocks.state.pendingHookLines = null;
    mocks.state.hooksAddNotice = undefined;
    mocks.state.handleProjectHooksApprovalSelect.mockClear();
  });

  const layoutOf = (
    node: Element | null | undefined,
  ): Record<string, unknown> =>
    JSON.parse(node?.getAttribute('data-p') ?? '{}') as Record<string, unknown>;

  const readLayout = () => {
    const region = document.querySelector('scrollbox');
    const column = region?.parentElement;
    return { region, column, chrome: column?.lastElementChild };
  };

  const renderWithTranscript = async () => {
    renderApp({
      renderMain: () => <div data-testid="transcript">TRANSCRIPT-ROWS</div>,
    });
    await settle();
  };

  // 【補足】アプリ全体の列の高さが端末の行数（40）に固定され、会話領域は伸縮可能で末尾（下端）に
  // 吸着してスクロールし、chrome は縮まない（flexShrink: 0）ことを確認する。
  it('bounds the app column by the terminal and anchors the transcript region to its tail', async () => {
    // ink needs no viewport maths: Static writes to the terminal's own
    // scrollback, so the dynamic area always sits at the bottom row. Alt-screen
    // OpenTUI has to say the same thing in layout. Without the bounded column a
    // conversation longer than the terminal pushed the composer, the waiting row
    // and the footer past the last row, where nothing repaints them.
    // Ink 版にはビューポートの計算が要らない: Static は端末自身のスクロールバックに書き込むので、
    // 動的な領域は常に最下行にある。代替スクリーンの OpenTUI は同じことをレイアウトで表現しなければ
    // ならない。高さを制限した列が無いと、端末より長い会話が入力欄・待機表示の行・フッターを最下行の
    // 外へ押し出し、そこは誰も再描画しない。
    await renderWithTranscript();
    const { region, column, chrome } = readLayout();
    expect(region).not.toBeNull();
    expect(layoutOf(column)).toMatchObject({ height: 40 });
    expect(layoutOf(region)).toMatchObject({
      flexGrow: 1,
      flexShrink: 1,
      minHeight: 0,
      stickyScroll: true,
      stickyStart: 'bottom',
    });
    // The split is the fix: the conversation scrolls, the chrome does not.
    // 分割こそが修正: 会話はスクロールし、周辺 UI はスクロールしない。
    expect(region?.textContent).toContain('TRANSCRIPT-ROWS');
    expect(chrome?.textContent).toContain('input-prompt');
    // And the chrome has to hold its own rows. Measured with the shrink unlocked,
    // the scroll region took the composer's border rows and painted all three of
    // them over one terminal row.
    // さらに周辺 UI は自分の行数を確保しなければならない。縮小を許可した状態で計測すると、
    // スクロール領域が入力欄の枠線の行を奪い、3 行すべてを端末の 1 行に重ねて描いてしまった。
    expect(layoutOf(chrome)).toMatchObject({ flexShrink: 0 });
  });

  // 【補足】会話のスクロール領域がフォーカス対象にならない（focusable: false）こと。
  it('keeps the transcript region out of the focus chain', async () => {
    // A ScrollBox is focusable by default and the renderer auto-focuses the
    // first focusable ancestor under a left mouse-down, so one click on the
    // conversation moved the focus off the composer's editor for the rest of
    // the session: the caret stopped moving and pastes stopped landing there.
    // ScrollBox は既定でフォーカス可能で、レンダラーは左クリック時に最初のフォーカス可能な祖先へ
    // 自動でフォーカスする。そのため会話を 1 回クリックしただけで、以降セッション中ずっとフォーカスが
    // 入力欄のエディタから外れ、カーソルが動かず貼り付けも入らなくなっていた。
    await renderWithTranscript();
    const { region } = readLayout();
    expect(layoutOf(region)).toMatchObject({ focusable: false });
  });

  // 【補足】ダイアログはスクロール領域ではなく固定の chrome 側に描画されること。
  it('keeps the dialog out of the scroll region', async () => {
    await renderWithTranscript();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'theme' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/theme');
    const { region, chrome } = readLayout();
    expect(screen.getByText('dialog:theme')).toBeTruthy();
    expect(region?.textContent).not.toContain('dialog:theme');
    expect(chrome?.textContent).toContain('dialog:theme');
  });

  // 【補足】ダイアログ領域の高さが Ink 版と同じ計算式（getDialogMaxHeight）による固定値で、
  // はみ出した分は切り取られ（overflow: hidden）、同じ高さがダイアログ側にも渡ることを確認する。
  it("gives the dialog region ink's fixed, clipped row budget", async () => {
    // ink renders every popup inside a region of exactly
    // `rows - STATIC_EXTRA_HEIGHT(3) - MAIN_CONTENT_HEIGHT_RESERVATION(2)`
    // rows, clipped and top-aligned, with the composer swapped out. A
    // content-height region bottom-anchors the popup instead: a dialog ink
    // stretches to fill the viewport stayed short, and a picker taller than
    // the region pushed the composer off screen. The expectation is derived
    // from the shared constant rather than written as a literal, so the two
    // renderers' budgets cannot drift apart with the suite green.
    // Ink 版はすべてのポップアップを、ちょうど
    // `rows - STATIC_EXTRA_HEIGHT(3) - MAIN_CONTENT_HEIGHT_RESERVATION(2)` 行の領域に、切り取りかつ
    // 上揃えで、入力欄を外した状態で描画する。内容の高さに合わせる領域だとポップアップが下揃えになり、
    // Ink 版がビューポートいっぱいに伸ばすダイアログは短いままになり、領域より高いピッカーは入力欄を
    // 画面外へ押し出した。期待値はリテラルで書かず共有の定数から導出しているので、2 つのレンダラーの
    // 行数予算がテストは緑のまま食い違うことはない。
    const regionHeight = getDialogMaxHeight(40, STATIC_EXTRA_HEIGHT);
    await renderWithTranscript();
    mocks.state.handleResult = {
      kind: 'open_dialog',
      request: { dialog: 'theme' },
    } satisfies OpenTuiDispatchOutcome;
    await submit('/theme');
    // The mount stub returns a bare string, so its parent is the region box.
    // マウントのスタブは素の文字列を返すので、その親要素が領域の box になる。
    expect(layoutOf(screen.getByText('dialog:theme'))).toMatchObject({
      flexDirection: 'column',
      height: regionHeight,
      overflow: 'hidden',
    });
    // The same budget has to reach the dialogs: a list that sized itself to the
    // full terminal would push its footer hint out of the clipped region.
    // 同じ行数予算がダイアログにも届かなければならない。端末全体の高さで自分を測るリストは、
    // 下部のヒント行を切り取り領域の外へ押し出してしまう。
    expect(mocks.state.dialogProps?.['availableTerminalHeight']).toBe(
      regionHeight,
    );
  });

  // 【補足】ターン中にキューに積まれたプロンプトは、会話と一緒にスクロールせず、chrome 内で
  // 入力欄の上に表示されること。
  it('shows queued prompts in the chrome, above the composer itself', async () => {
    // ink prints them inside the Composer column, so they must share the
    // non-scrolling rows rather than scroll away with the conversation.
    // Ink 版はそれらを Composer の列の中に表示するので、会話と一緒にスクロールして消えるのではなく、
    // スクロールしない行を共有しなければならない。
    renderApp({
      renderMain: () => <div data-testid="transcript">TRANSCRIPT-ROWS</div>,
      messageQueue: ['QUEUE_ROW_MARKER'],
    });
    await settle();
    const { region, chrome } = readLayout();
    const chromeText = chrome?.textContent ?? '';
    expect(chromeText).toContain('QUEUE_ROW_MARKER');
    expect(chromeText).toContain('input-prompt');
    // The title says "above", so order it and not just contain it: text runs in
    // document order, so the queue row's offset is its placement.
    // タイトルが「上に（above）」と言っているので、含むだけでなく順序も確認する。テキストは文書順に
    // 並ぶので、キュー行の位置（offset）がそのまま配置を表す。
    expect(chromeText.indexOf('QUEUE_ROW_MARKER')).toBeLessThan(
      chromeText.indexOf('input-prompt'),
    );
    expect(region?.textContent).not.toContain('QUEUE_ROW_MARKER');
  });
});
