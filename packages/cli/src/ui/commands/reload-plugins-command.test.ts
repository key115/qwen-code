/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  formatReloadPluginsSummary,
  reloadPluginsCommand,
} from './reload-plugins-command.js';
import type { CommandContext } from './types.js';
import { reloadPluginsRuntime } from '../../config/extension-runtime-reload.js';
import { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import { setLanguageAsync } from '../../i18n/index.js';

// 【補足】このファイルの役割: `/reload-plugins` スラッシュコマンド（reload-plugins-command.ts）の単体テスト。
// このコマンドは拡張機能（extension: コマンド・スキル・エージェント・フック・MCP/LSP サーバー等を束ねた
// プラグイン）を CLI 再起動なしで読み直す。実処理は config/extension-runtime-reload.ts の
// reloadPluginsRuntime()、再読み込みの進行状態は config/extension-refresh-state.ts の
// ExtensionRefreshState が管理する。ここでは次を検証する:
//   - 件数サマリーの文言（ロシア語の複数形変化を含む i18n）
//   - Config 未ロード時のエラー、成功時の状態クリア、失敗時に「要再読込」状態を残すこと
//   - 2 つの再読み込みが重なったとき、古い方の完了で新しい方の「進行中」状態を消さないこと

// 【補足】実際の再読み込み（ファイル走査や MCP サーバー起動）は重いので、固定の件数を返す
// 非同期関数に差し替える。各件数を別々の値にしておくと、サマリー文言のどの位置に
// どの件数が入ったかを取り違えなく確認できる。
vi.mock('../../config/extension-runtime-reload.js', () => ({
  reloadPluginsRuntime: vi.fn(async () => ({
    extensionCount: 1,
    commandCount: 2,
    skillCount: 3,
    agentCount: 4,
    workflowCount: 8,
    hookCount: 5,
    mcpServerCount: 6,
    lspServerCount: 7,
  })),
}));

describe('reloadPluginsCommand', () => {
  let extensionRefreshState: ExtensionRefreshState;

  // 【補足】ExtensionRefreshState は本物ではなく、呼ばれたかだけを記録するスパイの寄せ集めにする。
  // `as unknown as ExtensionRefreshState` は TypeScript の二段キャストで、型が合わない
  // 部分オブジェクトを無理やりその型として扱う（Java の強制キャストに近いが、実行時チェックはない）。
  // afterEach で言語を英語に戻すのは、ロシア語テストの言語設定が他テストへ漏れないようにするため。
  beforeEach(() => {
    vi.clearAllMocks();
    extensionRefreshState = {
      clearExtensionsChanged: vi.fn(),
      markExtensionsReloadFailed: vi.fn(),
      notifyExtensionsReloadStarted: vi.fn(),
    } as unknown as ExtensionRefreshState;
  });

  afterEach(async () => {
    await setLanguageAsync('en');
  });

  // 【補足】ロシア語は数によって名詞の語形が 3 通りに変わる（1/21 → 単数形、2〜4 → 少数形、
  // 0/5〜20/11 → 複数属格）。翻訳が単純な「単数/複数」の 2 択だと誤った語形になるため、
  // 3, 4, 21, 11, 2, 0, 5 といった境界の数を混ぜて検証している。
  it('inflects Russian extension and capability counts in the reload summary', async () => {
    await setLanguageAsync('ru');
    expect(
      formatReloadPluginsSummary({
        extensionCount: 3,
        commandCount: 4,
        skillCount: 21,
        agentCount: 11,
        workflowCount: 2,
        hookCount: 0,
        mcpServerCount: 2,
        lspServerCount: 5,
      }),
    ).toBe(
      '3 расширения · 4 команды · 21 навык · 11 агентов · 2 рабочих процесса · 0 хуков · 2 MCP-сервера расширения · 5 LSP-серверов расширения',
    );
  });

  // 【補足】Config が無いときは何もせずエラーを返すこと。再読み込みを開始したり
  // 「変更あり」フラグを消したりしてしまうと、状態だけが進んで実体が古いままになる。
  it('returns an error when config is missing', async () => {
    const context = {
      services: { config: null, extensionRefreshState },
      ui: { reloadCommands: vi.fn() },
    } as unknown as CommandContext;

    const result = await reloadPluginsCommand.action?.(context, '');

    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Config not loaded.',
    });
    expect(reloadPluginsRuntime).not.toHaveBeenCalled();
    expect(extensionRefreshState.clearExtensionsChanged).not.toHaveBeenCalled();
    expect(
      extensionRefreshState.notifyExtensionsReloadStarted,
    ).not.toHaveBeenCalled();
  });

  // 【補足】正常系: 開始通知 → reloadPluginsRuntime 呼び出し（config と UI のコマンド再読込関数を渡す）
  // → 「拡張機能が変更されたので再読込が必要」という古い状態（stale state）のクリア → 件数サマリー表示、
  // の順に行われることを確認する。
  it('reloads extension runtime and clears stale state', async () => {
    const config = {} as Config;
    const reloadCommands = vi.fn();
    const context = {
      services: { config, extensionRefreshState },
      ui: { reloadCommands },
    } as unknown as CommandContext;

    const result = await reloadPluginsCommand.action?.(context, '');

    expect(
      extensionRefreshState.notifyExtensionsReloadStarted,
    ).toHaveBeenCalledOnce();
    expect(reloadPluginsRuntime).toHaveBeenCalledWith({
      config,
      reloadCommands,
    });
    expect(extensionRefreshState.clearExtensionsChanged).toHaveBeenCalledOnce();
    expect(result).toEqual({
      type: 'message',
      messageType: 'info',
      content:
        'Reloaded extensions: 1 extension · 2 commands · 3 skills · 4 agents · 8 workflows · 5 hooks · 6 extension MCP servers · 7 extension LSP servers',
    });
  });

  // 【補足】失敗時は「要再読込」状態を消さず（clearExtensionsChanged を呼ばない）、
  // markExtensionsReloadFailed で失敗を記録すること。消してしまうとユーザーに
  // 再読込が必要だという案内が出なくなる。
  it('preserves stale state when reload fails', async () => {
    vi.mocked(reloadPluginsRuntime).mockRejectedValueOnce(new Error('boom'));
    const context = {
      services: { config: {} as Config, extensionRefreshState },
      ui: { reloadCommands: vi.fn() },
    } as unknown as CommandContext;

    const result = await reloadPluginsCommand.action?.(context, '');

    expect(
      extensionRefreshState.notifyExtensionsReloadStarted,
    ).toHaveBeenCalledOnce();
    expect(extensionRefreshState.clearExtensionsChanged).not.toHaveBeenCalled();
    expect(
      extensionRefreshState.markExtensionsReloadFailed,
    ).toHaveBeenCalledOnce();
    expect(result).toEqual({
      type: 'message',
      messageType: 'error',
      content: 'Reload failed: boom',
    });
  });

  // 【補足】競合状態（race condition）の回帰テスト。ここだけは本物の ExtensionRefreshState を使う。
  // 手順:
  //   1. reloadPluginsRuntime を「外から resolve を呼ぶまで終わらない Promise」に 2 回分差し替える
  //   2. コマンドを 2 回連続で実行（1 回目 = revision 1、2 回目 = revision 2）
  //   3. 1 回目だけ完了させる → まだ 2 回目が実行中なので isReloadInProgress() は true のまま
  //      （古い revision の完了通知は無視される）
  //   4. 2 回目も完了させる → 進行中フラグが false になり、以後の変更検知も受け付ける
  // `let finishFirst!: () => void;` の `!` は「代入前に使わないことを保証する」明確な代入アサーション。
  it('does not finish a newer shared reload when an earlier command completes', async () => {
    const state = new ExtensionRefreshState();
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const summary = {
      extensionCount: 0,
      commandCount: 0,
      skillCount: 0,
      agentCount: 0,
      workflowCount: 0,
      hookCount: 0,
      mcpServerCount: 0,
      lspServerCount: 0,
    };
    vi.mocked(reloadPluginsRuntime)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishFirst = () => resolve(summary);
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSecond = () => resolve(summary);
          }),
      );
    const context = {
      services: { config: {} as Config, extensionRefreshState: state },
      ui: { reloadCommands: vi.fn() },
    } as unknown as CommandContext;
    const first = reloadPluginsCommand.action!(context, '');
    const second = reloadPluginsCommand.action!(context, '');
    finishFirst();
    await first;
    expect(state.isReloadInProgress()).toBe(true);
    finishSecond();
    await second;
    expect(state.isReloadInProgress()).toBe(false);
    expect(state.markExtensionsChanged('later change')).toBe(true);
  });
});
