/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI full-parity dispatcher against the ink
 * `useSlashCommandProcessor.handleSlashCommand` behavior, using the
 * ORIGINAL shared parser and stub commands that return each
 * `SlashCommandActionReturn` kind.
 *
 * 日本語
 * OpenTUI 版の「完全同等（full-parity）」ディスパッチャーが、ink の
 * `useSlashCommandProcessor.handleSlashCommand` と同じ挙動をすることを検証する。
 * パーサーは共有の「オリジナル」をそのまま使い、コマンドは `SlashCommandActionReturn` の
 * 各種別を返すスタブで用意する。
 */

// 【補足】このファイルの役割:
// commands-dispatch.ts の OpenTuiSlashDispatcher（OpenTUI 版で `/xxx` `?xxx` 入力を処理する実行エンジン）の単体テスト。
// 実際の利用元は opentui-app-shell.tsx（ディスパッチャー生成）と slash-gateway.ts（入力の受け渡し）。
// 検証の観点は大きく次のとおり（describe ごとに分かれている）:
//  - ガード: スラッシュ入力かどうか・パス風入力の除外・呼び出しエコーの表示/非表示・起動失敗時の制限
//  - ?-form 入力: Mods の prompt.submit フックによる書き換え/拒否
//  - ストリーミング中の受付制限、コマンドレジストリの所有者・起動直後の自己修復
//  - 結果マッピング: コマンドが返す全種別（message / dialog / submit_prompt / quit / tool / confirm_* など）の扱い
//  - キャンセル（ESC）・テレメトリ・チャット記録、拡張機能の再読み込み通知、idle 状態の扱い
// テスト方針: ホスト（画面側）は createFakeHost() の偽物で操作を記録し、
// コマンドは stub() で好きな戻り値を返させて、ディスパッチャーの「変換と副作用」だけを確認する。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  SlashCommandStatus,
  ToolConfirmationOutcome,
  makeFakeConfig,
} from '@qwen-code/qwen-code-core';
import type { Config } from '@qwen-code/qwen-code-core';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import {
  CommandKind,
  type SlashCommand,
  type SlashCommandActionReturn,
} from '../commands/types.js';
import { quitCommand } from '../commands/quitCommand.js';
import {
  logoutCommand,
  upgradeCommand,
} from '../commands/subscription-commands.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { cdCommand } from '../commands/cdCommand.js';
import type { HistoryItem } from '../types.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import type { LoadedSettings } from '../../config/settings.js';
import { resetTrustedFoldersForTesting } from '../../config/trustedFolders.js';
import { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import {
  OpenTuiSlashDispatcher,
  shouldHideSlashCommandInvocation,
  type OpenTuiDispatchOutcome,
  type TypedInput,
} from './commands-dispatch.js';
import {
  framePasteExpansion,
  REWRITE_CHANGED_PASTE,
} from '../utils/paste-placeholders.js';
import type { OpenTuiCommandHost } from './commands-context.js';
import * as exitLifecycle from './exit-lifecycle.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';
import { helpCommand } from '../commands/helpCommand.js';
import { clearCommand } from '../commands/clearCommand.js';
import { vimCommand } from '../commands/vimCommand.js';
import {
  OpenTuiSlashGateway,
  normalizeQuitSubmission,
} from './slash-gateway.js';

// 【補足】vi.hoisted は、vi.mock のファクトリ（ファイル先頭へ巻き上げられて import より先に実行される）から
// 参照できるよう、変数の初期化も一緒に先頭へ巻き上げる仕組み。
//  - logSlashCommandSpy: テレメトリ送信（logSlashCommand）の呼び出し記録
//  - loadInteractiveCommandsMock: コマンド一覧の再読み込み（レジストリ再構築）の差し替え
const { logSlashCommandSpy, loadInteractiveCommandsMock } = vi.hoisted(() => ({
  logSlashCommandSpy: vi.fn(),
  loadInteractiveCommandsMock: vi.fn(),
}));

// 【補足】コマンド一覧の読み込みを丸ごとモック化し、テストごとに返すコマンド配列を制御できるようにする。
vi.mock('./slash-dispatch.js', () => ({
  loadInteractiveCommands: (...args: unknown[]) =>
    loadInteractiveCommandsMock(...args),
}));

// 【補足】core パッケージは本物を使いつつ（importOriginal）、テレメトリ関数 logSlashCommand だけを差し替える部分モック。
// 実際にテレメトリが送信されるのを防ぎつつ、何が送られたかを検証するため。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    logSlashCommand: (...args: unknown[]) => logSlashCommandSpy(...args),
  };
});

// 【補足】テスト用のスラッシュコマンドを作るヘルパー。名前と必要な項目（action・kind・subCommands など）だけ指定すればよい。
// 既定は組み込み（BUILT_IN）コマンド扱い。
function stub(
  overrides: Partial<SlashCommand> & { name: string },
): SlashCommand {
  return {
    description: `stub ${overrides.name}`,
    kind: CommandKind.BUILT_IN,
    ...overrides,
  };
}

// 【補足】OpenTuiCommandHost（ディスパッチャーが画面・セッション側を操作するためのインターフェース）を実装した偽物の型。
// 本来のメソッドに加えて、テストで検証するための「記録用フィールド」を持つ:
//  items=履歴アイテム / updates=updateItem の記録 / calls=呼ばれた操作名 / sessionNames=セッション名変更 /
//  allowlistAdds=シェル許可リスト追加 / processingFlags=処理中フラグの変化 / shellConfirmations=シェル確認の表示 /
//  actionConfirmations=確認ダイアログの表示回数 / resumedSessions=/resume 先 / branchNames=/branch 名
interface FakeHost extends OpenTuiCommandHost {
  items: HistoryItem[];
  updates: Array<{ id: number; updates: Record<string, unknown> }>;
  calls: string[];
  sessionNames: Array<string | null>;
  allowlistAdds: string[][];
  processingFlags: boolean[];
  shellConfirmations: string[][];
  actionConfirmations: number;
  resumedSessions: string[];
  branchNames: Array<string | undefined>;
}

// 【補足】FakeHost を作る。各メソッドは実処理をせず、呼ばれた事実や引数を配列に記録するだけ。
// シェル確認・アクション確認の「ユーザーの回答」は、後述の setShellResolution / setActionConfirmation で
// テストごとに差し替えられるよう、クロージャ内の変数（shellResolution / actionConfirmation）で保持している。
// 既定では isIdle()=true（待機中）、isStreaming()=false（LLM 応答中でない）。
function createFakeHost(): FakeHost {
  let nextId = 0;
  const items: FakeHost['items'] = [];
  const updates: FakeHost['updates'] = [];
  const calls: string[] = [];
  const sessionNames: Array<string | null> = [];
  const allowlistAdds: string[][] = [];
  const processingFlags: boolean[] = [];
  const shellConfirmations: string[][] = [];
  const resumedSessions: string[] = [];
  const branchNames: Array<string | undefined> = [];
  let shellResolution = {
    outcome: ToolConfirmationOutcome.Cancel,
    approvedCommands: [] as string[],
  };
  let actionConfirmation = false;
  const push = (name: string) => calls.push(name);

  const host: FakeHost = {
    items,
    updates,
    calls,
    sessionNames,
    allowlistAdds,
    processingFlags,
    shellConfirmations,
    actionConfirmations: 0,
    resumedSessions,
    branchNames,
    getHistory: () => items,
    addItem: (item, timestamp) => {
      const id = nextId++;
      items.push({ ...item, id, timestamp } as HistoryItem);
      return id;
    },
    updateItem: (id, updatesArg) => {
      updates.push({ id, updates: updatesArg as never });
    },
    clearItems: () => {
      push('clearItems');
      items.length = 0;
    },
    loadHistory: (history) => {
      items.splice(0, items.length, ...history);
      push('loadHistory');
    },
    resetTranscript: () => push('resetTranscript'),
    refreshStatic: () => push('refreshStatic'),
    clearPendingState: () => push('clearPendingState'),
    cancelBtw: () => push('cancelBtw'),
    btwItem: null,
    setBtwItem: () => push('setBtwItem'),
    btwAbortControllerRef: { current: null },
    pendingItem: null,
    setPendingItem: (item) => {
      host.pendingItem = item;
      push('setPendingItem');
    },
    setDebugMessage: () => push('setDebugMessage'),
    toggleVimEnabled: async () => true,
    setMemoryFileCount: () => push('setMemoryFileCount'),
    reloadCommands: () => {
      push('reloadCommands');
    },
    setSessionName: (name) => {
      sessionNames.push(name);
    },
    isIdle: () => true,
    isStreaming: () => false,
    extensionsUpdateState: new Map(),
    dispatchExtensionStateUpdate: () => push('dispatchExtensionStateUpdate'),
    addConfirmUpdateExtensionRequest: () =>
      push('addConfirmUpdateExtensionRequest'),
    sessionStats: {
      sessionId: 'sess-1',
      sessionStartTime: new Date(),
      metrics: {},
      lastPromptTokenCount: 0,
      promptCount: 0,
    } as unknown as SessionStatsState,
    sessionShellAllowlist: new Set<string>(),
    addSessionShellAllowlist: (commands) => {
      allowlistAdds.push([...commands]);
      for (const cmd of commands) host.sessionShellAllowlist.add(cmd);
    },
    setIsProcessing: (flag) => processingFlags.push(flag),
    presentShellConfirmation: async (commands) => {
      shellConfirmations.push([...commands]);
      return shellResolution;
    },
    presentActionConfirmation: async () => {
      host.actionConfirmations += 1;
      return actionConfirmation;
    },
    handleResume: async (sessionId) => {
      resumedSessions.push(sessionId);
    },
    handleBranch: async (name) => {
      branchNames.push(name);
    },
  };
  // 【補足】回答差し替え用の隠しメソッドを defineProperty で追加する（列挙されないので toEqual 比較などに影響しない）。
  Object.defineProperty(host, '__setShellResolution', {
    value: (resolution: typeof shellResolution) => {
      shellResolution = resolution;
    },
  });
  Object.defineProperty(host, '__setActionConfirmation', {
    value: (confirmed: boolean) => {
      actionConfirmation = confirmed;
    },
  });
  return host;
}

// 【補足】シェルコマンド確認ダイアログでユーザーが選ぶ結果（Cancel / ProceedOnce / ProceedAlways など）を設定する。
// FakeHost の型には隠しメソッドが無いので、`as unknown as {...}` で型を付け替えて呼び出している。
function setShellResolution(
  host: FakeHost,
  resolution: {
    outcome: ToolConfirmationOutcome;
    approvedCommands?: string[];
  },
): void {
  (
    host as unknown as {
      __setShellResolution: (r: typeof resolution) => void;
    }
  ).__setShellResolution(resolution);
}

// 【補足】「本当に実行しますか？」型の確認ダイアログでユーザーが承認するか（true）拒否するか（false）を設定する。
function setActionConfirmation(host: FakeHost, confirmed: boolean): void {
  (
    host as unknown as { __setActionConfirmation: (c: boolean) => void }
  ).__setActionConfirmation(confirmed);
}

// 【補足】ディスパッチャーに渡すサービス群の既定値。config/logger が null でも動くことを前提にしている。
const services = {
  config: null,
  settings: {} as LoadedSettings,
  logger: null,
};

// 【補足】「偽ホストを作る → 必要なら上書き → ディスパッチャーを作って 1 回 handle する」を 1 行で行うヘルパー。
// 戻り値の outcome は OpenTuiDispatchOutcome（{ kind: 'handled' } / { kind: 'submit_prompt', ... } など）か、
// スラッシュコマンドとして扱わなかった場合の false。
async function dispatch(
  input: string,
  commands: SlashCommand[],
  hostOverride?: Partial<FakeHost>,
): Promise<{ outcome: OpenTuiDispatchOutcome | false; host: FakeHost }> {
  const host = createFakeHost();
  Object.assign(host, hostOverride);
  const dispatcher = new OpenTuiSlashDispatcher(host, services, commands);
  return { outcome: await dispatcher.handle(input), host };
}

// 【補足】コマンド実行の「入口」での判定（受け付けるか・何を表示するか・何を拒否するか）を検証する。
describe('guards (ink handleSlashCommand parity)', () => {
  // 【補足】サブスクリプション認証でないとき、/logout や /upgrade は存在しないコマンド扱い（Unknown command）になることを確認。
  // try/finally で dispose() し、ディスパッチャーが登録した購読などを確実に解除している。
  it('removes subscription commands from presentation and dispatch without subscription auth', async () => {
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(host, services, [
      { ...logoutCommand },
      { ...upgradeCommand },
    ]);
    try {
      for (const name of ['logout', 'upgrade']) {
        expect(await dispatcher.handle(`/${name}`)).toEqual({
          kind: 'handled',
        });
        expect(host.items.at(-1)).toMatchObject({
          type: 'error',
          text: `Unknown command: /${name}`,
        });
      }
    } finally {
      dispatcher.dispose();
    }
  });

  // 【補足】認証方式が実行中に切り替わっても、毎回の handle 時点で利用可否が再評価されることを確認する。
  //   1. サブスクリプション認証 + 応答中（isIdle=false）→ /logout は「応答完了まで待って」という警告
  //   2. API キー認証に切り替え → /logout・/upgrade は Unknown
  //   3. 再びサブスクリプション → 使えるようになる。元のコマンド配列は書き換えられていない
  //   4. ユーザー定義（FILE 種別）の同名 /logout や hidden コマンドは、認証方式に関係なく実行できる
  it('refreshes subscription command availability on auth changes and preserves custom and hidden commands', async () => {
    const config = makeFakeConfig({});
    const auth = vi.spyOn(config, 'getAuthType');
    const signedIn = vi
      .spyOn(QwenSubscriptionSession.prototype, 'isSignedIn')
      .mockReturnValue(true);
    const action = vi.fn();
    const custom = stub({ name: 'logout', kind: CommandKind.FILE, action });
    const hidden = stub({ name: 'hidden', hidden: true, action });
    const commands = [{ ...logoutCommand }, { ...upgradeCommand }, hidden];
    vi.spyOn(config, 'getSkillManager').mockReturnValue(
      {} as ReturnType<Config['getSkillManager']>,
    );
    loadInteractiveCommandsMock.mockResolvedValue(commands);
    const host = createFakeHost();
    host.isIdle = () => false;
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      { ...services, config },
      commands,
    );
    try {
      auth.mockReturnValue(AuthType.QWEN_SUBSCRIPTION);
      await dispatcher.handle('/logout');
      expect(host.items.at(-1)).toMatchObject({
        type: 'warning',
        text: 'Wait for the current response to finish before signing out.',
      });
      auth.mockReturnValue(AuthType.USE_OPENAI);
      for (const name of ['logout', 'upgrade']) {
        await dispatcher.handle(`/${name}`);
        expect(host.items.at(-1)).toMatchObject({
          type: 'error',
          text: `Unknown command: /${name}`,
        });
      }
      auth.mockReturnValue(AuthType.QWEN_SUBSCRIPTION);
      await dispatcher.handle('/logout');
      expect(host.items.at(-1)).toMatchObject({ type: 'warning' });
      expect(dispatcher.commands).toEqual(commands);

      auth.mockReturnValue(AuthType.USE_OPENAI);
      dispatcher.setCommands([custom, { ...upgradeCommand }, hidden]);
      await dispatcher.handle('/logout');
      await dispatcher.handle('/hidden');
      expect(action).toHaveBeenCalledTimes(2);
    } finally {
      auth.mockRestore();
      signedIn.mockRestore();
      vi.mocked(config.getSkillManager).mockRestore();
      loadInteractiveCommandsMock.mockReset();
      dispatcher.dispose();
    }
  });

  // 【補足】コマンドの action が await をまたいでも、context.ui.history が常に「最新の履歴」を返すことを確認する。
  // held（手動で解決する Promise）でコマンドを途中で止め、その間に履歴を追加（changed）するかどうかで 2 通り試す。
  // さらに、コマンド自身が追加した結果（own-result）が 1 回だけ追加され、チャット記録の result フェーズに入ることも検証。
  // vi.waitFor は条件を満たすまで繰り返し待つ非同期ヘルパー。
  it.each(['unchanged', 'changed'] as const)(
    'keeps command history current across an await when history is %s',
    async (kind) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let before: readonly HistoryItem[] | undefined;
      let after: readonly HistoryItem[] = [];
      const recordSlashCommand = vi.fn();
      const config = makeFakeConfig({});
      config.getChatRecordingService = () =>
        ({ recordSlashCommand }) as unknown as ReturnType<
          Config['getChatRecordingService']
        >;
      const host = createFakeHost();
      host.addItem({ type: 'info', text: 'before-await' }, 1);
      const command = stub({
        name: 'history-getter',
        action: async (context) => {
          before = context.ui.history;
          await held;
          after = context.ui.history;
          context.ui.addItem({ type: 'info', text: 'own-result' }, 3);
        },
      });
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        { ...services, config },
        [command],
      );
      const pending = dispatcher.handle('/history-getter');
      try {
        await vi.waitFor(() => expect(before).toBeDefined());
        expect(before).toEqual(host.getHistory());
        if (kind === 'changed')
          host.addItem({ type: 'info', text: 'after-await' }, 2);
        const expected = [...host.getHistory()];
        release();
        expect(await pending).toEqual({ kind: 'handled' });
        expect(after).toEqual(expected);
        expect(after.every((item, index) => item === expected[index])).toBe(
          true,
        );
        expect(
          host.items.filter(
            (item) => 'text' in item && item.text === 'own-result',
          ),
        ).toHaveLength(1);
        expect(
          recordSlashCommand.mock.calls.find(
            ([value]) => value.phase === 'result',
          )?.[0].outputHistoryItems,
        ).toEqual([{ type: 'info', text: 'own-result' }]);
      } finally {
        release();
        try {
          await pending;
        } finally {
          dispatcher.dispose();
        }
      }
    },
  );
  it.each([
    ['startup', 'Error'],
    ['startup', 'string'],
    ['command', 'Error'],
    ['command', 'string'],
  ])(
    // 【補足】Mods の起動時（startup）またはコマンド実行時（command）に投げられたエラーメッセージから、
    // ANSI エスケープ・制御文字・双方向テキスト制御文字（‮ など）・OSC 8 ハイパーリンクを除去してから
    // 表示・記録することを確認する。端末表示の乱れや、表示を偽装する攻撃を防ぐためのセキュリティ対策。
    // 改行・タブ・通常の多言語文字（检查配置）は残ること、元の Error オブジェクトのメッセージ自体は変更しないことも確認。
    'sanitizes Mod %s errors thrown as %s before display and recording',
    async (phase, errorType) => {
      const message =
        '\u001b[31mMod failed\u001b[0m\u0007\u0008\u007f\u009f\u202e\n\t检查配置 \u001b]8;;https://example.invalid\u0007details\u001b]8;;\u0007\u2066\u2069';
      const error = errorType === 'Error' ? new Error(message) : message;
      const recordSlashCommand = vi.fn();
      const config = {
        initialize: vi.fn().mockResolvedValue(undefined),
        getChatRecordingService: () => ({ recordSlashCommand }),
      } as unknown as Config;
      const initialize = vi.fn().mockImplementation(async () => {
        if (phase === 'startup') throw error;
      });
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({
          initialize,
        } as unknown as interactiveMods.InteractiveModSession);
      const action = vi.fn().mockRejectedValue(error);
      const host = createFakeHost();
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        { ...services, config },
        [stub({ name: 'test', kind: CommandKind.FILE, action })],
      );
      try {
        expect(await dispatcher.handle('/test')).toEqual({ kind: 'handled' });
        expect(initialize).toHaveBeenCalledOnce();
        expect(action).toHaveBeenCalledTimes(phase === 'startup' ? 0 : 1);
        const expected = {
          type: 'error',
          text: 'Mod failed\n\t检查配置 details',
        };
        expect(host.items).toContainEqual(expect.objectContaining(expected));
        expect(recordSlashCommand).toHaveBeenCalledWith({
          phase: 'result',
          rawCommand: '/test',
          outputHistoryItems: [expected],
        });
        expect(error instanceof Error ? error.message : error).toBe(message);
      } finally {
        dispatcher.dispose();
        owner.mockRestore();
      }
    },
  );

  it.each([
    ['/compress', 'compress', CommandKind.BUILT_IN, false],
    ['/summarize', 'compress', CommandKind.BUILT_IN, false],
    ['/help', 'help', CommandKind.FILE, false],
    ['/exit', 'quit', CommandKind.FILE, false],
    ['/alpha /beta work', 'alpha', CommandKind.SKILL, false],
    ['/help', 'help', CommandKind.BUILT_IN, true],
    ['/exit', 'quit', CommandKind.BUILT_IN, true],
  ])(
    // 【補足】起動（Config 初期化・Mods 起動）に失敗した状態では、復旧用の「本物の組み込み」/help と /quit だけを許可し、
    // それ以外（別名 /summarize、同名のユーザー定義 /help・/exit、スキルの積み重ねなど）は実行せずエラー表示することを確認する。
    // 「名前が help だから許可」ではなく「組み込みコマンドの実体そのものか」で判定していることがポイント。
    // ready: new Promise(() => {}) は永遠に解決しない Promise で、「Mods の起動が終わらない」状態を表す。
    'allows only actual recovery commands after startup failure: %s (%s, %s)',
    async (input, name, kind, recovery) => {
      const error = new Error('Config startup failed');
      const config = {
        initialize: vi.fn().mockRejectedValue(error),
        getGeminiClient: () => undefined,
        getSessionId: () => 'mod-startup-failed',
      } as unknown as Config;
      const failStartup = vi.fn();
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({
          ready: new Promise(() => {}),
          failStartup,
        } as unknown as interactiveMods.InteractiveModSession);
      const action = vi
        .fn()
        .mockResolvedValue({ type: 'submit_prompt', content: 'must not run' });
      const command = recovery
        ? name === 'help'
          ? helpCommand
          : quitCommand
        : stub({
            name,
            kind,
            altNames:
              name === 'compress'
                ? ['summarize']
                : name === 'quit'
                  ? ['exit']
                  : undefined,
            action,
          });
      const host = createFakeHost();
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        { ...services, config },
        [command, stub({ name: 'beta', kind: CommandKind.SKILL, action })],
      );
      try {
        const outcome = await dispatcher.handle(input);
        expect(action).not.toHaveBeenCalled();
        expect(failStartup).toHaveBeenCalledTimes(recovery ? 0 : 1);
        if (recovery) {
          expect(outcome).toMatchObject({
            kind: name === 'help' ? 'open_dialog' : 'quit',
          });
          expect(config.initialize).not.toHaveBeenCalled();
        } else {
          expect(outcome).toEqual({ kind: 'handled' });
          expect(host.items).toContainEqual(
            expect.objectContaining({
              type: 'error',
              text: 'Config startup failed',
            }),
          );
        }
      } finally {
        dispatcher.dispose();
        owner.mockRestore();
      }
    },
  );

  // 【補足】通常の文章や "/usr/bin/ls" のようなパス風の入力はスラッシュコマンドとして扱わず false を返す
  // （呼び出し側はそのまま LLM へのプロンプトとして送る）。"?" 単体は help の別名として扱われることも確認。
  it('returns false for non-slash input and path-like input', async () => {
    const { outcome: plain } = await dispatch('hello world', []);
    expect(plain).toBe(false);
    const { outcome: pathLike } = await dispatch('/usr/bin/ls', []);
    expect(pathLike).toBe(false);
    const { outcome: question } = await dispatch('?', [
      stub({ name: 'help', altNames: ['?'] }),
    ]);
    expect(question).not.toBe(false);
  });

  // 【補足】入力したコマンド文字列を「ユーザー発言」として履歴に表示（エコー）し、sentToModel:false（LLM には送っていない）
  // となることを確認。/btw（応答中に横から質問する機能）だけはエコーしない。
  it('echoes the invocation as a user item, skipped for /btw', async () => {
    const commands = [
      stub({
        name: 'greet',
        action: () => ({
          type: 'message',
          messageType: 'info',
          content: 'hi',
        }),
      }),
      stub({
        name: 'btw',
        action: () => ({
          type: 'message',
          messageType: 'info',
          content: 'side',
        }),
      }),
    ];
    const { host } = await dispatch('/greet', commands);
    expect(host.items[0]).toMatchObject({
      type: 'user',
      text: '/greet',
      sentToModel: false,
    });

    const { host: btwHost } = await dispatch('/btw something', commands);
    expect(btwHost.items.some((item) => item.type === 'user')).toBe(false);
  });

  // 【補足】/help や /settings のように引数なしでダイアログを開くコマンドは、エコーを出さない（画面が散らからないように）ことを確認。
  it('hides the invocation echo for dialog-opening bare roots (ink parity)', async () => {
    const dialogStub = (name: string): SlashCommand =>
      stub({
        name,
        action: () => ({ type: 'message', messageType: 'info', content: name }),
      });
    const commands = ['help', 'settings', 'status', 'stats'].map(dialogStub);
    const { host } = await dispatch('/help', commands);
    expect(host.items.some((item) => item.type === 'user')).toBe(false);
  });

  // 【補足】同じ /status でも、サブコマンド（/status paths）のように実作業をする場合はエコーを残すことを確認。
  it('keeps the invocation echo for work-performing subcommands', async () => {
    const commands = [
      stub({
        name: 'status',
        subCommands: [
          stub({
            name: 'paths',
            action: () => ({
              type: 'message',
              messageType: 'info',
              content: 'paths',
            }),
          }),
        ],
      }),
    ];
    const { host } = await dispatch('/status paths', commands);
    expect(host.items[0]).toMatchObject({
      type: 'user',
      text: '/status paths',
      sentToModel: false,
    });
  });

  // 【補足】/output-style は引数なしならダイアログ（エコー非表示）、引数ありなら即適用（エコー表示）となることを確認。
  it('hides only the bare /output-style invocation', async () => {
    const commands = [
      stub({
        name: 'output-style',
        action: (_context, args) =>
          args
            ? { type: 'message', messageType: 'info', content: args }
            : { type: 'dialog', dialog: 'output-style' },
      }),
    ];

    const { host: bareHost } = await dispatch('/output-style', commands);
    expect(bareHost.items.some((item) => item.type === 'user')).toBe(false);

    const { host: namedHost } = await dispatch(
      '/output-style Concise',
      commands,
    );
    expect(namedHost.items[0]).toMatchObject({
      type: 'user',
      text: '/output-style Concise',
      sentToModel: false,
    });
  });
});

// 【補足】`?btw ...` のような「?」で始まる入力（?-form）は、通常のプロンプトと同様に
// Mods の prompt.submit フック（送信前に内容を検査・書き換え・拒否できる拡張ポイント）を通してから実行される。
// その結果に応じて、実行する（handled）・拒否する（refused: 入力欄に戻す）を正しく判断するかを検証する。
// 主な狙いはセキュリティ: フックが秘密情報を伏せ字にしたり送信を止めたりした結果を、ディスパッチャーが迂回しないこと。
// フックが「別のコマンドに書き換える」ことでフックを悪用されないよう、コマンドの種類が変わる書き換えは拒否される。
describe('prompt.submit for ?-form input', () => {
  // 【補足】?-form のテスト用ヘルパー。
  //  - answer: フックの応答を決める関数。{ text } なら書き換え（context は LLM に渡す追加情報）、{ drop } なら送信拒否
  //  - mods: Mods セッションの状態の上書き（starting=起動中, failed=起動失敗, hearsPrompts=フックが有効, ready=起動完了 Promise）
  //  - commands / typed（貼り付けを含む入力情報）/ started（handle 開始直後に割り込む処理）
  // getInteractiveModSession を spyOn で差し替えて偽の Mods セッションを返し、logger.logMessage で入力履歴の記録を観察する。
  const run = async (
    input: string,
    answer: (
      text: string,
    ) => { text: string; context?: string[] } | { drop: string },
    mods: Record<string, unknown> = {},
    {
      commands = [],
      typed,
      started,
    }: {
      commands?: SlashCommand[];
      typed?: TypedInput;
      started?: (dispatcher: OpenTuiSlashDispatcher) => Promise<void>;
    } = {},
  ) => {
    const submitPrompt = vi.fn(async (text: string) => answer(text));
    const owner = vi
      .spyOn(interactiveMods, 'getInteractiveModSession')
      .mockReturnValue({
        starting: false,
        failed: false,
        hearsPrompts: true,
        ready: Promise.resolve(),
        initialize: vi.fn().mockResolvedValue(undefined),
        failStartup: vi.fn(),
        submitPrompt,
        ...mods,
      } as unknown as interactiveMods.InteractiveModSession);
    const action = vi.fn();
    const logMessage = vi.fn(async () => {});
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      {
        ...services,
        config: makeFakeConfig({}),
        logger: { logMessage } as unknown as NonNullable<
          (typeof services)['logger']
        >,
      },
      [stub({ name: 'btw', action }), ...commands],
    );
    try {
      const pending = dispatcher.handle(input, typed);
      await started?.(dispatcher);
      const outcome = await pending;
      return { outcome, submitPrompt, action, logMessage, host };
    } finally {
      dispatcher.dispose();
      owner.mockRestore();
    }
  };

  // 【補足】フックが drop（送信拒否）を返したら、コマンドを実行せず、入力履歴にも記録せず、
  // 理由をエラー表示して refused（入力欄へ戻す）を返すことを確認。ここでは API キーらしき文字列を含む入力を想定。
  it('refuses ?btw a hook drops: not recorded, not run, back to the composer', async () => {
    const { outcome, submitPrompt, action, logMessage, host } = await run(
      '?btw is this key valid AKIA1',
      () => ({ drop: 'Blocked: the prompt holds a key' }),
    );
    expect(submitPrompt).toHaveBeenCalledExactlyOnceWith(
      '?btw is this key valid AKIA1',
      expect.any(AbortSignal),
    );
    expect(outcome).toEqual({ kind: 'refused' });
    expect(action).not.toHaveBeenCalled();
    expect(logMessage).not.toHaveBeenCalled();
    expect(host.items).toContainEqual(
      expect.objectContaining({
        type: 'error',
        text: 'Blocked: the prompt holds a key',
      }),
    );
  });

  // 【補足】フックが内容を書き換えた（秘密情報を [redacted] に置換）場合、書き換え後の文字列で記録・実行されることを確認。
  it('records and runs the rewrite of ?btw', async () => {
    const { outcome, action, logMessage } = await run(
      '?btw is this key valid AKIA1',
      (text) => ({ text: text.replace('AKIA1', '[redacted]') }),
    );
    expect(outcome).toEqual({ kind: 'handled' });
    expect(logMessage).toHaveBeenCalledWith(
      'user',
      '?btw is this key valid [redacted]',
    );
    expect(action).toHaveBeenCalledWith(
      expect.anything(),
      'is this key valid [redacted]',
    );
  });

  // 【補足】?btw を /clear のような別コマンドに書き換えた場合は拒否する。フック経由で意図しないコマンドが動くのを防ぐ。
  it('refuses a rewrite that leaves ?-form, so it runs no other command', async () => {
    const { outcome, action, logMessage, host } = await run(
      '?btw what is prod',
      () => ({ text: '/clear what is prod' }),
    );
    expect(outcome).toEqual({ kind: 'refused' });
    expect(action).not.toHaveBeenCalled();
    expect(logMessage).not.toHaveBeenCalled();
    expect(host.items).toContainEqual(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('into another command'),
      }),
    );
  });

  // 【補足】同じコマンドでも ?btw → /btw のように形式を変える書き換えも拒否されることを確認。
  it('refuses a rewrite into the slash form of the same command', async () => {
    const { outcome, action, logMessage } = await run(
      '?btw what is prod',
      () => ({ text: '/btw what is prod' }),
    );
    expect(outcome).toEqual({ kind: 'refused' });
    expect(action).not.toHaveBeenCalled();
    expect(logMessage).not.toHaveBeenCalled();
  });

  // 【補足】フックが返した追加コンテキスト（context）が、コマンドの結果として始まる LLM ターン（submit_prompt）に
  // promptContext として引き継がれることを確認。
  it("carries the hooks' context into the turn a ?-form command starts", async () => {
    const audit = vi.fn(async () => ({
      type: 'submit_prompt' as const,
      content: 'audit the repo',
    }));
    const { outcome } = await run(
      '?audit the repo',
      (text) => ({ text, context: ['Use the audit runbook'] }),
      {},
      { commands: [stub({ name: 'audit', action: audit })] },
    );
    expect(audit).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({
      kind: 'submit_prompt',
      promptContext: ['Use the audit runbook'],
    });
  });

  // 【補足】Mods の読み込みに失敗している場合、フックによる検査ができないので安全側に倒して拒否することを確認（fail closed）。
  it('refuses ?-form input sent to Mods that failed to load', async () => {
    const { outcome, submitPrompt, action, host } = await run(
      '?btw question',
      (text) => ({ text }),
      {
        failed: true,
        hearsPrompts: false,
        ready: Promise.reject(new Error('x')),
      },
    );
    expect(outcome).toEqual({ kind: 'refused' });
    expect(submitPrompt).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
    expect(host.items).toContainEqual(
      expect.objectContaining({
        type: 'error',
        text: interactiveMods.MODS_FAILED_TO_INITIALIZE,
      }),
    );
  });

  // 【補足】?btw → ?clear のように、?-form のまま別コマンドへ書き換えるのも拒否されることを確認。
  it('refuses a rewrite that names another ?-form command', async () => {
    const clear = vi.fn();
    const { outcome, action, logMessage, host } = await run(
      '?btw what is prod',
      () => ({ text: '?clear what is prod' }),
      {},
      { commands: [stub({ name: 'clear', action: clear })] },
    );
    expect(outcome).toEqual({ kind: 'refused' });
    expect(action).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(logMessage).not.toHaveBeenCalled();
    expect(host.items).toContainEqual(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('into another command'),
      }),
    );
  });

  // 【補足】未知のコマンド名でも、書き換えでコマンド語が変わった時点で拒否されることを確認（解決前でも判定する）。
  it('refuses a rewrite that changes the command word before commands resolve', async () => {
    const { outcome, host } = await run('?unknownword what is prod', () => ({
      text: '?otherword what is prod',
    }));
    expect(outcome).toEqual({ kind: 'refused' });
    expect(host.items).toContainEqual(
      expect.objectContaining({
        type: 'error',
        text: expect.stringContaining('into another command'),
      }),
    );
  });

  // 【補足】貼り付け（paste）を含む ?-form 入力の扱い。長い貼り付けは入力欄では
  // "[Pasted Content 1200 chars]" のようなプレースホルダーで表示され、送信時に本文へ展開される。
  // framePasteExpansion は、展開した本文をマーカーで囲んだ「枠付き（framed）」テキストを作る関数。
  // 枠で囲むことで、貼り付けた内容がユーザーの指示文と混同されない（プロンプトインジェクション対策）。
  describe('with a paste', () => {
    const placeholder = '[Pasted Content 1200 chars]';
    const body = 'C:\\Users\\me\\.aws\\credentials '.repeat(40).trim();
    const pastes = new Map([[placeholder, body]]);
    const typed = {
      displayText: `?btw why ${placeholder}`,
      pasteExpansions: pastes,
    };
    const framed = framePasteExpansion(typed.displayText, pastes);

    // 【補足】フックには貼り付けを展開した素の本文を渡して検査させ、実行・記録には枠付きのテキストを使うことを確認。
    it('lets the hooks hear the paste expanded and runs the framed text', async () => {
      const { outcome, submitPrompt, logMessage } = await run(
        framed,
        (text) => ({ text }),
        {},
        { typed },
      );
      expect(submitPrompt).toHaveBeenCalledExactlyOnceWith(
        `?btw why ${body}`,
        expect.any(AbortSignal),
      );
      expect(outcome).toEqual({ kind: 'handled' });
      expect(logMessage).toHaveBeenCalledWith('user', framed);
    });

    it('runs the framed text as typed when the hooks pass it on unchanged', async () => {
      // 同じ貼り付けが 2 回ある場合、テキストからプレースホルダーへ畳み直すことはできない。
      // 【補足】それでも、フックが（末尾の改行以外）内容を変えなかったなら、入力されたとおりの枠付きテキストで実行されることを確認。
      // The same paste twice cannot be collapsed again from its text.
      const twice = {
        displayText: `?btw ${placeholder} vs ${placeholder}`,
        pasteExpansions: pastes,
      };
      const framedTwice = framePasteExpansion(twice.displayText, pastes);
      const { outcome, logMessage } = await run(
        framedTwice,
        (text) => ({ text: `${text}\n` }),
        {},
        { typed: twice },
      );
      expect(outcome).toEqual({ kind: 'handled' });
      expect(logMessage).toHaveBeenCalledWith('user', framedTwice);
    });

    // 【補足】フックが貼り付け部分そのものを書き換えた場合は、枠付けし直せず「枠なし」で実行される危険があるため拒否する。
    it('refuses a rewrite that changed the paste, so it never runs unframed', async () => {
      const { outcome, action, logMessage, host } = await run(
        framed,
        (text) => ({ text: text.replace('.aws', '[redacted]') }),
        {},
        { typed },
      );
      expect(outcome).toEqual({ kind: 'refused' });
      expect(action).not.toHaveBeenCalled();
      expect(logMessage).not.toHaveBeenCalled();
      expect(host.items).toContainEqual(
        expect.objectContaining({ type: 'error', text: REWRITE_CHANGED_PASTE }),
      );
    });

    // 【補足】貼り付け部分は変えずに前後の文だけを書き換えた場合は、貼り付けを枠付きのまま保って実行されることを確認。
    it('keeps a paste the rewrite kept whole framed', async () => {
      const { outcome, logMessage } = await run(
        framed,
        (text) => ({ text: text.replace('?btw why', '?btw please explain') }),
        {},
        { typed },
      );
      expect(outcome).toEqual({ kind: 'handled' });
      expect(logMessage).toHaveBeenCalledWith(
        'user',
        framePasteExpansion(`?btw please explain ${placeholder}`, pastes),
      );
    });
  });

  // 【補足】Mods が起動中（starting）の場合、起動完了（ready の解決）まで待ってからフックに渡すことを確認。
  // started コールバックで 10ms 待ってもまだフックが呼ばれていないこと（heard=0）を確かめ、その後起動完了させている。
  // 起動前に送信を通してしまうと、フックの検査をすり抜けることになるため。
  it('waits for Mods that are still loading before the hooks hear it', async () => {
    let load!: () => void;
    const ready = new Promise<void>((resolve) => (load = resolve));
    const mods = { starting: true, hearsPrompts: false, ready };
    let heard = 0;
    const { outcome, submitPrompt, action, host } = await run(
      '?btw is this key valid AKIA1',
      () => {
        heard++;
        return { drop: 'Blocked: the prompt holds a key' };
      },
      mods,
      {
        started: async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          expect(heard).toBe(0);
          Object.assign(
            interactiveMods.getInteractiveModSession(makeFakeConfig({}))!,
            { starting: false, hearsPrompts: true },
          );
          load();
        },
      },
    );
    expect(submitPrompt).toHaveBeenCalledOnce();
    expect(outcome).toEqual({ kind: 'refused' });
    expect(action).not.toHaveBeenCalled();
    expect(host.items).toContainEqual(
      expect.objectContaining({ text: 'Blocked: the prompt holds a key' }),
    );
  });

  // 【補足】Mods の起動待ち中に ESC（dispatcher.cancel()）されたら、フックにもコマンドにも渡さず拒否することを確認。
  it('refuses it on Esc while the Mods are still loading', async () => {
    const { outcome, submitPrompt, action } = await run(
      '?btw question',
      (text) => ({ text }),
      { starting: true, ready: new Promise(() => {}) },
      {
        started: async (dispatcher) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          dispatcher.cancel();
        },
      },
    );
    expect(outcome).toEqual({ kind: 'refused' });
    expect(submitPrompt).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });

  // 【補足】/btw（スラッシュ形式）はこのフック経路を通らず、通常のコマンド実行になることを確認。
  it('leaves slash-form /btw to its own path', async () => {
    const { outcome, submitPrompt, action } = await run(
      '/btw question',
      () => ({ drop: 'never' }),
    );
    expect(outcome).toEqual({ kind: 'handled' });
    expect(submitPrompt).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalled();
  });
});

// 【補足】「入力したコマンドを履歴にエコー表示するか」を決める純粋関数 shouldHideSlashCommandInvocation を検証する。
// 引数は（解決されたコマンド, コマンドパス, 引数文字列）。ダイアログ（ピッカー）を開くだけの呼び出しは隠し、
// 実際に何かを変更する呼び出しは表示する、というのが ink 版と共通のルール。
describe('shouldHideSlashCommandInvocation (slashCommandProcessor parity)', () => {
  const cmd = (name: string, kind = CommandKind.BUILT_IN): SlashCommand =>
    stub({ name, kind });

  // 【補足】引数なしでダイアログを開く組み込みコマンドは隠す。
  it.each([
    'auth',
    'diff',
    'editor',
    'help',
    'settings',
    'status',
    'stats',
    'theme',
  ])('hides bare /%s', (root) => {
    expect(shouldHideSlashCommandInvocation(cmd(root), [root], '')).toBe(true);
  });

  // 【補足】NO_COLOR（色無効化の慣習的な環境変数）が設定されているとテーマダイアログを出さずメッセージで応答するため、
  // エコーを隠さないことを確認。テスト後は finally で環境変数を元に戻す。
  it('keeps /theme visible under NO_COLOR (it prints feedback instead)', () => {
    const prev = process.env['NO_COLOR'];
    process.env['NO_COLOR'] = '1';
    try {
      expect(
        shouldHideSlashCommandInvocation(cmd('theme'), ['theme'], ''),
      ).toBe(false);
    } finally {
      if (prev === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prev;
    }
  });

  // 【補足】--fast などのオプションだけ（モデル名なし）の /model もピッカーを開くだけなので隠す。%j は引数を JSON 形式でタイトルに埋め込む。
  it.each([
    ['effort', ''],
    ['output-style', ''],
    ['statusline', ''],
    ['model', ''],
    ['model', '--fast'],
    ['model', '--vision --global'],
  ])('hides bare /%s %j (picker-only)', (root, args) => {
    expect(shouldHideSlashCommandInvocation(cmd(root), [root], args)).toBe(
      true,
    );
  });

  // 【補足】値を指定して即座に設定を変える呼び出しは表示する。
  it.each([
    ['model', 'qwen-max'],
    ['model', '--fast qwen3-coder-flash'],
    ['effort', 'high'],
    ['output-style', 'Concise'],
    ['statusline', 'show'],
  ])('keeps /%s %j (work-performing)', (root, args) => {
    expect(shouldHideSlashCommandInvocation(cmd(root), [root], args)).toBe(
      false,
    );
  });

  // 【補足】スキル等の非組み込みコマンドや、解決できなかったコマンド（undefined）は名前が同じでも隠さない。
  it('never hides non-builtin commands', () => {
    expect(
      shouldHideSlashCommandInvocation(
        cmd('help', CommandKind.SKILL),
        ['help'],
        '',
      ),
    ).toBe(false);
    expect(shouldHideSlashCommandInvocation(undefined, ['help'], '')).toBe(
      false,
    );
  });
});

// 【補足】LLM が応答中（ストリーミング中）に入力されたコマンドを、今すぐ実行してよいか、
// ターン完了まで後回し（defer: キューに積む）にすべきかを判定する mustDeferDuringStreaming を検証する。
// 応答中に /clear などが走ると、進行中のターンと履歴操作が競合（race）して状態が壊れるため。
describe('mustDeferDuringStreaming (ink AppContainer mid-turn gate)', () => {
  // 【補足】canRunDuringStreaming が付いたコマンドは即実行、それ以外と未知コマンドは後回し、
  // コマンドでない入力・パス風入力・?-form（横からの質問）は後回しにしない、ことを確認。
  it('defers the slash submissions a running turn must not race', () => {
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(host, services, [
      stub({ name: 'help', canRunDuringStreaming: true }),
      stub({ name: 'clear' }),
    ]);
    expect(dispatcher.mustDeferDuringStreaming('/help')).toBe(false);
    expect(dispatcher.mustDeferDuringStreaming('/clear')).toBe(true);
    expect(dispatcher.mustDeferDuringStreaming('/nope')).toBe(true);
    expect(dispatcher.mustDeferDuringStreaming('not a command')).toBe(false);
    expect(dispatcher.mustDeferDuringStreaming('/some/path/to/file')).toBe(
      false,
    );
    expect(dispatcher.mustDeferDuringStreaming('?btw side question')).toBe(
      false,
    );
  });

  it.each(['/quit', '/exit'])(
    // 【補足】本物の組み込み /quit（別名 /exit）を実行すると、終了結果にエコーした履歴アイテムの ID（invocationItemId）が
    // 紐づけられることを確認。終了処理側がどの入力による終了かを識別するのに使う【推測】。
    'retains the real builtin invocation identity for %s',
    async (typed) => {
      const host = createFakeHost();
      const dispatcher = new OpenTuiSlashDispatcher(host, services, [
        { ...quitCommand, source: 'builtin-command' },
      ]);
      const outcome = await dispatcher.handle(typed);
      expect(host.items[0]).toMatchObject({ type: 'user', text: typed });
      expect(outcome).toMatchObject({
        kind: 'quit',
        invocationItemId: host.items[0].id,
      });
    },
  );

  // 【補足】ユーザー定義の quit コマンドが quit 結果を返しても、本物ではないので invocationItemId は付けないことを確認。
  it('does not associate a custom quit result with its invocation echo', async () => {
    const messages: HistoryItem[] = [
      { type: 'user', text: 'custom farewell', id: 99 },
    ];
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(host, services, [
      stub({ name: 'quit', action: () => ({ type: 'quit', messages }) }),
    ]);
    expect(await dispatcher.handle('/quit')).toEqual({
      kind: 'quit',
      messages,
    });
  });

  // 【補足】/quit は応答中でも後回しにせず、すぐ終了できる（応答ストリームも止まる）ことを確認。
  it('never defers quit, so a mid-turn exit stops the responding stream', async () => {
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(host, services, [
      quitCommand,
      stub({ name: 'clear' }),
    ]);
    // The real built-in, reached through its altName as well: the exemption has
    // to come from the command the parser resolved, not the typed token.
    // 本物の組み込みコマンドには別名（altName）経由でも到達する: 例外扱いの判定は、入力された文字列ではなく
    // パーサーが解決したコマンドに基づかなければならない。
    expect(dispatcher.mustDeferDuringStreaming('/quit')).toBe(false);
    expect(dispatcher.mustDeferDuringStreaming('  /exit  ')).toBe(false);
    expect(dispatcher.mustDeferDuringStreaming('/clear')).toBe(true);
    // ゲートを通過したものが「終了」であって、モデルに渡すプロンプトではないことを確認する。
    // What the gate lets through is an exit, not a prompt handed to the model.
    expect(await dispatcher.handle('/exit')).toMatchObject({ kind: 'quit' });
  });
});

// 【補足】コマンドレジストリ（コマンド一覧）の「所有者」の扱いを検証する。
// レジストリはセッション ID と作業ディレクトリ（target dir）に紐づく。読み込み中にセッション切り替えや /cd が起きた場合、
// 古いセッション向けに始まった読み込みの結果が後から届いても、新しい（健全な）レジストリを上書きしてはならない。
describe('command registry owner publication', () => {
  it.each(['session', 'target'] as const)(
    // 【補足】手順:
    //   1. 1 回目の loadCommands は held（未解決の Promise）で止めておく
    //   2. セッション ID または作業ディレクトリを変更し、2 回目の loadCommands で健全なコマンド一覧を読み込む
    //   3. その後 1 回目の古い結果（oldCommands）を解決させる
    //   4. それでもレジストリは健全なままで、古いアクションは一度も呼ばれないことを確認
    // OpenTuiSlashGateway は入力をディスパッチャーへ受け渡す窓口（slash-gateway.ts）。
    'keeps the healthy registry after a held load (%s)',
    async (change) => {
      loadInteractiveCommandsMock.mockReset();
      const config = makeFakeConfig({
        chatRecording: false,
        usageStatisticsEnabled: false,
      });
      let session = config.getSessionId();
      let target = config.getTargetDir();
      const sessionRead = vi
        .spyOn(config, 'getSessionId')
        .mockImplementation(() => session);
      const targetRead = vi
        .spyOn(config, 'getTargetDir')
        .mockImplementation(() => target);
      const oldAction = vi.fn(
        (): SlashCommandActionReturn => ({
          type: 'message',
          messageType: 'info',
          content: 'OLD_REGISTRY_ACTION',
        }),
      );
      const healthyAction = vi.fn(
        (): SlashCommandActionReturn => ({
          type: 'message',
          messageType: 'info',
          content: 'HEALTHY_REGISTRY_ACTION',
        }),
      );
      const oldCommands = [stub({ name: 'registry-owned', action: oldAction })];
      const healthyCommands = [
        stub({ name: 'registry-owned', action: healthyAction }),
      ];
      let releaseOld!: (commands: SlashCommand[]) => void;
      const held = new Promise<SlashCommand[]>((resolve) => {
        releaseOld = resolve;
      });
      const host = createFakeHost();
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        { ...services, config },
        healthyCommands,
      );
      const gateway = new OpenTuiSlashGateway();
      gateway.attach(dispatcher);
      loadInteractiveCommandsMock
        .mockReturnValueOnce(held)
        .mockResolvedValue(healthyCommands);
      const pending = dispatcher.loadCommands().catch(() => undefined);
      try {
        expect(loadInteractiveCommandsMock).toHaveBeenCalledExactlyOnceWith(
          config,
          undefined,
          services.settings,
        );
        if (change === 'session') session = 'healthy-successor-session';
        else target = '/owned/healthy-successor-workspace';
        await dispatcher.loadCommands();
        expect(await gateway.dispatch('/registry-owned')).toEqual({
          kind: 'dispatched',
          outcome: { kind: 'handled' },
        });
        expect(host.items.at(-1)).toMatchObject({
          type: 'info',
          text: 'HEALTHY_REGISTRY_ACTION',
        });
        host.items.length = 0;
        releaseOld(oldCommands);
        await pending;
        expect(await gateway.dispatch('/registry-owned')).toEqual({
          kind: 'dispatched',
          outcome: { kind: 'handled' },
        });
        expect(host.items.at(-1)).toMatchObject({
          type: 'info',
          text: 'HEALTHY_REGISTRY_ACTION',
        });
        expect(dispatcher.commands).toEqual(healthyCommands);
        expect(oldAction).not.toHaveBeenCalled();
        expect(healthyAction).toHaveBeenCalledTimes(2);
      } finally {
        releaseOld(healthyCommands);
        await pending;
        dispatcher.dispose();
        sessionRead.mockRestore();
        targetRead.mockRestore();
      }
    },
  );
});

// 【補足】起動直後の「コマンドが見つからないのでレジストリを再読み込みしてから実行する」自己修復処理でも、
// 所有者（セッション/作業ディレクトリ）が途中で変わった場合に、古い要求が新しいレジストリのコマンドを実行しないことを検証する。
describe('startup registry request ownership', () => {
  it.each(['session', 'target'] as const)(
    // 【補足】古い要求（/workspace-action）は再読み込み待ちの間に所有者が変わったため、
    // 新旧どちらのアクションも実行せずに終わる。その後に新しく入力した要求だけが新しいアクションを実行することを確認。
    // 古い要求で後継のアクションを動かすと、ユーザーが意図していないワークスペースで処理が走ってしまうため。
    'does not execute a successor action for a held old request (%s)',
    async (change) => {
      loadInteractiveCommandsMock.mockReset();
      const config = makeFakeConfig({
        chatRecording: false,
        usageStatisticsEnabled: false,
      });
      let session = config.getSessionId();
      let target = config.getTargetDir();
      const sessionRead = vi
        .spyOn(config, 'getSessionId')
        .mockImplementation(() => session);
      const targetRead = vi
        .spyOn(config, 'getTargetDir')
        .mockImplementation(() => target);
      const skillManagerRead = vi
        .spyOn(config, 'getSkillManager')
        .mockReturnValue(
          {} as NonNullable<ReturnType<Config['getSkillManager']>>,
        );
      const oldAction = vi.fn(
        (): SlashCommandActionReturn => ({
          type: 'message',
          messageType: 'info',
          content: 'OLD_SELFHEAL_ACTION',
        }),
      );
      const successorAction = vi.fn(
        (): SlashCommandActionReturn => ({
          type: 'message',
          messageType: 'info',
          content: 'HEALTHY_SUCCESSOR_ACTION',
        }),
      );
      const oldCommands = [
        stub({ name: 'workspace-action', action: oldAction }),
      ];
      const healthyCommands = [
        stub({ name: 'workspace-action', action: successorAction }),
      ];
      let releaseOld!: (commands: SlashCommand[]) => void;
      const held = new Promise<SlashCommand[]>((resolve) => {
        releaseOld = resolve;
      });
      loadInteractiveCommandsMock
        .mockReturnValueOnce(held)
        .mockResolvedValue(healthyCommands);
      const host = createFakeHost();
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        { ...services, config },
        [],
      );
      const gateway = new OpenTuiSlashGateway();
      gateway.attach(dispatcher);
      const pending = gateway.dispatch('/workspace-action');
      try {
        await vi.waitFor(() =>
          expect(loadInteractiveCommandsMock).toHaveBeenCalledOnce(),
        );
        expect(gateway.isBusy()).toBe(true);
        if (change === 'session') session = 'healthy-successor-session';
        else target = '/owned/healthy-successor-workspace';
        await dispatcher.loadCommands();
        expect(dispatcher.commands).toEqual(healthyCommands);
        releaseOld(oldCommands);
        expect(await pending).toEqual({
          kind: 'dispatched',
          outcome: { kind: 'handled' },
        });
        expect(gateway.isBusy()).toBe(false);
        const oldCallsBeforeFresh = oldAction.mock.calls.length;
        const successorCallsFromOldRequest = successorAction.mock.calls.length;
        host.items.length = 0;
        expect(await gateway.dispatch('/workspace-action')).toEqual({
          kind: 'dispatched',
          outcome: { kind: 'handled' },
        });
        expect(host.items.at(-1)).toMatchObject({
          type: 'info',
          text: 'HEALTHY_SUCCESSOR_ACTION',
        });
        expect(successorCallsFromOldRequest).toBe(0);
        expect(oldCallsBeforeFresh).toBe(0);
        expect(successorAction).toHaveBeenCalledOnce();
      } finally {
        releaseOld(healthyCommands);
        await pending.catch(() => undefined);
        dispatcher.dispose();
        skillManagerRead.mockRestore();
        sessionRead.mockRestore();
        targetRead.mockRestore();
      }
    },
  );
});

// 【補足】起動直後の短い期間（スキル読み込み前）にコマンドを入力した場合の自己修復を検証する。
// レジストリにまだスキルコマンドが無いため、見つからなければ 1 回だけ再読み込みしてから再解決する。
describe('startup-window registry self-heal', () => {
  beforeEach(() => {
    loadInteractiveCommandsMock.mockReset();
  });

  const skillCommand = (): SlashCommand =>
    stub({
      name: 'qc-helper',
      kind: CommandKind.SKILL,
      action: () => ({
        type: 'message',
        messageType: 'info',
        content: 'expanded',
      }),
    });

  // The startup race attaches the first dispatcher before
  // config.initialize() finishes: the registry has the builtin commands
  // but no skills, so /qc-helper fails to resolve.
  // 起動時の競合: 最初のディスパッチャーは config.initialize() の完了前に接続されるため、
  // レジストリには組み込みコマンドはあるがスキルが無く、/qc-helper が解決できない。
  // 【補足】getSkillManager の戻り値を差し替えることで「スキルマネージャー（初期化完了の目印）がまだ無い/もうある」を表現する。
  const servicesWithSkillManager = (getSkillManager: () => object | null) => ({
    ...services,
    config: {
      getSkillManager,
      getSessionId: () => 'startup-registry-session',
      getTargetDir: () => '/owned/startup-registry-workspace',
    } as unknown as Config,
  });

  // 【補足】未解決のコマンドはすぐ Unknown と表示せず、レジストリを再読み込みして実行できることを確認。
  it('reloads the registry when a command fails to resolve instead of reporting Unknown', async () => {
    loadInteractiveCommandsMock.mockResolvedValue([skillCommand()]);
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      servicesWithSkillManager(() => ({})),
      [stub({ name: 'help' })],
    );

    const outcome = await dispatcher.handle('/qc-helper fix the issue');

    expect(outcome).toEqual({ kind: 'handled' });
    expect(loadInteractiveCommandsMock).toHaveBeenCalledTimes(1);
    expect(host.items.at(-1)).toMatchObject({
      type: 'info',
      text: 'expanded',
    });
  });

  it('a signal aborted before the action race skips the action entirely (R3-5)', async () => {
    // ESC lands while the registry reload is still in flight: by the time
    // the re-parse reaches the action race the signal is already aborted,
    // and a late 'abort' listener never fires — the action's side effects
    // must not run on the cancelled submission.
    // レジストリ再読み込みの途中で ESC が押された場合: 再解析がアクションとの競争（race）に到達した時点で
    // シグナルは既に中断済みで、後から登録した 'abort' リスナーは発火しない。
    // そのため、キャンセルされた送信に対してアクションの副作用を実行してはならない。
    // 【補足】AbortSignal は一度 abort された後にリスナーを登録しても呼ばれないため、事前に signal.aborted を確認する必要がある。
    const action = vi.fn(
      (): SlashCommandActionReturn => ({
        type: 'message',
        messageType: 'info',
        content: 'side effects ran',
      }),
    );
    let resolveLoad: (commands: SlashCommand[]) => void = () => {};
    loadInteractiveCommandsMock.mockReturnValue(
      new Promise<SlashCommand[]>((resolve) => {
        resolveLoad = resolve;
      }),
    );
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      servicesWithSkillManager(() => ({})),
      [stub({ name: 'help' })],
    );

    const pending = dispatcher.handle('/greet world');
    dispatcher.cancel();
    resolveLoad([stub({ name: 'greet', action })]);
    const outcome = await pending;

    expect(outcome).toEqual({ kind: 'handled' });
    expect(action).not.toHaveBeenCalled();
  });

  // 【補足】スキルマネージャーが現れる（＝初期化完了）まで再読み込みを待つことを確認。
  // vi.useFakeTimers で時間を偽装し、advanceTimersByTimeAsync でポーリング待ちを早送りしている。
  it('waits for the skill manager to appear before reloading the registry', async () => {
    loadInteractiveCommandsMock.mockResolvedValue([skillCommand()]);
    const host = createFakeHost();
    let skillManager: object | null = null;
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      servicesWithSkillManager(() => skillManager),
      [],
    );

    vi.useFakeTimers();
    try {
      const pending = dispatcher.handle('/qc-helper wait');
      // While config.initialize() is still in flight, the reload must
      // not run against the incomplete state.
      // config.initialize() がまだ実行中の間は、未完成の状態に対して再読み込みを走らせてはならない。
      await vi.advanceTimersByTimeAsync(1_000);
      expect(loadInteractiveCommandsMock).not.toHaveBeenCalled();
      skillManager = {};
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toEqual({ kind: 'handled' });
    } finally {
      vi.useRealTimers();
    }
    expect(loadInteractiveCommandsMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】再読み込みはディスパッチャーごとに 1 回だけで、以降は再読み込み後のレジストリを使うことを確認。
  it('retries once per dispatcher and reuses the reloaded registry', async () => {
    loadInteractiveCommandsMock.mockResolvedValue([skillCommand()]);
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      servicesWithSkillManager(() => ({})),
      [],
    );

    expect(await dispatcher.handle('/qc-helper one')).toEqual({
      kind: 'handled',
    });
    // The second dispatch resolves from the reloaded registry: the
    // startup retry is one-shot, so no further loader call happens.
    // 2 回目のディスパッチは再読み込み済みのレジストリから解決される: 起動時のリトライは 1 回限りなので、
    // ローダーがさらに呼ばれることはない。
    expect(await dispatcher.handle('/qc-helper two')).toEqual({
      kind: 'handled',
    });
    expect(loadInteractiveCommandsMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】config が無い（再読み込みできない）場合は、従来どおり Unknown command を表示することを確認。
  it('keeps the Unknown message when there is no config to reload from', async () => {
    const { outcome, host } = await dispatch('/nope', []);
    expect(outcome).toEqual({ kind: 'handled' });
    expect(host.items.at(-1)).toMatchObject({
      type: 'error',
      text: 'Unknown command: /nope',
    });
    expect(loadInteractiveCommandsMock).not.toHaveBeenCalled();
  });
});

// 【補足】コマンドの action が返す SlashCommandActionReturn（type: message / dialog / quit / tool / submit_prompt /
// goal_control / load_history / confirm_action / confirm_shell_commands / stream_messages）を、
// ディスパッチャーがどう処理し、どんな OpenTuiDispatchOutcome（呼び出し側への指示）に変換するかを種別ごとに検証する。
// outcome.kind の意味: handled=ここで処理完了 / open_dialog=ダイアログを開く / submit_prompt=LLM へ送信 /
// schedule_tool=ツールを実行 / quit=終了 / refused=拒否して入力欄へ戻す。
describe('result mapping (all SlashCommandActionReturn kinds)', () => {
  // 【補足】存在しないコマンドは ink 版と同じ文言のエラーを履歴に出し、handled で終わることを確認。
  it('unknown commands produce the ink error message', async () => {
    const { outcome, host } = await dispatch('/nope', []);
    expect(outcome).toEqual({ kind: 'handled' });
    expect(host.items.at(-1)).toMatchObject({
      type: 'error',
      text: 'Unknown command: /nope',
    });
  });

  // 【補足】message 結果は messageType（info / warning / error）に応じた履歴アイテムとして表示されることを確認。
  it('message results become history items by messageType', async () => {
    const commands = [
      stub({
        name: 'warn',
        action: () => ({
          type: 'message',
          messageType: 'warning',
          content: 'careful',
        }),
      }),
    ];
    const { outcome, host } = await dispatch('/warn', commands);
    expect(outcome).toEqual({ kind: 'handled' });
    expect(host.items.at(-1)).toMatchObject({
      type: 'warning',
      text: 'careful',
    });
  });

  // 【補足】本来隠すはずのエコーも、メッセージが出る場合は「何に対するエラーか」が分かるよう表示に戻すことを確認。
  it('reveals the hidden /model invocation when the command emits a message (ink revealHiddenInvocation parity)', async () => {
    const commands = [
      stub({
        name: 'model',
        // Bare `/model` is picker-only (hidden invocation), but the
        // command can still reject its arguments / environment and return
        // a message — the invocation echo must then appear paired with it.
        // 引数なしの `/model` はピッカー専用（エコーを隠す呼び出し）だが、コマンドは引数や環境を理由に
        // 拒否してメッセージを返すことがある — その場合はエコーをメッセージと対にして表示しなければならない。
        action: () => ({
          type: 'message',
          messageType: 'error',
          content: 'bad model id',
        }),
      }),
    ];
    const { outcome, host } = await dispatch('/model', commands);
    expect(outcome).toEqual({ kind: 'handled' });
    expect(host.items).toHaveLength(2);
    expect(host.items[0]).toMatchObject({ type: 'user', text: '/model' });
    expect(host.items[1]).toMatchObject({
      type: 'error',
      text: 'bad model id',
    });
  });

  // 【補足】チャット記録（recordSlashCommand）は 2 回呼ばれる: 1 回目が invocation（入力内容）、2 回目が result（出力アイテム）。
  // message 結果が result フェーズの outputHistoryItems に入ることを確認。セッション再開時に表示を復元するために使われる。
  it('message results are recorded in the chat-recording output phase (ink parity)', async () => {
    const recordSlashCommand = vi.fn();
    const config = {
      getChatRecordingService: () => ({ recordSlashCommand }),
    } as unknown as Config;
    const commands = [
      stub({
        name: 'warn',
        action: () => ({
          type: 'message',
          messageType: 'warning',
          content: 'careful',
        }),
      }),
    ];
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      { ...services, config },
      commands,
    );
    await dispatcher.handle('/warn');
    expect(recordSlashCommand).toHaveBeenCalledTimes(2);
    const resultPhase = recordSlashCommand.mock.calls[1][0];
    expect(resultPhase.phase).toBe('result');
    expect(resultPhase.outputHistoryItems).toEqual([
      { type: 'warning', text: 'careful' },
    ]);
  });

  // 【補足】submit_prompt の refreshContextFilesOnWrite（ターン中にコンテキストファイル（QWEN.md 等）が書かれたら再読込する指示）が、
  // 指定時だけ outcome に引き継がれることを確認。指定されていなければプロパティ自体が存在しない。
  it('submit_prompt outcomes carry refreshContextFilesOnWrite (ink parity)', async () => {
    const commands = [
      stub({
        name: 'memory-add',
        action: () => ({
          type: 'submit_prompt',
          content: 'remember this',
          refreshContextFilesOnWrite: true,
        }),
      }),
      stub({
        name: 'plain',
        action: () => ({
          type: 'submit_prompt',
          content: 'plain prompt',
        }),
      }),
    ];
    const marked = await dispatch('/memory-add remember this', commands);
    expect(marked.outcome).toMatchObject({
      kind: 'submit_prompt',
      refreshContextFilesOnWrite: true,
    });
    const unmarked = await dispatch('/plain', commands);
    expect(unmarked.outcome).toMatchObject({ kind: 'submit_prompt' });
    expect(
      (unmarked.outcome as { refreshContextFilesOnWrite?: boolean })
        .refreshContextFilesOnWrite,
    ).toBeUndefined();
  });

  it.each([
    [true, 'Entered Vim mode. Run /vim again to exit.'],
    [false, 'Exited Vim mode.'],
  ])(
    // 【補足】本物の /vim コマンドで、Vim モードの ON/OFF に応じたメッセージの表示とチャット記録の 2 フェーズが
    // ink 版と同じ内容になることを確認。toHaveBeenNthCalledWith(n, ...) は n 回目の呼び出し引数を検証する。
    'preserves the shared /vim message and recording when enabled is %s',
    async (enabled, message) => {
      const toggleVimEnabled = vi.fn().mockResolvedValue(enabled);
      const recordSlashCommand = vi.fn();
      const config = {
        getChatRecordingService: () => ({ recordSlashCommand }),
      } as unknown as Config;
      const host = createFakeHost();
      host.toggleVimEnabled = toggleVimEnabled;
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        { ...services, config },
        [vimCommand],
      );

      expect(await dispatcher.handle('/vim')).toEqual({ kind: 'handled' });
      expect(toggleVimEnabled).toHaveBeenCalledTimes(1);
      expect(host.items).toHaveLength(2);
      expect(host.items[0]).toMatchObject({ type: 'user', text: '/vim' });
      expect(host.items[1]).toMatchObject({ type: 'info', text: message });
      expect(recordSlashCommand).toHaveBeenCalledTimes(2);
      expect(recordSlashCommand).toHaveBeenNthCalledWith(1, {
        phase: 'invocation',
        rawCommand: '/vim',
        sentToModel: false,
        hiddenInvocation: false,
      });
      expect(recordSlashCommand).toHaveBeenNthCalledWith(2, {
        phase: 'result',
        rawCommand: '/vim',
        outputHistoryItems: [{ type: 'info', text: message }],
      });
    },
  );

  // 【補足】自身は action を持たずサブコマンドだけを持つ親コマンド（/memory）を単独で呼ぶと、
  // 「サブコマンドが必要」という案内とサブコマンド一覧を info で表示することを確認。
  it('parent commands without an action list subcommands (info)', async () => {
    const commands = [
      stub({
        name: 'memory',
        subCommands: [
          stub({ name: 'add', description: 'add memory' }),
          stub({ name: 'show', description: 'show memory' }),
        ],
      }),
    ];
    const { outcome, host } = await dispatch('/memory', commands);
    expect(outcome).toEqual({ kind: 'handled' });
    const item = host.items.at(-1);
    expect(item).toMatchObject({ type: 'info' });
    expect(item?.text).toContain("'/memory' requires a subcommand");
  });

  // 【補足】dialog 結果は commands-registry.ts の routeDialogToOpenTui を通して OpenTUI のダイアログ要求に変換され、
  // open_dialog として返されることを確認（fast-model → model + mode:'fast' のような変換を含む）。
  it('dialog results route through the registry', async () => {
    const commands = [
      stub({
        name: 'theme',
        action: () => ({ type: 'dialog', dialog: 'theme' }),
      }),
      stub({
        name: 'model',
        action: () => ({
          type: 'dialog',
          dialog: 'fast-model',
          persistScope: 'workspace',
        }),
      }),
      stub({
        name: 'arena',
        action: () => ({ type: 'dialog', dialog: 'arena_start' }),
      }),
    ];
    const theme = await dispatch('/theme', commands);
    expect(theme.outcome).toEqual({
      kind: 'open_dialog',
      request: { dialog: 'theme' },
    });
    const model = await dispatch('/model', commands);
    expect(model.outcome).toEqual({
      kind: 'open_dialog',
      request: { dialog: 'model', mode: 'fast', persistScope: 'workspace' },
    });
    const arena = await dispatch('/arena', commands);
    expect(arena.outcome).toEqual({
      kind: 'open_dialog',
      request: { dialog: 'arena', mode: 'start' },
    });
  });

  // 【補足】セッション ID 付きの /resume はダイアログではなくホストの handleResume で直接再開する。
  // 再開処理（セッション切り替え）は途中でキャンセルすると状態が壊れるため、ESC を押しても完了まで
  // 「処理中」（processingFlags が true のまま、isCommitInProgress=true）であり続けることを確認する。
  // resumeGate は手動で解決する Promise で、再開処理が終わらない状態を作るためのもの。
  // matchedSessions 付きの場合は通常どおりダイアログ（候補一覧）を開く。
  it('/resume <id> stays processing after Esc until handleResume settles', async () => {
    const commands = [
      stub({
        name: 'resume',
        action: () => ({ type: 'dialog', dialog: 'resume', sessionId: 's-9' }),
      }),
      stub({
        name: 'resume-picker',
        action: () => ({
          type: 'dialog',
          dialog: 'resume',
          matchedSessions: [],
        }),
      }),
    ];
    let finishResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      finishResume = resolve;
    });
    const host = createFakeHost();
    const handleResume = vi.fn(() => resumeGate);
    host.handleResume = handleResume;
    const dispatcher = new OpenTuiSlashDispatcher(host, services, commands);

    const resume = dispatcher.handle('/resume');
    try {
      await vi.waitFor(() => {
        expect(handleResume).toHaveBeenCalledExactlyOnceWith('s-9');
      });
      dispatcher.cancel();
      expect(host.processingFlags).toEqual([true]);
      expect(dispatcher.isCommitInProgress()).toBe(true);
    } finally {
      finishResume();
      await resume;
    }
    expect(await resume).toEqual({ kind: 'handled' });
    expect(dispatcher.isCommitInProgress()).toBe(false);
    expect(host.processingFlags).toEqual([true, false]);

    const picker = await dispatch('/resume-picker', commands);
    expect(picker.outcome).toEqual({
      kind: 'open_dialog',
      request: { dialog: 'resume', matchedSessions: [] },
    });
  });

  it('/branch stays processing after Esc until handleBranch settles', async () => {
    // Gate is held closed. If dispatch properly awaits handleBranch, its promise
    // stays pending. If dispatch uses void, it resolves immediately.
    // ゲートは閉じたまま保持する。dispatch が handleBranch を正しく await していれば、その Promise は
    // 保留（pending）のままになる。もし void で投げっぱなしにしていれば、すぐに解決してしまう。
    // 【補足】/branch も /resume と同様、ESC で中断できないコミット処理として扱われることを確認する。
    let resolveHandleBranch!: () => void;
    const handleBranchGate = new Promise<void>((res) => {
      resolveHandleBranch = res;
    });
    const branchNames: Array<string | undefined> = [];
    const host = createFakeHost();
    const handleBranch = vi.fn(async (name?: string) => {
      await handleBranchGate;
      branchNames.push(name);
    });
    host.handleBranch = handleBranch;

    const commands = [
      stub({
        name: 'branch',
        action: () => ({ type: 'dialog', dialog: 'branch', name: 'wip' }),
      }),
    ];
    const dispatcher = new OpenTuiSlashDispatcher(host, services, commands);

    const handlePromise = dispatcher.handle('/branch');

    try {
      await vi.waitFor(() => expect(handleBranch).toHaveBeenCalledOnce());
      expect(dispatcher.isCommitInProgress()).toBe(true);
      dispatcher.cancel();
      expect(host.processingFlags).toEqual([true]);
    } finally {
      resolveHandleBranch();
    }
    const outcome = await handlePromise;
    expect(outcome).toEqual({ kind: 'handled' });
    expect(dispatcher.isCommitInProgress()).toBe(false);
    expect(host.processingFlags).toEqual([true, false]);
    expect(branchNames).toEqual(['wip']);
  });

  // 【補足】アプリの終了処理が始まった後（isExitInProgress=true）は、/branch のようなコミット処理を開始せず、
  // 以降のコマンドも実行しないことを確認。1 回目のアクション実行中に終了開始を模擬している。
  it('refuses a pending commit and later dispatches once exit starts', async () => {
    const exiting = vi
      .spyOn(exitLifecycle, 'isExitInProgress')
      .mockReturnValue(false);
    try {
      const host = createFakeHost();
      const branch = vi.fn(() => {
        exiting.mockReturnValue(true);
        return { type: 'dialog', dialog: 'branch' } as const;
      });
      const handleBranch = vi.fn(async () => {});
      host.handleBranch = handleBranch;
      const dispatcher = new OpenTuiSlashDispatcher(host, services, [
        stub({ name: 'branch', action: branch }),
      ]);
      await dispatcher.handle('/branch');
      await dispatcher.handle('/branch');
      expect(branch).toHaveBeenCalledOnce();
      expect(handleBranch).not.toHaveBeenCalled();
    } finally {
      exiting.mockRestore();
    }
  });

  // 【補足】quit 結果と tool 結果（コマンドがツール実行を依頼する。例: /setup-github が gh コマンドを実行）は、
  // 加工せずにそのまま outcome（quit / schedule_tool）として呼び出し側へ渡されることを確認。
  it('quit and tool results surface untouched', async () => {
    const commands = [
      stub({
        name: 'quit',
        action: () => ({ type: 'quit', messages: [] }),
      }),
      stub({
        name: 'github',
        action: () => ({
          type: 'tool',
          toolName: 'run_shell_command',
          toolArgs: { command: 'gh auth' },
        }),
      }),
    ];
    const quit = await dispatch('/quit', commands);
    expect(quit.outcome).toEqual({ kind: 'quit', messages: [] });
    const tool = await dispatch('/github', commands);
    expect(tool.outcome).toEqual({
      kind: 'schedule_tool',
      toolName: 'run_shell_command',
      toolArgs: { command: 'gh auth' },
    });
  });

  // 【補足】submit_prompt の内容・一時的なモデル指定（modelOverride）・完了時コールバック（onComplete）が
  // そのまま outcome に含まれることを確認。
  it('submit_prompt passes content, modelOverride and onComplete', async () => {
    const onComplete = async () => {};
    const commands = [
      stub({
        name: 'skill',
        action: () => ({
          type: 'submit_prompt',
          content: [{ text: 'do it' }],
          modelOverride: 'fast-model-x',
          onComplete,
        }),
      }),
    ];
    const { outcome, host } = await dispatch('/skill', commands);
    expect(outcome).toEqual({
      kind: 'submit_prompt',
      content: [{ text: 'do it' }],
      modelOverride: 'fast-model-x',
      onComplete,
    });
    // ink の updateItem と同様に、呼び出しエコーのアイテムを「モデルへ送信済み」に更新する。
    // Invocation item marked as sent to the model, like ink updateItem.
    expect(host.updates).toEqual([{ id: 0, updates: { sentToModel: true } }]);
  });

  // 【補足】/goal（長期目標の設定・状態確認機能）の結果表示ルールを 3 パターンで確認:
  //   1. 待機中に status → 目標の状態カード（goal_state）を表示
  //   2. 応答中にユーザー操作（pause）→ カードは出さない（進行中のターン表示と競合させないため）
  //   3. 目標が未設定 → "No Goal set." を表示
  // `as never` は、stub の型に合わない形のオブジェクトを強制的に渡すためのキャスト。
  it('goal_control renders per the ink idle/cause rules', async () => {
    const snapshotWithGoal = {
      v: 2,
      goal: { objective: 'x' },
      activity: 'idle',
    };
    const statusCommand = stub({
      name: 'goal',
      action: () =>
        ({
          type: 'goal_control',
          operation: { kind: 'status' },
          response: { snapshot: snapshotWithGoal },
        }) as never,
    });
    const { host: statusHost } = await dispatch('/goal', [statusCommand]);
    expect(statusHost.items.at(-1)).toMatchObject({
      type: 'goal_state',
      snapshot: snapshotWithGoal,
    });

    const busyCommand = stub({
      name: 'goal',
      action: () =>
        ({
          type: 'goal_control',
          operation: { kind: 'pause' },
          response: { snapshot: snapshotWithGoal },
          cause: 'user',
        }) as never,
    });
    const { host: busyHost } = await dispatch('/goal', [busyCommand], {
      isIdle: () => false,
    });
    expect(busyHost.items.some((item) => item.type === 'goal_state')).toBe(
      false,
    );

    const noGoalCommand = stub({
      name: 'goal',
      action: () =>
        ({
          type: 'goal_control',
          operation: { kind: 'status' },
          response: { snapshot: { v: 2, goal: null, activity: 'idle' } },
        }) as never,
    });
    const { host: noGoalHost } = await dispatch('/goal', [noGoalCommand]);
    expect(noGoalHost.items.at(-1)).toMatchObject({
      type: 'info',
      text: 'No Goal set.',
    });
  });

  // 【補足】load_history 結果（チェックポイント復元など）では、
  //   1. LLM クライアントの会話履歴を setHistory で置き換え
  //   2. 画面の履歴をクリア
  //   3. 復元した履歴アイテムを追加し直す
  // という順で処理することを確認。
  it('load_history applies client history, clears, then re-adds items', async () => {
    const setHistory = vi.fn();
    const config = {
      getSessionId: () => 'load-history-session',
      getLlmClient: () => ({ setHistory }),
    } as unknown as Config;
    const commands = [
      stub({
        name: 'restore',
        action: () => ({
          type: 'load_history',
          history: [{ type: 'info', text: 'restored' }],
          clientHistory: [{ role: 'user', parts: [{ text: 'hi' }] }],
        }),
      }),
    ];
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      { ...services, config },
      commands,
    );
    const outcome = await dispatcher.handle('/restore');
    expect(outcome).toEqual({ kind: 'handled' });
    expect(setHistory).toHaveBeenCalledWith([
      { role: 'user', parts: [{ text: 'hi' }] },
    ]);
    expect(host.calls).toContain('clearItems');
    expect(host.items.at(-1)).toMatchObject({ type: 'info', text: 'restored' });
  });

  // 【補足】confirm_action 結果（「上書きしてよいか」等の確認要求）の流れを確認:
  //   - 拒否 → "Operation cancelled." を表示して終了
  //   - 承認 → 同じコマンドを context.overwriteConfirmed=true で再実行（再帰呼び出し）
  // 再実行時にエコーが二重に出ないことも確認している。
  it('confirm_action: decline cancels, accept re-runs with overwriteConfirmed', async () => {
    const seenContexts: Array<boolean | undefined> = [];
    let firstRun = true;
    const commands = [
      stub({
        name: 'cd',
        action: (context) => {
          seenContexts.push(context.overwriteConfirmed);
          if (firstRun) {
            firstRun = false;
            return {
              type: 'confirm_action',
              prompt: 'Overwrite?',
              originalInvocation: { raw: '/cd /tmp' },
            };
          }
          return { type: 'message', messageType: 'info', content: 'done' };
        },
      }),
    ];

    const decline = await dispatch('/cd /tmp', commands);
    expect(decline.outcome).toEqual({ kind: 'handled' });
    expect(decline.host.actionConfirmations).toBe(1);
    expect(decline.host.items.at(-1)).toMatchObject({
      type: 'info',
      text: 'Operation cancelled.',
    });

    const host = createFakeHost();
    setActionConfirmation(host, true);
    firstRun = true;
    seenContexts.length = 0;
    const dispatcher = new OpenTuiSlashDispatcher(host, services, commands);
    const outcome = await dispatcher.handle('/cd /tmp');
    expect(outcome).toEqual({ kind: 'handled' });
    expect(seenContexts).toEqual([undefined, true]);
    // 再帰的な再実行では、呼び出しエコーを重複して出さない。
    // No duplicate invocation echo on the recursive run.
    expect(host.items.filter((item) => item.type === 'user')).toHaveLength(1);
  });

  // 【補足】confirm_shell_commands 結果（コマンドがシェル実行の許可を求める）の 3 通りの回答を確認:
  //   - Cancel: 再実行しない
  //   - ProceedOnce: 再実行時だけ一時的に許可リストに入る（セッションの許可リストは増えない）
  //   - ProceedAlways: セッションの許可リスト（sessionShellAllowlist）に恒久的に追加される
  // 危険なシェルコマンドを無断で実行させないための確認フロー。
  it('confirm_shell_commands honors outcomes and one-time allowlists', async () => {
    const seenAllowlists: Array<ReadonlySet<string>> = [];
    let firstRun = true;
    const commands = [
      stub({
        name: 'cd',
        action: (context) => {
          seenAllowlists.push(new Set(context.session.sessionShellAllowlist));
          if (firstRun) {
            firstRun = false;
            return {
              type: 'confirm_shell_commands',
              commandsToConfirm: ['rm -rf /'],
              originalInvocation: { raw: '/cd' },
            };
          }
          return { type: 'message', messageType: 'info', content: 'ok' };
        },
      }),
    ];

    // キャンセル → 何も再実行されない。
    // Cancel → nothing re-runs.
    const cancel = await dispatch('/cd', commands);
    expect(cancel.outcome).toEqual({ kind: 'handled' });
    expect(cancel.host.shellConfirmations).toEqual([['rm -rf /']]);

    // 今回のみ許可 → 再実行時に、承認されたコマンドが 1 回だけ見える。
    // ProceedOnce → re-run sees the approved commands once.
    const host = createFakeHost();
    setShellResolution(host, {
      outcome: ToolConfirmationOutcome.ProceedOnce,
      approvedCommands: ['rm -rf /'],
    });
    firstRun = true;
    seenAllowlists.length = 0;
    const dispatcher = new OpenTuiSlashDispatcher(host, services, commands);
    await dispatcher.handle('/cd');
    expect(seenAllowlists.map((set) => [...set])).toEqual([[], ['rm -rf /']]);
    expect(host.allowlistAdds).toEqual([]);

    // 常に許可 → セッションの許可リストが恒久的に増える。
    // ProceedAlways → the session allowlist grows persistently.
    const alwaysHost = createFakeHost();
    setShellResolution(alwaysHost, {
      outcome: ToolConfirmationOutcome.ProceedAlways,
      approvedCommands: ['ls'],
    });
    firstRun = true;
    const alwaysDispatcher = new OpenTuiSlashDispatcher(
      alwaysHost,
      services,
      commands,
    );
    await alwaysDispatcher.handle('/cd');
    expect(alwaysHost.allowlistAdds).toEqual([['ls']]);
    expect(alwaysHost.sessionShellAllowlist.has('ls')).toBe(true);
  });

  // 【補足】stream_messages（非対話モード向けにメッセージを逐次出力する結果）は対話 TUI では未対応として、エラー表示することを確認。
  // `(async function* () {})()` は空の非同期ジェネレーター（AsyncIterable）を作る即時実行式。
  it('stream_messages is rejected in interactive mode', async () => {
    const commands = [
      stub({
        name: 'compress',
        action: () => ({
          type: 'stream_messages',
          messages: (async function* () {})(),
        }),
      }),
    ];
    const { outcome, host } = await dispatch('/compress', commands);
    expect(outcome).toEqual({ kind: 'handled' });
    expect(host.items.at(-1)).toMatchObject({
      type: 'error',
      text: 'stream_messages result type is not supported in interactive mode',
    });
  });

  // 【補足】action が例外を投げても TUI を落とさず、例外メッセージをエラーアイテムとして表示することを確認。
  it('thrown actions produce the error text as an item', async () => {
    const commands = [
      stub({
        name: 'boom',
        action: () => {
          throw new Error('kaboom');
        },
      }),
    ];
    const { outcome, host } = await dispatch('/boom', commands);
    expect(outcome).toEqual({ kind: 'handled' });
    expect(host.items.at(-1)).toMatchObject({ type: 'error', text: 'kaboom' });
  });
});

// 【補足】「/alpha /beta 本文」のようにスキルを複数並べて呼んだ場合、各スキルの内容と末尾の本文を
// 1 回の LLM 送信（submit_prompt）にまとめる挙動を検証する（ink 版と同じマージ規則）。
describe('stacked skills (ink merge parity)', () => {
  function skillStub(name: string): SlashCommand {
    return stub({
      name,
      kind: CommandKind.SKILL,
      description: `skill ${name}`,
      action: () => ({
        type: 'submit_prompt',
        content: [{ text: `${name} content ` }],
      }),
    });
  }

  // 【補足】content が [alpha の内容, beta の内容, 末尾の本文] の順で結合され、エコーが「送信済み」に更新されることを確認。
  it('merges multiple skills plus trailing text into one submission', async () => {
    const commands = [skillStub('alpha'), skillStub('beta')];
    const { outcome, host } = await dispatch(
      '/alpha /beta do the thing',
      commands,
    );
    if (outcome === false || outcome.kind !== 'submit_prompt') {
      throw new Error(`expected submit_prompt, got ${String(outcome)}`);
    }
    expect(outcome.content).toEqual([
      { text: 'alpha content ' },
      { text: 'beta content ' },
      { text: 'do the thing' },
    ]);
    expect(host.updates).toEqual([{ id: 0, updates: { sentToModel: true } }]);
  });
});

// 【補足】ESC によるキャンセル、テレメトリ（利用統計の送信）、チャット記録の 3 つを検証する。
// beforeEach でテレメトリのスパイをリセットし、呼び出し回数の検証がテスト間で混ざらないようにしている。
describe('cancellation, telemetry and recording', () => {
  beforeEach(() => {
    logSlashCommandSpy.mockClear();
  });

  it.each([false, true])(
    // 【補足】「durable recall（永続的な入力履歴）」= 上矢印キーで過去の入力を呼び出すための履歴で、Logger がディスクに書く。
    // ディスパッチャーはアクション実行前にこの書き込み（logMessage）を待つ。その待機中も入力の所有権（busy 状態）を保持し、
    //   - cancel=true: 待機中に ESC → 書き込み完了後もアクションは実行しない
    //   - cancel=false: そのまま実行する
    // どちらの場合も、終了後は busy が解除されて次のコマンド（/next）が正常に実行できることを確認する。
    // 本物の Logger/Storage を一時ディレクトリ（fs.mkdtempSync）で動かし、logMessage の 1 回目だけを
    // mockImplementationOnce で「手動で解放するまで止まる」ように差し替えている。テスト後に一時ディレクトリは削除する。
    'owns cancellation while durable recall is pending (cancel=%s)',
    async (cancel) => {
      const { Logger } = await import(
        '@qwen-code/qwen-code-core/core/logger.js'
      );
      const { Storage } = await import(
        '@qwen-code/qwen-code-core/config/storage.js'
      );
      const owned = fs.mkdtempSync(
        path.join(os.tmpdir(), 'slash-cancel-recall-'),
      );
      let finishLogging = () => {};
      const logging = new Promise<void>((resolve) => {
        finishLogging = resolve;
      });
      let enterLogger = () => {};
      const loggerEntered = new Promise<void>((resolve) => {
        enterLogger = resolve;
      });
      try {
        const storage = new Storage(
          path.join(owned, 'project'),
          path.join(owned, 'runtime'),
        );
        const logger = new Logger('deferred-command', storage);
        await logger.initialize();
        const logMessage = logger.logMessage.bind(logger);
        const log = vi
          .spyOn(logger, 'logMessage')
          .mockImplementationOnce(async (...args) => {
            enterLogger();
            await logging;
            return logMessage(...args);
          });
        const heldAction = vi.fn(() => ({
          type: 'message' as const,
          messageType: 'info' as const,
          content: 'held command completed',
        }));
        const nextAction = vi.fn(() => ({
          type: 'message' as const,
          messageType: 'info' as const,
          content: 'next command completed',
        }));
        const config = makeFakeConfig();
        const sessionId = config.getSessionId();
        const host = createFakeHost();
        const gateway = new OpenTuiSlashGateway();
        gateway.attach(
          new OpenTuiSlashDispatcher(host, { ...services, config, logger }, [
            stub({ name: 'held', action: heldAction }),
            stub({ name: 'next', action: nextAction }),
          ]),
        );
        const pending = gateway.dispatch('/held');
        try {
          await loggerEntered;
          expect(gateway.isBusy()).toBe(true);
          expect(heldAction).not.toHaveBeenCalled();
          if (cancel) gateway.cancel();
          finishLogging();
          const settlement = await pending;
          const firstBusy = gateway.isBusy();
          const firstCalls = heldAction.mock.calls.length;
          const firstProducedInfo = host.items.some(
            (item) => item.text === 'held command completed',
          );
          const successor = await gateway.dispatch('/next');
          expect(successor).toEqual({
            kind: 'dispatched',
            outcome: { kind: 'handled' },
          });
          expect(nextAction).toHaveBeenCalledOnce();
          expect(host.items.at(-1)).toMatchObject({
            text: 'next command completed',
          });
          expect(gateway.isBusy()).toBe(false);
          expect(config.getSessionId()).toBe(sessionId);
          expect(log).toHaveBeenCalledTimes(2);
          expect(settlement).toEqual({
            kind: 'dispatched',
            outcome: { kind: 'handled' },
          });
          expect(firstBusy).toBe(false);
          expect(firstCalls).toBe(cancel ? 0 : 1);
          expect(firstProducedInfo).toBe(!cancel);
        } finally {
          finishLogging();
          try {
            await pending;
          } finally {
            log.mockRestore();
          }
        }
      } finally {
        finishLogging();
        fs.rmSync(owned, { recursive: true, force: true });
      }
    },
  );

  it.each(['logger rejection', 'session change'] as const)(
    // 【補足】入力履歴の書き込み待ち中に、
    //   - logger rejection: 書き込みが失敗した
    //   - session change: セッションが切り替わった
    // 場合、古いコマンドのアクションは実行せず、表示・テレメトリも出さず、所有権（busy・処理中フラグ）を確実に解放することを確認する。
    // 書き込み失敗時はエラーが呼び出し元へ伝わる（result.error）。解放されないと以降の入力がすべて受け付けられなくなる。
    // `.then(成功時, 失敗時)` で、成功・失敗どちらも { outcome, error } 形式に正規化してから検証している。
    'releases recall ownership after %s without running the old action',
    async (change) => {
      const { Logger } = await import(
        '@qwen-code/qwen-code-core/core/logger.js'
      );
      const { Storage } = await import(
        '@qwen-code/qwen-code-core/config/storage.js'
      );
      const owned = fs.mkdtempSync(
        path.join(os.tmpdir(), 'slash-recall-owner-'),
      );
      let finishLogging = () => {};
      const logging = new Promise<void>((resolve) => {
        finishLogging = resolve;
      });
      let enterLogger = () => {};
      const loggerEntered = new Promise<void>((resolve) => {
        enterLogger = resolve;
      });
      try {
        const storage = new Storage(
          path.join(owned, 'project'),
          path.join(owned, 'runtime'),
        );
        const logger = new Logger('recall-owner', storage);
        await logger.initialize();
        const failure = new Error('owned recall write failed');
        const logMessage = logger.logMessage.bind(logger);
        const log = vi
          .spyOn(logger, 'logMessage')
          .mockImplementationOnce(async (...args) => {
            enterLogger();
            await logging;
            if (change === 'logger rejection') throw failure;
            return logMessage(...args);
          });
        const oldAction = vi.fn(() => ({
          type: 'message' as const,
          messageType: 'info' as const,
          content: 'old command completed',
        }));
        const nextAction = vi.fn(() => ({
          type: 'message' as const,
          messageType: 'info' as const,
          content: 'successor completed',
        }));
        const config = makeFakeConfig();
        let sessionId = config.getSessionId();
        const session = vi
          .spyOn(config, 'getSessionId')
          .mockImplementation(() => sessionId);
        const host = createFakeHost();
        const gateway = new OpenTuiSlashGateway();
        gateway.attach(
          new OpenTuiSlashDispatcher(host, { ...services, config, logger }, [
            stub({ name: 'old', action: oldAction }),
            stub({ name: 'next', action: nextAction }),
          ]),
        );
        const settlement = gateway.dispatch('/old').then(
          (outcome) => ({ outcome, error: undefined }),
          (error: unknown) => ({ outcome: undefined, error }),
        );
        try {
          await loggerEntered;
          expect(gateway.isBusy()).toBe(true);
          expect(oldAction).not.toHaveBeenCalled();
          if (change === 'session change') sessionId = 'successor-session';
          finishLogging();
          const result = await settlement;
          const firstBusy = gateway.isBusy();
          const firstProcessing = host.processingFlags.at(-1);
          const firstItems = [...host.items];
          const firstTelemetryCalls = logSlashCommandSpy.mock.calls.length;
          const successor = await gateway.dispatch('/next');
          expect(successor).toEqual({
            kind: 'dispatched',
            outcome: { kind: 'handled' },
          });
          expect(nextAction).toHaveBeenCalledOnce();
          expect(host.items.at(-1)).toMatchObject({
            text: 'successor completed',
          });
          expect(gateway.isBusy()).toBe(false);
          expect(host.processingFlags.at(-1)).toBe(false);
          expect(log).toHaveBeenCalledTimes(2);
          expect(oldAction).not.toHaveBeenCalled();
          expect(firstBusy).toBe(false);
          expect(firstProcessing).not.toBe(true);
          expect(firstItems).toEqual([]);
          expect(firstTelemetryCalls).toBe(0);
          if (change === 'logger rejection') {
            expect(result.error).toBe(failure);
            expect(result.outcome).toBeUndefined();
          } else {
            expect(result.error).toBeUndefined();
            expect(result.outcome).toEqual({
              kind: 'dispatched',
              outcome: { kind: 'handled' },
            });
            expect(config.getSessionId()).toBe('successor-session');
          }
        } finally {
          finishLogging();
          try {
            await settlement;
          } finally {
            log.mockRestore();
            session.mockRestore();
          }
        }
      } finally {
        finishLogging();
        fs.rmSync(owned, { recursive: true, force: true });
      }
    },
  );

  it.each(['/clear', '/reset', '/new'])(
    // 【補足】/clear（別名 /reset, /new）は「Mods のセッション終了 → LLM 会話のリセット」という途中で止められない処理を行う。
    // その間は ESC を押しても busy のまま（キャンセル表示も出ない）で、次の入力は拒否（rejected）されることを確認する。
    // 中途半端な状態で次のプロンプトを受け付けると、古い会話に送信されるなどの不整合が起きるため。
    // ending / resetting はそれぞれの処理を手動で完了させるための Promise。
    // `await Promise.resolve()` はマイクロタスクを 1 回進めて、非同期処理の反映を待つ定番の書き方。
    '%s retains input ownership through Mod shutdown and chat reset',
    async (input) => {
      let finishEnd = () => {};
      const ending = new Promise<void>((resolve) => {
        finishEnd = resolve;
      });
      let finishReset = () => {};
      const resetting = new Promise<void>((resolve) => {
        finishReset = resolve;
      });
      const syncSession = vi.fn(() => ending);
      const resetChat = vi.fn(() => resetting);
      const config = makeFakeConfig();
      vi.spyOn(config, 'initialize').mockResolvedValue();
      vi.spyOn(config, 'startNewSession').mockReturnValue('new-session');
      vi.spyOn(config, 'getToolRegistry').mockReturnValue(undefined!);
      vi.spyOn(config, 'getLlmClient').mockReturnValue({
        resetChat,
      } as unknown as ReturnType<Config['getLlmClient']>);
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({
          initialize: vi.fn().mockResolvedValue(undefined),
          syncSession,
          invalidateTools: vi.fn(),
          restoreTools: vi.fn().mockResolvedValue(undefined),
        } as unknown as interactiveMods.InteractiveModSession);
      const host = createFakeHost();
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        { ...services, config },
        [clearCommand],
      );
      const gateway = new OpenTuiSlashGateway();
      gateway.attach(dispatcher);
      const pending = gateway.dispatch(input);
      try {
        await vi.waitFor(() =>
          expect(syncSession).toHaveBeenCalledWith('clear'),
        );
        gateway.cancel();
        await Promise.resolve();
        expect(gateway.isBusy()).toBe(true);
        expect(gateway.isCommitInProgress()).toBe(false);
        expect(host.processingFlags.at(-1)).toBe(true);
        expect(
          host.items.some((item) => item.text === 'Command cancelled.'),
        ).toBe(false);
        expect(await gateway.dispatch('next prompt')).toMatchObject({
          kind: 'rejected',
        });
        expect(host.calls).not.toContain('clearItems');

        finishEnd();
        await vi.waitFor(() => expect(resetChat).toHaveBeenCalledOnce());
        gateway.cancel();
        await Promise.resolve();
        expect(gateway.isBusy()).toBe(true);
        expect(host.processingFlags.at(-1)).toBe(true);
        finishReset();
        await pending;
        expect(gateway.isBusy()).toBe(false);
        expect(host.processingFlags.at(-1)).toBe(false);
        expect(await gateway.dispatch('next prompt')).toEqual({
          kind: 'dispatched',
          outcome: false,
        });
      } finally {
        finishEnd();
        finishReset();
        await pending;
        owner.mockRestore();
      }
    },
  );

  // 【補足】ユーザー定義（FILE 種別）の同名 clear は本物の /clear ではないので、通常どおり ESC でキャンセルできることを確認。
  it('keeps a file command named clear cancellable', async () => {
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(host, services, [
      stub({
        name: 'clear',
        kind: CommandKind.FILE,
        action: () => new Promise(() => {}),
      }),
    ]);
    const pending = dispatcher.handle('/clear');
    dispatcher.cancel();
    await expect(pending).resolves.toEqual({ kind: 'handled' });
    expect(host.processingFlags.at(-1)).toBe(false);
    expect(host.items.some((item) => item.text === 'Command cancelled.')).toBe(
      true,
    );
  });

  // 【補足】/clear が失敗しても所有権を解放してエラー表示し、次のコマンドは通常どおりキャンセル可能であることを確認。
  it('releases a failed clear and lets the next command cancel normally', async () => {
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(host, services, [
      {
        ...clearCommand,
        action: async () => {
          throw new Error('reset failed');
        },
      },
      stub({ name: 'compress', action: () => new Promise(() => {}) }),
    ]);
    const gateway = new OpenTuiSlashGateway();
    gateway.attach(dispatcher);
    await gateway.dispatch('/clear');
    expect(gateway.isBusy()).toBe(false);
    expect(host.items.at(-1)).toMatchObject({
      type: 'error',
      text: 'reset failed',
    });
    const pending = gateway.dispatch('/compress');
    await Promise.resolve();
    gateway.cancel();
    await pending;
    expect(gateway.isBusy()).toBe(false);
    expect(host.processingFlags.at(-1)).toBe(false);
    expect(host.items.at(-1)).toMatchObject({ text: 'Command cancelled.' });
  });

  // 【補足】終わらないアクションを cancel() すると、AbortController による競争でディスパッチャーが待ちを抜け、
  // "Command cancelled." を表示して処理中フラグを false に戻すことを確認。
  it('cancel() aborts the action and reports like ink', async () => {
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(host, services, [
      stub({
        name: 'slow',
        action: () =>
          new Promise(() => {
            // 決して解決しない。キャンセルによって待ちを解除できなければならない。
            // Never resolves; cancellation must unblock.
          }),
      }),
    ]);
    const pending = dispatcher.handle('/slow');
    await new Promise((resolve) => setTimeout(resolve, 10));
    dispatcher.cancel();
    const outcome = await pending;
    expect(outcome).toEqual({ kind: 'handled' });
    expect(host.items.some((item) => item.text === 'Command cancelled.')).toBe(
      true,
    );
    expect(host.processingFlags.at(-1)).toBe(false);
  });

  // 【補足】コマンドの成功・失敗に応じて、テレメトリ logSlashCommand に SUCCESS / ERROR が送られることを確認。
  // mock.calls[i][1] は i 回目の呼び出しの第 2 引数（イベント内容）。
  it('logs SUCCESS/ERROR slash-command telemetry like ink', async () => {
    const config = {
      getChatRecordingService: () => undefined,
    } as unknown as Config;
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      { ...services, config },
      [
        stub({
          name: 'greet',
          action: () => ({
            type: 'message',
            messageType: 'info',
            content: 'hi',
          }),
        }),
        stub({
          name: 'boom',
          action: () => {
            throw new Error('x');
          },
        }),
      ],
    );
    await dispatcher.handle('/greet');
    expect(logSlashCommandSpy).toHaveBeenCalledTimes(1);
    expect(logSlashCommandSpy.mock.calls[0][1]).toMatchObject({
      command: 'greet',
      status: SlashCommandStatus.SUCCESS,
    });

    await dispatcher.handle('/boom');
    expect(logSlashCommandSpy).toHaveBeenCalledTimes(2);
    expect(logSlashCommandSpy.mock.calls[1][1]).toMatchObject({
      command: 'boom',
      status: SlashCommandStatus.ERROR,
    });
  });

  // 【補足】通常のコマンドは invocation と result の 2 フェーズで記録され、action 内で context.ui.addItem した出力も
  // result に含まれることを確認。一方、スキップリスト対象の clear は一切記録しない。
  it('records invocations + output items, honoring the skip list', async () => {
    const recordSlashCommand = vi.fn();
    const config = {
      getChatRecordingService: () => ({ recordSlashCommand }),
    } as unknown as Config;
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      { ...services, config },
      [
        stub({
          name: 'greet',
          action: (context) => {
            context.ui.addItem({ type: 'info', text: 'from action' }, 1);
            return undefined;
          },
        }),
        stub({
          name: 'clear',
          altNames: ['reset', 'new'],
          action: () => ({
            type: 'message',
            messageType: 'info',
            content: 'cleared',
          }),
        }),
      ],
    );

    await dispatcher.handle('/greet');
    expect(recordSlashCommand).toHaveBeenCalledTimes(2);
    expect(recordSlashCommand.mock.calls[0][0]).toEqual({
      phase: 'invocation',
      rawCommand: '/greet',
      sentToModel: false,
      hiddenInvocation: false,
    });
    const resultPhase = recordSlashCommand.mock.calls[1][0];
    expect(resultPhase.phase).toBe('result');
    expect(resultPhase.outputHistoryItems).toEqual([
      { type: 'info', text: 'from action' },
    ]);

    recordSlashCommand.mockClear();
    await dispatcher.handle('/clear');
    expect(recordSlashCommand).not.toHaveBeenCalled();
  });

  // 【補足】エコーを隠したピッカー呼び出し（/settings）は hiddenInvocation:true で記録されることを確認。
  // セッション再開時に、このエコーを表示しないようにするための情報。
  it('records hiddenInvocation=true for bare picker invocations (ink parity)', async () => {
    const recordSlashCommand = vi.fn();
    const config = {
      getChatRecordingService: () => ({ recordSlashCommand }),
    } as unknown as Config;
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      { ...services, config },
      [
        stub({
          name: 'settings',
          action: () => undefined,
        }),
      ],
    );

    await dispatcher.handle('/settings');
    expect(recordSlashCommand).toHaveBeenCalledTimes(2);
    expect(recordSlashCommand.mock.calls[0][0]).toEqual({
      phase: 'invocation',
      rawCommand: '/settings',
      sentToModel: false,
      hiddenInvocation: true,
    });
    // 隠した呼び出しはエコーされていないので、result フェーズには出力が無い。
    // The hidden invocation never echoed, so the result phase has no output.
    expect(recordSlashCommand.mock.calls[1][0].outputHistoryItems).toEqual([]);
  });

  // 【補足】/advisor は記録しないが、その判定は名前ではなく「本物の組み込みコマンドか（同一性）」で行うことを確認。
  // 同名のスキルなどは記録対象のまま。
  it('skips recording for the built-in /advisor by identity (ink parity)', async () => {
    const recordSlashCommand = vi.fn();
    const config = {
      getChatRecordingService: () => ({ recordSlashCommand }),
    } as unknown as Config;
    const host = createFakeHost();
    const advisorAction = (): SlashCommandActionReturn => ({
      type: 'message',
      messageType: 'info',
      content: 'advisor says hi',
    });
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      { ...services, config },
      [
        stub({ name: 'advisor', action: advisorAction }),
        // A user-defined command shadowing the name is NOT the built-in and
        // must still be recorded.
        // 同じ名前を持つユーザー定義コマンドは組み込みではないので、記録されなければならない。
        {
          ...stub({ name: 'advisor', action: advisorAction }),
          kind: CommandKind.SKILL,
        },
      ],
    );

    await dispatcher.handle('/advisor');
    expect(recordSlashCommand).not.toHaveBeenCalled();

    // Re-dispatch through the non-built-in shadow (remove the built-in from
    // the registry by dispatching with only the shadow installed).
    // 同名の非組み込みコマンド経由で再度ディスパッチする（同名コマンドだけを登録したディスパッチャーを使い、
    // レジストリから組み込みを取り除いた状態にする）。
    recordSlashCommand.mockClear();
    const shadowOnly = new OpenTuiSlashDispatcher(
      createFakeHost(),
      { ...services, config },
      [
        {
          ...stub({ name: 'advisor', action: advisorAction }),
          kind: CommandKind.SKILL,
        },
      ],
    );
    await shadowOnly.handle('/advisor');
    expect(recordSlashCommand).toHaveBeenCalled();
  });
});

// 【補足】拡張機能のファイルがディスク上で変わったことを知らせる共有状態 ExtensionRefreshState
// （config/extension-refresh-state.ts）を、ディスパッチャーが購読して通知を表示する仕組みを検証する。
describe('extension refresh subscription (ink processor parity)', () => {
  // 【補足】「変更あり」「再読み込み失敗」それぞれで /reload-plugins を促す info を表示し、
  // dispose() 後は購読が解除されて通知が出なくなる（メモリリーク・二重表示の防止）ことを確認。
  it('subscribes to the shared ExtensionRefreshState and surfaces reload notices', () => {
    const extensionRefreshState = new ExtensionRefreshState();
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      { ...services, extensionRefreshState },
      [],
    );

    extensionRefreshState.markExtensionsChanged();
    expect(
      host.items.some(
        (item) =>
          item.type === 'info' &&
          item.text ===
            'Extensions changed on disk. Run /reload-plugins to apply updates.',
      ),
    ).toBe(true);

    extensionRefreshState.markExtensionsReloadFailed();
    expect(
      host.items.some(
        (item) =>
          item.type === 'info' &&
          item.text ===
            'Extension reload did not complete. Run /reload-plugins to try again.',
      ),
    ).toBe(true);

    dispatcher.dispose();
    extensionRefreshState.resetForTesting();
    const itemsAfterDispose = host.items.length;
    extensionRefreshState.markExtensionsChanged();
    expect(host.items.length).toBe(itemsAfterDispose);
  });

  // 【補足】「ラッチ（latch）」= 一度立つと保持されるフラグ。ディスパッチャー生成前に立った変更通知は、
  // 最初のディスパッチャーで 1 回だけ表示し、作り直された 2 つ目のディスパッチャーでは再表示しないことを確認。
  it('replays a latch set before mount once, not once per dispatcher', () => {
    const extensionRefreshState = new ExtensionRefreshState();
    // ファイル監視は、ディスパッチャーがまだ存在しない起動中にラッチを立てる。
    // The watcher latches during startup, before any dispatcher exists.
    extensionRefreshState.markExtensionsChanged();

    const notice =
      'Extensions changed on disk. Run /reload-plugins to apply updates.';
    const count = (host: ReturnType<typeof createFakeHost>) =>
      host.items.filter((item) => item.text === notice).length;

    // The shell rebuilds the dispatcher whenever its host identity changes,
    // and the latch survives that rebuild — both must not re-announce it.
    // シェルはホストの同一性が変わるたびにディスパッチャーを作り直し、ラッチはその作り直しを越えて残る —
    // それでも両方のディスパッチャーが同じ通知を再度出してはならない。
    const first = createFakeHost();
    new OpenTuiSlashDispatcher(
      first,
      { ...services, extensionRefreshState },
      [],
    ).dispose();
    expect(count(first)).toBe(1);

    const second = createFakeHost();
    new OpenTuiSlashDispatcher(
      second,
      { ...services, extensionRefreshState },
      [],
    ).dispose();
    expect(count(second)).toBe(0);
  });
});

// 【補足】コマンドの action が context.ui.isIdleRef で参照する「待機中かどうか」は、
// ディスパッチ開始前の状態であるべきことを検証する。ディスパッチャーは実行中に setIsProcessing(true) するため、
// 実行中の値を見てしまうと常に「処理中」と判定され、/cd のような「待機中のみ許可」のコマンドが使えなくなる。
describe('isIdleRef parity (command actions see pre-dispatch idle state)', () => {
  // Mirrors the REAL OpenTuiCommandHost (opentui-host.ts): `isIdle()` is
  // computed from the same `processing`/`streaming` flags the setters change,
  // unlike `createFakeHost()`, whose `isIdle` is a constant.
  // 本物の OpenTuiCommandHost（opentui-host.ts）を模している: `isIdle()` は、setter が変更するのと同じ
  // `processing`/`streaming` フラグから計算される（`createFakeHost()` の `isIdle` は定数なので、ここでは不十分）。
  function createProcessingLinkedHost(initiallyIdle: boolean) {
    let processing = !initiallyIdle;
    let streaming = false;
    return {
      isIdle: () => !processing && !streaming,
      isStreaming: () => streaming,
      setIsProcessing: (flag: boolean) => {
        processing = flag;
      },
      setStreaming: (flag: boolean) => {
        streaming = flag;
      },
    };
  }

  // Services for the REAL cdCommand.ts action, so the guard's own error
  // message is verified too.
  // 本物の cdCommand.ts のアクション用のサービス群。ガード自身のエラーメッセージも検証できるようにする。
  // 【補足】relocateWorkingDirectory（作業ディレクトリの移動）はモックにして、実際には移動しない。
  function realCdServices(
    relocateWorkingDirectory: ReturnType<typeof vi.fn>,
    merged: object = {},
  ) {
    return {
      config: {
        getTargetDir: () => os.tmpdir(),
        isRestrictiveSandbox: () => false,
        getBackgroundTaskRegistry: () => ({ getAll: () => [] }),
        relocateWorkingDirectory,
        getLlmClient: () => ({
          addWorkingDirectoryChangedContext: vi
            .fn()
            .mockResolvedValue(undefined),
        }),
      } as unknown as Config,
      settings: { merged } as unknown as LoadedSettings,
      logger: null,
    };
  }

  // 【補足】ディスパッチ前に待機中なら、本物の /cd が作業ディレクトリの移動を実行することを確認。
  it('real /cd relocates the working directory when the host was idle before dispatch', async () => {
    const targetDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-cd-dispatch-'),
    );
    try {
      const relocateWorkingDirectory = vi.fn().mockResolvedValue({});
      const host = createFakeHost();
      Object.assign(host, createProcessingLinkedHost(true));
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        realCdServices(relocateWorkingDirectory),
        [cdCommand],
      );

      const outcome = await dispatcher.handle(`/cd ${targetDir}`);

      expect(outcome).toEqual({ kind: 'handled' });
      expect(relocateWorkingDirectory).toHaveBeenCalled();
    } finally {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  });

  // 【補足】ディスパッチ前に処理中（応答やツール実行中）なら、/cd は拒否されて移動しないことを確認。
  // 実行中に作業ディレクトリが変わると、進行中のツールが別の場所でファイル操作をしてしまう危険があるため。
  it('real /cd is refused and nothing relocates when the host was busy before dispatch', async () => {
    const targetDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-cd-dispatch-'),
    );
    try {
      const relocateWorkingDirectory = vi.fn().mockResolvedValue({});
      const host = createFakeHost();
      Object.assign(host, createProcessingLinkedHost(false));
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        realCdServices(relocateWorkingDirectory),
        [cdCommand],
      );

      const outcome = await dispatcher.handle(`/cd ${targetDir}`);

      expect(outcome).toEqual({ kind: 'handled' });
      expect(relocateWorkingDirectory).not.toHaveBeenCalled();
      expect(host.items.at(-1)).toMatchObject({
        type: 'error',
        text: 'Cannot change directory while a response or tool call is in progress.',
      });
    } finally {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  });

  // Folder trust on, backed by a throwaway trust file, so the real /cd asks
  // before moving into the untrusted target.
  // フォルダー信頼（folder trust）機能を有効にし、使い捨ての信頼設定ファイルで動かす。これにより本物の /cd は
  // 未信頼の移動先へ移る前に確認を求める。
  // 【補足】withUntrustedDir は一時ディレクトリに「untrusted」フォルダを作り、環境変数で信頼設定ファイルの場所を差し替えて
  // run を実行し、最後に環境変数・キャッシュ・一時ディレクトリを元に戻すヘルパー。
  const folderTrustOn = { security: { folderTrust: { enabled: true } } };
  async function withUntrustedDir(
    run: (targetDir: string) => Promise<void>,
  ): Promise<void> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cd-dispatch-'));
    const prev = process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    try {
      const targetDir = path.join(tmpDir, 'untrusted');
      fs.mkdirSync(targetDir);
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = path.join(
        tmpDir,
        'trustedFolders.json',
      );
      resetTrustedFoldersForTesting();
      await run(targetDir);
    } finally {
      if (prev === undefined) {
        delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
      } else {
        process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = prev;
      }
      resetTrustedFoldersForTesting();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 【補足】未信頼フォルダへの /cd は確認ダイアログを 1 回出し、承認されれば実パス（realpath: シンボリックリンク解決後）へ移動することを確認。
  it('real /cd into an untrusted folder relocates once the user accepts the trust prompt', () =>
    withUntrustedDir(async (targetDir) => {
      const relocateWorkingDirectory = vi.fn().mockResolvedValue({});
      const host = createFakeHost();
      Object.assign(host, createProcessingLinkedHost(true));
      setActionConfirmation(host, true);
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        realCdServices(relocateWorkingDirectory, folderTrustOn),
        [cdCommand],
      );

      await dispatcher.handle(`/cd ${targetDir}`);

      const realTargetDir = await fs.promises.realpath(targetDir);
      expect(host.actionConfirmations).toBe(1);
      expect(host.items.at(-1)).toMatchObject({
        type: 'info',
        text: `Moved to ${realTargetDir}.`,
      });
      expect(relocateWorkingDirectory).toHaveBeenCalledWith(
        realTargetDir,
        realTargetDir,
      );
    }));

  // 【補足】確認ダイアログ表示中に LLM の応答が始まった場合、承認後の再実行でも移動は拒否されることを確認。
  // 再実行時点では「ディスパッチ前は待機中」でも、今まさに応答中なので安全側に倒している。
  it('real /cd is refused when a stream starts while the trust prompt is open', () =>
    withUntrustedDir(async (targetDir) => {
      const relocateWorkingDirectory = vi.fn().mockResolvedValue({});
      const host = createFakeHost();
      const linkedHost = createProcessingLinkedHost(true);
      Object.assign(host, linkedHost);
      let prompts = 0;
      host.presentActionConfirmation = async () => {
        prompts += 1;
        linkedHost.setStreaming(true);
        return true;
      };
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        realCdServices(relocateWorkingDirectory, folderTrustOn),
        [cdCommand],
      );

      await dispatcher.handle(`/cd ${targetDir}`);

      expect(prompts).toBe(1);
      expect(relocateWorkingDirectory).not.toHaveBeenCalled();
      expect(host.items.at(-1)).toMatchObject({
        type: 'error',
        text: 'Cannot change directory while a response or tool call is in progress.',
      });
    }));

  // Asks for confirmation on the first pass, then reports what the
  // confirmed re-run sees.
  // 1 回目の実行では確認を求め、確認後の再実行では自分が見た値（isIdleRef）を報告するプローブ用コマンド。
  const confirmingProbe = (
    confirmation: 'confirm_action' | 'confirm_shell_commands',
  ) => {
    let firstRun = true;
    return stub({
      name: 'probe',
      action: (context): SlashCommandActionReturn => {
        if (firstRun) {
          firstRun = false;
          return confirmation === 'confirm_action'
            ? {
                type: 'confirm_action',
                prompt: 'Proceed?',
                originalInvocation: { raw: '/probe' },
              }
            : {
                type: 'confirm_shell_commands',
                commandsToConfirm: ['ls'],
                originalInvocation: { raw: '/probe' },
              };
        }
        return {
          type: 'message',
          messageType: 'info',
          content: `isIdle=${context.ui.isIdleRef.current}`,
        };
      },
    });
  };

  it.each([
    ['confirm_action', true],
    ['confirm_action', false],
    ['confirm_shell_commands', true],
    ['confirm_shell_commands', false],
  ] as const)(
    // 【補足】2 種類の確認フロー × 待機中/処理中の 4 通りで、確認後の再実行でも isIdleRef がディスパッチ前の状態を保つことを確認。
    'the re-run after an accepted %s sees the pre-dispatch idle state (%s)',
    async (confirmation, initiallyIdle) => {
      const host = createFakeHost();
      Object.assign(host, createProcessingLinkedHost(initiallyIdle));
      setActionConfirmation(host, true);
      setShellResolution(host, {
        outcome: ToolConfirmationOutcome.ProceedOnce,
        approvedCommands: ['ls'],
      });
      const dispatcher = new OpenTuiSlashDispatcher(host, services, [
        confirmingProbe(confirmation),
      ]);

      await dispatcher.handle('/probe');

      expect(host.items.at(-1)).toMatchObject({
        type: 'info',
        text: `isIdle=${initiallyIdle}`,
      });
    },
  );

  // 【補足】待機中に /goal pause した場合は、目標状態のカードを表示することを確認。
  it('renders a goal mutation card when the host was idle before dispatch', async () => {
    const snapshot = { v: 2, goal: { objective: 'x' }, activity: 'idle' };
    const pauseCommand = stub({
      name: 'goal',
      action: () =>
        ({
          type: 'goal_control',
          operation: { kind: 'pause' },
          response: { snapshot },
          cause: 'pause',
        }) as never,
    });

    const { host } = await dispatch(
      '/goal pause',
      [pauseCommand],
      createProcessingLinkedHost(true),
    );

    expect(host.items.at(-1)).toMatchObject({
      type: 'goal_state',
      snapshot,
      cause: 'pause',
    });
  });

  // 【補足】アクション実行中に LLM の応答が始まった場合は、カードの表示を見送る（応答表示と混ざらないように）ことを確認。
  it('defers the goal mutation card when a turn starts streaming during the action', async () => {
    const snapshot = { v: 2, goal: { objective: 'x' }, activity: 'idle' };
    const linkedHost = createProcessingLinkedHost(true);
    const pauseCommand = stub({
      name: 'goal',
      action: () => {
        linkedHost.setStreaming(true);
        return {
          type: 'goal_control',
          operation: { kind: 'pause' },
          response: { snapshot },
          cause: 'pause',
        } as never;
      },
    });

    const { host } = await dispatch('/goal pause', [pauseCommand], linkedHost);

    expect(linkedHost.isStreaming()).toBe(true);
    expect(host.items.some((item) => item.type === 'goal_state')).toBe(false);
  });
});

// 【補足】スラッシュコマンド実行に伴う「永続的な入力履歴（durable recall）」と表示履歴の扱いを検証する。
// 上矢印キーで呼び出せる入力履歴に何を残すか、また遅れて届いた履歴復元で新しい状態を上書きしないか、を確認する。
describe('durable slash recall admission', () => {
  // 【補足】load_history で LLM 履歴の設定・表示履歴のクリア・読み込み・トランスクリプト（表示用の再生データ）のリセットが行われることを確認。
  it('load_history applies client history and replaces the canonical replay batch', async () => {
    const setHistory = vi.fn();
    const config = {
      getSessionId: () => 'original',
      getLlmClient: () => ({ setHistory }),
    } as unknown as Config;
    const commands = [
      stub({
        name: 'restore',
        action: () => ({
          type: 'load_history',
          history: [{ type: 'info', text: 'restored' }],
          clientHistory: [{ role: 'user', parts: [{ text: 'hi' }] }],
        }),
      }),
    ];
    const host = createFakeHost();
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      { ...services, config },
      commands,
    );
    const outcome = await dispatcher.handle('/restore');
    expect(outcome).toEqual({ kind: 'handled' });
    expect(setHistory).toHaveBeenCalledWith([
      { role: 'user', parts: [{ text: 'hi' }] },
    ]);
    expect(host.calls).toEqual(
      expect.arrayContaining(['clearItems', 'loadHistory', 'resetTranscript']),
    );
    expect(host.items.at(-1)).toMatchObject({ type: 'info', text: 'restored' });
  });

  it.each(['session', 'same-session-history'] as const)(
    // 【補足】LLM 履歴の設定（setHistory）が遅れている間に、セッションが変わった、または同じセッションで別の履歴が読み込まれた場合、
    // 遅れて完了した古い load_history で画面の履歴を上書きしない（clearItems / resetTranscript を呼ばない）ことを確認。
    'does not publish delayed load_history over %s',
    async (change) => {
      let release!: () => void;
      let sessionId = 'original';
      const setHistory = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const config = {
        getSessionId: () => sessionId,
        getLlmClient: () => ({ setHistory }),
      } as unknown as Config;
      const host = createFakeHost();
      const dispatcher = new OpenTuiSlashDispatcher(
        host,
        { ...services, config },
        [
          stub({
            name: 'restore',
            action: () => ({
              type: 'load_history',
              history: [{ type: 'info', text: 'old' }],
              clientHistory: [],
            }),
          }),
        ],
      );
      const pending = dispatcher.handle('/restore');
      await vi.waitFor(() => expect(setHistory).toHaveBeenCalledOnce());
      if (change === 'session') sessionId = 'new';
      host.loadHistory([{ id: 900, type: 'user', text: 'successor' }]);
      host.calls.length = 0;
      release();
      expect(await pending).toEqual({ kind: 'handled' });
      expect(host.items).toEqual([
        { id: 900, type: 'user', text: 'successor' },
      ]);
      expect(host.calls).not.toContain('clearItems');
      expect(host.calls).not.toContain('resetTranscript');
    },
  );

  it.each(['/quit', '/exit', 'exit', 'quit', ':q', ':q!', ':wq', ':wq!'])(
    // 【補足】/quit や :q（Vim 風）などの終了入力は入力履歴に残さず、直前の「本当のプロンプト」が最新のまま残ることを確認。
    // 次回起動時に上矢印を押して「quit」が出てくるのは不便なため。normalizeQuitSubmission は終了用の各種表記を正規化する関数。
    // 新しい Logger（cold）で読み直して、ディスクに永続化された内容を検証している。
    'keeps the latest real prompt after bare quit token %s',
    async (token) => {
      const { Logger, MessageSenderType } = await import(
        '@qwen-code/qwen-code-core/core/logger.js'
      );
      const { Storage } = await import(
        '@qwen-code/qwen-code-core/config/storage.js'
      );
      const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'quit-recall-'));
      try {
        const storage = new Storage(
          path.join(owned, 'project'),
          path.join(owned, 'runtime'),
        );
        const logger = new Logger('before-quit', storage);
        await logger.initialize();
        await logger.logMessage(MessageSenderType.USER, 'latest real prompt');
        const gateway = new OpenTuiSlashGateway();
        gateway.attach(
          new OpenTuiSlashDispatcher(
            createFakeHost(),
            { ...services, logger },
            [quitCommand],
          ),
        );
        expect(
          await gateway.dispatch(normalizeQuitSubmission(token)),
        ).toMatchObject({
          kind: 'dispatched',
          outcome: { kind: 'quit' },
        });
        const cold = new Logger('after-quit', storage);
        await cold.initialize();
        expect(await cold.getPreviousUserMessages()).toEqual([
          'latest real prompt',
        ]);
      } finally {
        fs.rmSync(owned, { recursive: true, force: true });
      }
    },
  );

  // 【補足】引数付きの /quit や /help・/clear 等の通常コマンドは、前後の空白を除いた正確な文字列で入力履歴に残ることを確認。
  // 履歴の順序は検証対象外なので、sort してから比較している。
  it.each([
    '/quit extra',
    '/exit --help',
    '/ quit',
    '/help',
    '/clear',
    '/reset',
    '/new',
  ])('preserves exact trimmed durable recall for %s', async (query) => {
    const { Logger, MessageSenderType } = await import(
      '@qwen-code/qwen-code-core/core/logger.js'
    );
    const { Storage } = await import(
      '@qwen-code/qwen-code-core/config/storage.js'
    );
    const owned = fs.mkdtempSync(path.join(os.tmpdir(), 'slash-recall-'));
    try {
      const storage = new Storage(
        path.join(owned, 'project'),
        path.join(owned, 'runtime'),
      );
      const logger = new Logger('before-command', storage);
      await logger.initialize();
      await logger.logMessage(MessageSenderType.USER, 'latest real prompt');
      const dispatcher = new OpenTuiSlashDispatcher(
        createFakeHost(),
        { ...services, logger },
        [
          helpCommand,
          quitCommand,
          ...['clear', 'reset', 'new'].map((name) =>
            stub({
              name,
              action: () => ({
                type: 'message',
                messageType: 'info',
                content: 'control',
              }),
            }),
          ),
        ],
      );
      await dispatcher.handle(`  ${query}  `);
      const cold = new Logger('after-command', storage);
      await cold.initialize();
      expect((await cold.getPreviousUserMessages()).sort()).toEqual(
        [query, 'latest real prompt'].sort(),
      );
    } finally {
      fs.rmSync(owned, { recursive: true, force: true });
    }
  });
});
