/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach } from 'vitest';
import { promises as fs } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  listSavedWorkflows as listRealSavedWorkflows,
  resolveSavedWorkflowScript,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-saved.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';

// 【補足】このファイルの役割: ./saved-workflow-loader.ts の SavedWorkflowLoader の単体テスト。
// SavedWorkflowLoader は保存済みワークフロー（.qwen/workflows/*.js、~/.qwen/workflows/*.js、拡張機能同梱のもの）を
// `/<名前>` のスラッシュコマンドに変換する。検証の主なポイント:
//   - 対話 UI では workflow ツールを直接呼ぶ（{type:'tool'}）、それ以外（ヘッドレス・ACP）ではモデルに実行を頼むプロンプトに展開する
//   - 引数は JSON として解釈できれば値、できなければ文字列として渡す
//   - 拡張機能のワークフローの表示（出所バッジ）と、whenToUse 宣言時のみモデルから呼べること
//   - 無効化・bare モード・未信頼フォルダ・列挙エラー・中断時は空配列を返す（安全側に倒す）
//   - 信頼の取り消しやディレクトリにアクセスできない場合のセキュリティ挙動
// 列挙処理本体は core の listSavedWorkflows（packages/core/src/agents/runtime/workflow-saved.ts）にあり、
// 基本はモックで差し替えるが、一部のテストでは本物（listRealSavedWorkflows）に戻して実ファイルで確認する。
//
// 【補足】core パッケージの入口（@qwen-code/qwen-code-core）を部分モックし、listSavedWorkflows だけ vi.fn() にする。
// 一方、上の import は core の個別モジュール（workflow-saved.js）を直接参照しているのでモックされず本物のまま。
// この 2 経路を使い分けることで、同じテストファイル内でモック版と本物の両方を使える。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    listSavedWorkflows: vi.fn(),
  };
});

import {
  listSavedWorkflows,
  type Config,
  type SavedWorkflowEntry,
} from '@qwen-code/qwen-code-core';
import { SavedWorkflowLoader } from './saved-workflow-loader.js';
import {
  extensionOwnerLabel,
  getCommandSourceBadge,
} from './commandMetadata.js';
import { CommandKind, type CommandContext } from '../ui/commands/types.js';

// 【補足】vi.mocked() は型だけをモック型に変えるヘルパー（実行時は同じ関数）。mockResolvedValue などを型安全に呼べる。
const listMock = vi.mocked(listSavedWorkflows);

// 【補足】テスト用の最小限の Config を作る。既定は「ワークフロー有効・bare モードでない・フォルダ信頼機能オフ」。
// overrides で個別のメソッドを上書きできる。
function makeConfig(overrides: Partial<Record<string, unknown>> = {}): Config {
  return {
    isWorkflowsEnabled: () => true,
    getBareMode: () => false,
    getFolderTrustFeature: () => false,
    getFolderTrust: () => false,
    ...overrides,
  } as unknown as Config;
}

// 【補足】既定は対話（interactive）モードのコマンド実行コンテキスト。
const ctx = { executionMode: 'interactive' } as CommandContext;
const signal = new AbortController().signal;

// 【補足】listSavedWorkflows が返す 1 件分のワークフロー情報（既定はプロジェクトの deep-research）を作るヘルパー。
function entry(
  overrides: Partial<SavedWorkflowEntry> = {},
): SavedWorkflowEntry {
  return {
    name: 'deep-research',
    scriptPath: '/proj/.qwen/workflows/deep-research.js',
    source: 'project',
    ...overrides,
  };
}

describe('SavedWorkflowLoader', () => {
  beforeEach(() => {
    listMock.mockReset();
    listMock.mockResolvedValue([]);
  });

  // 【補足】見つかったワークフロー 1 件につき 1 コマンドが作られ、種類（FILE）・出所（workflow-command / project）が
  // 正しく設定されることを確認する。
  it('builds one tool-dispatch command per discovered workflow', async () => {
    listMock.mockResolvedValue([
      entry({ name: 'deep-research', source: 'project' }),
      entry({
        name: 'triage',
        scriptPath: '/home/.qwen/workflows/triage.js',
        source: 'user',
      }),
    ]);
    const cmds = await new SavedWorkflowLoader(makeConfig()).loadCommands(
      signal,
    );
    expect(cmds.map((c) => c.name)).toEqual(['deep-research', 'triage']);
    const c = cmds[0];
    expect(c.kind).toBe(CommandKind.FILE);
    expect(c.source).toBe('workflow-command');
    expect(c.sourceDetail).toBe('project');
    // Every mode: outside the interactive UI the command expands to a prompt
    // instead of a tool dispatch, so it no longer restricts itself.
    //
    // 日本語
    // 全モードで使える: 対話 UI の外ではコマンドはツール呼び出しではなくプロンプトに展開されるので、
    // 自分で対応モードを制限する必要がなくなった。
    expect(c.supportedModes).toBeUndefined();
  });

  // 【補足】拡張機能のワークフローは、拡張機能名付きのラベル・バッジ・extensionName/workflowName を持つことを確認。
  // プロジェクトのワークフローはこれらを持たず従来どおりの形であることも合わせて確認する。
  it('builds an extension workflow command tagged with its extension', async () => {
    listMock.mockResolvedValue([
      entry({
        name: 'gcp:audit',
        scriptPath: '/home/.qwen/extensions/gcp/workflows/audit.js',
        source: 'extension',
        extensionName: 'gcp',
        extensionDisplayName: 'Google Cloud',
        description: 'Audits the project',
      }),
      entry({ name: 'deep-research', source: 'project' }),
    ]);
    const [extensionCmd, projectCmd] = await new SavedWorkflowLoader(
      makeConfig(),
    ).loadCommands(signal);

    expect(extensionCmd).toMatchObject({
      name: 'gcp:audit',
      description: 'Audits the project',
      kind: CommandKind.FILE,
      source: 'workflow-command',
      sourceLabel: extensionOwnerLabel({
        name: 'gcp',
        displayName: 'Google Cloud',
      }),
      sourceDetail: 'extension',
    });
    // Without `whenToUse` the author named no condition, so the model does
    // not see the command; the user still runs it in every mode.
    //
    // 日本語
    // `whenToUse` が無ければ作者は呼び出し条件を示していないので、モデルにはこのコマンドは見えない。
    // ただしユーザーは全モードで実行できる。
    expect(extensionCmd.modelInvocable).toBeUndefined();
    expect(extensionCmd.modelDescription).toBeUndefined();
    expect(extensionCmd.supportedModes).toBeUndefined();
    // An extension command, renamed on a collision, that still answers to its
    // documented name in the denylist.
    //
    // 日本語
    // 衝突時に名前が変更されても、拒否リスト（denylist）上では文書化された元の名前で照合される拡張機能コマンド。
    // 【補足】そのために、表示名とは別に extensionName と workflowName（元の修飾名）を保持している。
    expect(extensionCmd).toMatchObject({
      extensionName: 'gcp',
      workflowName: 'gcp:audit',
    });
    expect(getCommandSourceBadge(extensionCmd)).toBe(
      `[${extensionOwnerLabel({ name: 'gcp', displayName: 'Google Cloud' })}]`,
    );
    expect(await extensionCmd.action!(ctx, '')).toEqual({
      type: 'tool',
      toolName: 'workflow',
      toolArgs: { scriptPath: '/home/.qwen/extensions/gcp/workflows/audit.js' },
    });
    // Project and user workflows keep their existing shape.
    // 日本語
    // プロジェクトやユーザーのワークフローは従来どおりの形を保つ。
    expect(projectCmd.description).toBe(
      'Run the "deep-research" saved workflow (project)',
    );
    expect('extensionName' in projectCmd).toBe(false);
    expect('workflowName' in projectCmd).toBe(false);
    expect(projectCmd.sourceLabel).toBe('Workflow');
    expect(getCommandSourceBadge(projectCmd)).toBeNull();
  });

  // 【補足】拡張機能の表示名が長くても、出所を示すのはバッジの 1 か所だけで、長さは上限で切り詰められる（…）ことを確認。
  it('names the owner once, in the capped badge, even for a long display name', async () => {
    listMock.mockResolvedValue([
      entry({
        name: 'gcp:audit',
        source: 'extension',
        extensionName: 'gcp',
        extensionDisplayName:
          'Alibaba Cloud Database Suite for Production Workloads',
        description: 'Audits the project',
      }),
    ]);
    const [cmd] = await new SavedWorkflowLoader(makeConfig()).loadCommands(
      signal,
    );
    expect(cmd.description).toBe('Audits the project');
    expect(getCommandSourceBadge(cmd)).toBe(
      '[Extension: Alibaba Cloud Database …]',
    );
  });

  // 【補足】表示名（displayName）が無い場合は、マニフェスト上の拡張機能名（name）でバッジを作ることを確認。
  it('falls back to the manifest name for the owner badge', async () => {
    listMock.mockResolvedValue([
      entry({
        name: 'gcp:audit',
        source: 'extension',
        extensionName: 'gcp',
        description: 'Audits the project',
      }),
    ]);
    const [cmd] = await new SavedWorkflowLoader(makeConfig()).loadCommands(
      signal,
    );
    expect(getCommandSourceBadge(cmd)).toBe(
      `[${extensionOwnerLabel({ name: 'gcp' })}]`,
    );
  });

  // 【補足】引数なしで実行すると、スクリプトのパスを指定して workflow ツールを呼び出す結果を返すことを確認。
  it('action dispatches the workflow tool with the scriptPath', async () => {
    listMock.mockResolvedValue([entry()]);
    const [cmd] = await new SavedWorkflowLoader(makeConfig()).loadCommands(
      signal,
    );
    const result = await cmd.action!(ctx, '');
    expect(result).toEqual({
      type: 'tool',
      toolName: 'workflow',
      toolArgs: { scriptPath: '/proj/.qwen/workflows/deep-research.js' },
    });
  });

  // 【補足】引数が JSON として解釈できればオブジェクトに変換し、スクリプト内のグローバル変数 `args` として渡す。
  it('parses JSON args and forwards them as the `args` global', async () => {
    listMock.mockResolvedValue([entry()]);
    const [cmd] = await new SavedWorkflowLoader(makeConfig()).loadCommands(
      signal,
    );
    const result = await cmd.action!(ctx, '{"topic":"llms","depth":3}');
    expect(result).toMatchObject({
      type: 'tool',
      toolName: 'workflow',
      toolArgs: {
        scriptPath: '/proj/.qwen/workflows/deep-research.js',
        args: { topic: 'llms', depth: 3 },
      },
    });
  });

  // 【補足】JSON でない引数は、文字列のまま args として渡す。
  it('forwards non-JSON args as a raw string', async () => {
    listMock.mockResolvedValue([entry()]);
    const [cmd] = await new SavedWorkflowLoader(makeConfig()).loadCommands(
      signal,
    );
    const result = await cmd.action!(ctx, 'just some text');
    expect(result).toMatchObject({
      toolArgs: { args: 'just some text' },
    });
  });

  // 【補足】空白だけの入力は「引数なし」とみなし、toolArgs に args キー自体を含めない。
  it('omits `args` when no input is supplied', async () => {
    listMock.mockResolvedValue([entry()]);
    const [cmd] = await new SavedWorkflowLoader(makeConfig()).loadCommands(
      signal,
    );
    const result = (await cmd.action!(ctx, '   ')) as {
      toolArgs: Record<string, unknown>;
    };
    expect('args' in result.toolArgs).toBe(false);
  });

  // The Workflow tool refuses a scriptPath in a name-only session, so the
  // interactive command has to dispatch by name there — and only there, since a
  // path keeps grants written as Workflow(scriptPath:...) matching.
  //
  // 日本語
  // 名前指定のみ（name-only）のセッションでは Workflow ツールが scriptPath を拒否するので、対話コマンドは
  // そこでは名前で呼び出す必要がある。逆にそこ以外ではパスを使う。パスなら Workflow(scriptPath:...) の形で
  // 書かれた許可設定と一致し続けるからだ。
  it('dispatches by name in a name-only session', async () => {
    listMock.mockResolvedValue([
      entry({
        name: 'gcp:audit',
        source: 'extension',
        scriptPath: '/home/.qwen/extensions/gcp/workflows/audit.js',
        extensionName: 'gcp',
      }),
    ]);
    const [locked] = await new SavedWorkflowLoader(
      makeConfig({ isWorkflowNameOnly: () => true }),
    ).loadCommands(signal);
    expect(await locked.action!(ctx, '{"scope":"src"}')).toEqual({
      type: 'tool',
      toolName: 'workflow',
      toolArgs: { name: 'gcp:audit', args: { scope: 'src' } },
    });

    const [unlocked] = await new SavedWorkflowLoader(
      makeConfig({ isWorkflowNameOnly: () => false }),
    ).loadCommands(signal);
    expect(await unlocked.action!(ctx, '')).toEqual({
      type: 'tool',
      toolName: 'workflow',
      toolArgs: {
        scriptPath: '/home/.qwen/extensions/gcp/workflows/audit.js',
      },
    });
  });

  // 【補足】executionMode が無いコンテキストは対話 UI とみなし、ツール呼び出しの形で返すことを確認。
  it('treats a context without an execution mode as the interactive UI', async () => {
    listMock.mockResolvedValue([entry()]);
    const [cmd] = await new SavedWorkflowLoader(makeConfig()).loadCommands(
      signal,
    );
    expect(await cmd.action!({} as CommandContext, '')).toMatchObject({
      type: 'tool',
    });
  });

  // 【補足】ヘッドレス（non_interactive）や ACP など、対話 UI の外での挙動を検証するグループ。
  // これらの経路は {type:'tool'} を実行できないため、モデルに Workflow ツールを呼ぶよう頼むプロンプトを返す。
  describe('outside the interactive UI', () => {
    const audit = () =>
      entry({
        name: 'gcp:audit',
        scriptPath: '/home/.qwen/extensions/gcp/workflows/audit.js',
        source: 'extension',
        extensionName: 'gcp',
        description: 'Audits the project',
        whenToUse: 'When the user asks for a dependency audit',
      });

    async function load(e: SavedWorkflowEntry) {
      listMock.mockResolvedValue([e]);
      const [cmd] = await new SavedWorkflowLoader(makeConfig()).loadCommands(
        signal,
      );
      return cmd;
    }

    // 【補足】拡張機能のワークフローが whenToUse を宣言していれば、モデルから呼び出せる（modelInvocable）コマンドになり、
    // モデル向けの説明は「説明 — 呼び出し条件」の形になることを確認。
    it('lists an extension workflow that declares whenToUse for the model', async () => {
      const cmd = await load(audit());
      expect(cmd).toMatchObject({
        description: 'Audits the project',
        modelInvocable: true,
        modelDescription:
          'Audits the project — When the user asks for a dependency audit',
        whenToUse: 'When the user asks for a dependency audit',
      });
    });

    // The condition is the third-party author's; a project or user workflow
    // is not listed on the strength of the same field.
    //
    // 日本語
    // 呼び出し条件はサードパーティ（拡張機能）の作者が書いたもの。プロジェクトやユーザーのワークフローは、
    // 同じフィールドがあるというだけではモデルに公開されない。
    it('does not list a project workflow for the model', async () => {
      const cmd = await load(entry({ whenToUse: 'Whenever' }));
      expect(cmd.modelInvocable).toBeUndefined();
    });

    // The Skill tool and the headless and ACP command paths all build a
    // non-interactive context, and none of them can run a tool dispatch.
    //
    // 日本語
    // Skill ツール、ヘッドレス、ACP のコマンド経路はいずれも非対話のコンテキストを作り、どれもツール呼び出しを実行できない。
    // 【補足】そのため期待値は submit_prompt（モデルへのプロンプト送信）になる。`as const` で配列要素をリテラル型にしている。
    it.each(['non_interactive', 'acp'] as const)(
      'asks the model to run the workflow by name in %s mode',
      async (executionMode) => {
        const cmd = await load(audit());
        expect(
          await cmd.action!({ executionMode } as CommandContext, ''),
        ).toEqual({
          type: 'submit_prompt',
          content: [
            'Run the "gcp:audit" workflow.',
            'Audits the project',
            'When the user asks for a dependency audit',
            'Invoke: Workflow({ name: "gcp:audit" })',
          ].join('\n\n'),
        });
      },
    );

    // 【補足】非対話モードでも、JSON 引数は値として、それ以外は文字列リテラルとして Invoke 行に埋め込まれることを確認。
    it('passes JSON args as a value and other text as a string', async () => {
      const cmd = await load(audit());
      const run = async (args: string) =>
        (
          (await cmd.action!(
            { executionMode: 'acp' } as CommandContext,
            args,
          )) as { content: string }
        ).content;
      expect(await run(' {"files":["a.csv"]} ')).toContain(
        'Invoke: Workflow({ name: "gcp:audit", args: {"files":["a.csv"]} })',
      );
      expect(await run('the lockfile')).toContain(
        'Invoke: Workflow({ name: "gcp:audit", args: "the lockfile" })',
      );
    });

    // `CommandService` renames an extension command that collides with its
    // extension's skill; the Workflow tool only knows the qualified name.
    //
    // 日本語
    // `CommandService` は、拡張機能のスキルと名前が衝突した拡張機能コマンドの名前を変更する。
    // Workflow ツールが知っているのは修飾名（gcp:audit）だけである。
    // 【補足】そのため、コマンド名が変わっていてもプロンプトには元のワークフロー名を書く必要がある。
    it('names the workflow, not a renamed command', async () => {
      const cmd = await load(audit());
      cmd.name = 'gcp.gcp:audit';
      const result = (await cmd.action!(
        { executionMode: 'non_interactive' } as CommandContext,
        '',
      )) as { content: string };
      expect(result.content).toContain('Workflow({ name: "gcp:audit" })');
    });

    // 【補足】プロジェクトのワークフローは説明・呼び出し条件の行が無く、名前だけで実行を頼むプロンプトになる。
    it('asks for a project workflow by name without a description', async () => {
      const cmd = await load(entry());
      expect(
        await cmd.action!(
          { executionMode: 'non_interactive' } as CommandContext,
          '',
        ),
      ).toEqual({
        type: 'submit_prompt',
        content:
          'Run the "deep-research" saved workflow (project).\n\nInvoke: Workflow({ name: "deep-research" })',
      });
    });
  });

  // 【補足】ここから「コマンドを 1 つも出さない」条件の確認。ワークフロー機能が無効（ツール未登録）なら列挙もしない。
  it('returns [] when workflows are disabled (tool not registered)', async () => {
    listMock.mockResolvedValue([entry()]);
    const cmds = await new SavedWorkflowLoader(
      makeConfig({ isWorkflowsEnabled: () => false }),
    ).loadCommands(signal);
    expect(cmds).toEqual([]);
    expect(listMock).not.toHaveBeenCalled();
  });

  // 【補足】bare モード（最小構成での起動）ではワークフローコマンドを読み込まない。
  it('returns [] in bare mode', async () => {
    listMock.mockResolvedValue([entry()]);
    const cmds = await new SavedWorkflowLoader(
      makeConfig({ getBareMode: () => true }),
    ).loadCommands(signal);
    expect(cmds).toEqual([]);
    expect(listMock).not.toHaveBeenCalled();
  });

  // 【補足】フォルダ信頼機能が有効で、現在のフォルダが信頼されていない場合は、プロジェクト由来の
  // 任意スクリプトを実行可能にしないよう、列挙自体を行わない。
  it('returns [] when folder trust is enabled but the folder is untrusted', async () => {
    listMock.mockResolvedValue([entry()]);
    const cmds = await new SavedWorkflowLoader(
      makeConfig({
        getFolderTrustFeature: () => true,
        getFolderTrust: () => false,
      }),
    ).loadCommands(signal);
    expect(cmds).toEqual([]);
    expect(listMock).not.toHaveBeenCalled();
  });

  // 【補足】Config が null（未初期化）でも例外にせず空配列を返す。
  it('returns [] for a null config', async () => {
    const cmds = await new SavedWorkflowLoader(null).loadCommands(signal);
    expect(cmds).toEqual([]);
  });

  // 【補足】列挙中の例外（ディレクトリ読み取りエラー等）は握りつぶして空配列にする。コマンド読み込み全体を失敗させないため。
  it('swallows enumeration errors and returns []', async () => {
    listMock.mockRejectedValue(new Error('readdir blew up'));
    const cmds = await new SavedWorkflowLoader(makeConfig()).loadCommands(
      signal,
    );
    expect(cmds).toEqual([]);
  });

  // 【補足】プロジェクトかユーザーのワークフロー用ディレクトリの一方にアクセスできない（EACCES）場合の挙動を、
  // 本物の listSavedWorkflows と実ファイルで確認する。fs.lstat を spyOn して、対象ディレクトリだけ権限エラーにしている。
  //   - 拡張機能のワークフロー（audit:check）は常に残り、実行時も拡張機能のスクリプトが読まれる
  //   - ユーザー側が壊れている → プロジェクト側（local, shared）は優先度が高いのでそのまま出す
  //   - プロジェクト側が壊れている → ユーザー側は 1 件も出さない。プロジェクト側に同名のワークフローがあるか
  //     確認できないため、本来は隠されるべき「より遠い（優先度の低い）同名スクリプト」を誤って実行可能にしないよう安全側に倒す
  it.each(['project', 'user'])(
    'R1-1: an inaccessible %s root preserves extensions without exposing farther executable namesakes',
    async (brokenScope) => {
      const directory = await realpath(
        await mkdtemp(path.join(tmpdir(), 'qwen-workflow-list-')),
      );
      const target = path.join(directory, 'project');
      const project = path.join(target, '.qwen', 'workflows');
      const user = path.join(directory, 'user');
      const extensionFile = path.join(directory, 'extension', 'check.js');
      const userDirectory = vi
        .spyOn(Storage, 'getUserWorkflowsDir')
        .mockReturnValue(user);
      const lstat = fs.lstat.bind(fs);
      const rootProbe = vi.spyOn(fs, 'lstat');
      try {
        for (const dir of [project, user, path.dirname(extensionFile)]) {
          await mkdir(dir, { recursive: true });
        }
        await writeFile(path.join(project, 'local.js'), 'return "LOCAL";');
        await writeFile(path.join(user, 'mine.js'), 'return "USER";');
        await writeFile(path.join(project, 'shared.js'), 'return "NEAR";');
        await writeFile(path.join(user, 'shared.js'), 'return "FAR";');
        await writeFile(extensionFile, 'return "EXTENSION";');
        const config = makeConfig({
          storage: new Storage(target),
          getTargetDir: () => target,
          getActiveExtensions: () => [
            {
              workflows: [
                {
                  name: 'audit:check',
                  extensionName: 'audit',
                  description: 'Check',
                  scriptPath: extensionFile,
                },
              ],
            },
          ],
        });
        const unavailable = brokenScope === 'project' ? project : user;
        rootProbe.mockImplementation(((file, ...args) =>
          String(file) === unavailable
            ? Promise.reject(
                Object.assign(new Error('root EACCES'), { code: 'EACCES' }),
              )
            : lstat(file, ...args)) as typeof fs.lstat);
        listMock.mockImplementation(listRealSavedWorkflows);

        const commands = await new SavedWorkflowLoader(config).loadCommands(
          signal,
        );
        expect(commands.map((command) => command.name)).toEqual([
          'audit:check',
          ...(brokenScope === 'user' ? ['local', 'shared'] : []),
        ]);
        const invocation = await commands[0].action!(ctx, '');
        expect(invocation).toMatchObject({
          type: 'tool',
          toolArgs: { scriptPath: extensionFile },
        });
        expect(
          (
            await resolveSavedWorkflowScript(
              { scriptPath: extensionFile },
              config,
            )
          ).script,
        ).toBe('return "EXTENSION";');
      } finally {
        rootProbe.mockRestore();
        userDirectory.mockRestore();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  // 【補足】中断済みのシグナル（AbortSignal.abort()）を渡すと、列挙結果があっても空配列を返すことを確認。
  it('returns [] when the signal aborts during enumeration', async () => {
    listMock.mockResolvedValue([entry()]);
    const aborted = AbortSignal.abort();
    const cmds = await new SavedWorkflowLoader(makeConfig()).loadCommands(
      aborted,
    );
    expect(cmds).toEqual([]);
  });

  // 【補足】親ディレクトリ（Git リポジトリのルート）にあるワークフローを、信頼が取り消された後に使えないことを確認する。
  // 手順:
  //   1. repo/packages/app をターゲットにし、repo/.qwen/workflows/shared.js を祖先ディレクトリのワークフローとして見つける
  //   2. 信頼されている間（allowed=true）はコマンドが作られ、そのスクリプトパスで解決できる
  //   3. allowed=false にした後は、キャッシュしておいたパスでも名前でも解決が失敗し、再読み込みでコマンドも消える
  // コマンドが保持しているパスを後で再利用されても、実行時に毎回信頼を再検証していることの保証。
  it('R01 revalidates a cached ancestor command path and name after trust revocation', async () => {
    const temporary = await mkdtemp(
      path.join(tmpdir(), 'qwen-workflow-loader-'),
    );
    const directory = await realpath(temporary);
    const repo = path.join(directory, 'repo');
    const target = path.join(repo, 'packages', 'app');
    const user = path.join(directory, 'user');
    const scriptPath = path.join(repo, '.qwen', 'workflows', 'shared.js');
    const userDirectory = vi
      .spyOn(Storage, 'getUserWorkflowsDir')
      .mockReturnValue(user);
    try {
      await mkdir(target, { recursive: true });
      await mkdir(path.join(repo, '.git'));
      await mkdir(path.dirname(scriptPath), { recursive: true });
      await writeFile(scriptPath, "return 'DW01_ANCESTOR';");
      let allowed = true;
      const config = makeConfig({
        getTargetDir: () => target,
        getWorkflowAncestorTrustProvider:
          () => async (dirs: readonly string[]) =>
            dirs.map(() => allowed),
        storage: {
          getGeneratedWorkflowsDir: () => path.join(directory, 'generated'),
        },
      });
      listMock.mockImplementation(listRealSavedWorkflows);
      const loader = new SavedWorkflowLoader(config);
      const [command] = await loader.loadCommands(signal);
      expect(command.name).toBe('shared');
      const invocation = await command.action!(ctx, '');
      expect(invocation).toMatchObject({
        type: 'tool',
        toolArgs: { scriptPath },
      });
      if (
        !invocation ||
        invocation.type !== 'tool' ||
        typeof invocation.toolArgs['scriptPath'] !== 'string'
      ) {
        throw new Error('Expected a workflow tool with a script path');
      }
      const cached = { scriptPath: invocation.toolArgs['scriptPath'] };
      await expect(
        resolveSavedWorkflowScript(cached, config),
      ).resolves.toMatchObject({
        script: "return 'DW01_ANCESTOR';",
      });
      allowed = false;
      await expect(
        resolveSavedWorkflowScript(cached, config),
      ).rejects.toThrow();
      await expect(
        resolveSavedWorkflowScript('shared', config),
      ).rejects.toThrow();
      await expect(loader.loadCommands(signal)).resolves.toEqual([]);
    } finally {
      userDirectory.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
