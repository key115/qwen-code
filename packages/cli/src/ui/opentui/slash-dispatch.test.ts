/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies OpenTUI interactive command loading: the built-in registry produced
 * by the original loader stack, and the model-invocable provider/executor
 * registration on the config. Command dispatch is covered in
 * `commands-dispatch.test.ts` (the `OpenTuiSlashDispatcher` path).
 *
 * 日本語
 * OpenTUI の対話用コマンド読み込みを検証する。対象は、元の（ink 版と共通の）ローダー群が作る
 * 組み込みコマンドの一覧と、モデル（LLM）から呼び出せるコマンドの provider/executor を
 * config に登録する処理。コマンドの実行（ディスパッチ）は `commands-dispatch.test.ts`
 * （`OpenTuiSlashDispatcher` 経由の経路）でテストしている。
 */

// 【補足】このファイルの役割: slash-dispatch.ts の loadInteractiveCommands() を実際のローダー
// （BuiltinCommandLoader など）込みで動かす結合寄りのテスト。この関数は input-prompt.tsx
// （/ 補完の候補）や commands-dispatch.ts（コマンド実行）から呼ばれるため、ここが壊れると
// /help・/quit などの基本コマンドが使えなくなる。実ローダーを読み込むので各テストに
// 30 秒のタイムアウト（it の第 3 引数 30000）を付けている。

import { describe, it, expect, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { loadInteractiveCommands } from './slash-dispatch.js';
import { HELP_DOCS_URL, formatHelpText } from './help-content.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';

// 【補足】config 無し（null）でも組み込みコマンドが読み込めること、/help の出力が
// ink 版のヘルプダイアログと同じ内容を含むことを確認するテスト群。
describe('original built-in registry', () => {
  // 【補足】config=null は「設定読み込み前・失敗時」でも最低限のコマンドが使えることの保証。
  it('loads built-in commands without a config (BuiltinCommandLoader)', async () => {
    const commands = await loadInteractiveCommands(null);
    const names = commands.map((cmd) => cmd.name);
    expect(names).toContain('help');
    expect(names).toContain('quit');
    expect(names).toContain('clear');
    expect(names).toContain('stats');
    // every interactive command is user-invocable and visible
    // 対話モードのコマンドはすべてユーザーが呼び出せて、かつ非表示（hidden）でないこと。
    // 【補足】loadInteractiveCommands はモードフィルターで隠しコマンドや
    // userInvocable=false のものを除外している。その除外が効いていることの確認。
    for (const cmd of commands) {
      expect(cmd.hidden).toBeFalsy();
      expect(cmd.userInvocable).not.toBe(false);
    }
  }, 30000);

  // 【補足】help-content.ts の formatHelpText() が、読み込んだコマンド一覧から
  // ショートカット説明・組み込みコマンド一覧・ドキュメント URL を含むテキストを作ることを確認。
  it('help output matches the original dialog content', async () => {
    const commands = await loadInteractiveCommands(null);
    const text = formatHelpText(commands);
    expect(text).toContain('Qwen Code');
    expect(text).toContain('Shortcuts');
    expect(text).toContain('↑/↓');
    expect(text).toContain('Browse built-in commands:');
    expect(text).toContain('Built-in Commands');
    expect(text).toContain('/help');
    expect(text).toContain('/quit');
    expect(text).toContain(HELP_DOCS_URL);
  }, 30000);
});

// 【補足】「モデルから呼び出せるコマンド」の登録テスト群。loadInteractiveCommands(config) は
// config.setModelInvocableCommandsProvider/Executor にコールバックを登録し、core 側
// （SkillTool など）が LLM の判断でコマンドを列挙・実行できるようにする。ink 版では
// React の effect でこの登録をしており、OpenTUI でも同じ登録が行われること（parity）を確認する。
describe('model-invocable commands registration (ink loader-effect parity)', () => {
  // 【補足】provider: 呼び出し可能コマンドの {name, description} 一覧を返す関数。
  // executor: コマンド名と引数を受け取り、展開済みプロンプト文字列・エラー・null（対象外）を返す非同期関数。
  type InvocableProvider = () => ReadonlyArray<{
    name: string;
    description: string;
  }>;
  type InvocableExecutor = (
    name: string,
    args?: string,
  ) => Promise<string | { error: string } | null>;

  // Minimal config stub: registration methods are captured while every
  // dynamic loader (skills, file commands, MCP prompts) stays on its empty
  // path, so the provider lists nothing but stays well-formed.
  //
  // 日本語
  // 最小限の config スタブ。登録メソッドに渡された関数は捕捉しつつ、動的なローダー
  // （スキル・ファイルコマンド・MCP プロンプト）はすべて「空」を返す経路に留める。
  // そのため provider は何も列挙しないが、形式としては正しい値を返す。
  // 【補足】getBareMode=true や getMcpServers={} などで外部依存を断ち、getProjectRoot には
  // 存在しないパスを返してファイルコマンドが見つからないようにしている。
  // `as unknown as Config` は、Config の一部メソッドしか持たないオブジェクトを型チェックを
  // 迂回して Config として扱う二段キャスト（テスト用の部分モックでよく使う）。
  function createConfigStub(
    onProvider?: (provider: InvocableProvider) => void,
    onExecutor?: (executor: InvocableExecutor) => void,
  ): Config {
    return {
      initialize: async () => {},
      getGeminiClient: () => undefined,
      getDisabledSlashCommands: () => [],
      setModelInvocableCommandsProvider: (provider: InvocableProvider) =>
        onProvider?.(provider),
      setModelInvocableCommandsExecutor: (executor: InvocableExecutor) =>
        onExecutor?.(executor),
      getBareMode: () => true,
      isWorkflowsEnabled: () => false,
      isManagedMemoryAvailable: () => false,
      getFolderTrust: () => false,
      getFolderTrustFeature: () => false,
      getFileCheckpointingEnabled: () => false,
      isLspEnabled: () => false,
      isCronEnabled: () => false,
      getMcpServers: () => ({}),
      getSkillManager: () => undefined,
      getDisabledSkillNames: () => new Set<string>(),
      getPermissionManager: () => undefined,
      getModel: () => undefined,
      getCliVersion: () => undefined,
      getProjectRoot: () => '/nonexistent-opentui-test-root',
    } as unknown as Config;
  }

  it('registers the provider and executor on the config', async () => {
    const providerSpy = vi.fn();
    const executorSpy = vi.fn();
    const config = createConfigStub(providerSpy, executorSpy);
    await loadInteractiveCommands(config);
    expect(providerSpy).toHaveBeenCalledTimes(1);
    expect(executorSpy).toHaveBeenCalledTimes(1);
  }, 30000);

  // 【補足】起動処理が失敗しても組み込みコマンドは残ることを、2 パターンで確認する
  // （it.each は同じテストを引数違いで繰り返す。%s に 'config' / 'Mod' が入る）。
  //  - 'config': config.initialize() が失敗 → Mod の initialize は呼ばれず（0 回）、Mod は外される。
  //  - 'Mod'   : Mod セッションの initialize() が失敗 → 1 回呼ばれた上で Mod のコマンドは使われない。
  // どちらでも loadCommands（永遠に解決しない Promise）が呼ばれないことを確認し、
  // 失敗した Mod を待ってコマンド読み込み全体がハングしないことを保証する。
  // getInteractiveModSession は vi.spyOn で差し替え、finally で必ず元に戻す。
  it.each(['config', 'Mod'])(
    'keeps built-ins after %s startup fails with the Mods flag enabled',
    async (failure) => {
      const config = createConfigStub();
      const initialize = vi
        .fn()
        .mockRejectedValue(new Error('Mod startup failed'));
      const loadCommands = vi.fn(() => new Promise<never>(() => {}));
      if (failure === 'config') {
        config.initialize = vi
          .fn()
          .mockRejectedValue(new Error('Config startup failed'));
      }
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({
          initialize,
          loadCommands,
        } as unknown as interactiveMods.InteractiveModSession);
      try {
        const commands = await loadInteractiveCommands(config);
        expect(commands.map((command) => command.name)).toEqual(
          expect.arrayContaining(['help', 'quit', 'clear']),
        );
        expect(loadCommands).not.toHaveBeenCalled();
        expect(initialize).toHaveBeenCalledTimes(failure === 'config' ? 0 : 1);
      } finally {
        owner.mockRestore();
      }
    },
  );

  it('provider() returns a {name, description} listing', async () => {
    let provider: InvocableProvider | undefined;
    await loadInteractiveCommands(
      createConfigStub((p) => {
        provider = p;
      }),
    );
    expect(provider).toBeTypeOf('function');
    if (!provider) return;
    // Built-ins are forced modelInvocable:false and the stub keeps every
    // dynamic loader empty, so the listing is empty but well-formed.
    // 組み込みコマンドは強制的に modelInvocable:false で、スタブは動的ローダーをすべて空にしているので、
    // 一覧は空だが正しい形式（配列）になる。
    expect(provider()).toEqual([]);
  }, 30000);

  it('executor() returns null for names the model cannot invoke', async () => {
    let executor: InvocableExecutor | undefined;
    await loadInteractiveCommands(
      createConfigStub(undefined, (e) => {
        executor = e;
      }),
    );
    expect(executor).toBeTypeOf('function');
    if (!executor) return;
    // built-ins are never model-invocable, and unknown names miss entirely
    // 組み込みコマンドはモデルから呼べず、未知の名前はそもそも見つからない。どちらも null を返す。
    // 【補足】LLM が /help のような UI 操作コマンドを勝手に実行できないようにするための安全確認。
    await expect(executor('help')).resolves.toBeNull();
    await expect(executor('definitely-not-a-command')).resolves.toBeNull();
  }, 30000);
});
