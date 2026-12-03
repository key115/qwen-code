/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: command-factory.ts の createSlashCommandFromDefinition()（.toml/.md の
// コマンド定義 1 件から SlashCommand を作る関数。FileCommandLoader から呼ばれる）の単体テスト。
// 前半は出所情報（source / sourceLabel / sourceDetail）の付け方、後半は「テンプレート展開の安全性」を検証する。
// 安全性の要点: プロンプト展開は テンプレート（コマンドファイルの prompt）に書かれた {{args}} / @{...} / !{...} だけを
// 処理し、それらを展開した結果（ユーザー引数・読み込んだファイル内容・シェル出力）の中に同じ記法が含まれていても
// 二度と展開しない（opaque＝中身を解釈しない値として扱う）。そうしないと、ユーザー入力やファイルに仕込んだ
// !{rm -rf ...} が実行されるといったインジェクションが起きる。
// ファイル読み込み（readPathFromWorkspace）、シェル権限判定（checkCommandPermissions）、シェル実行
// （executeRuntimeShell）はモックに置き換えている。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import { createMockCommandContext } from '../test-utils/mockCommandContext.js';
import { setLanguageAsync } from '../i18n/index.js';
import { createSlashCommandFromDefinition } from './command-factory.js';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  permissions: vi.fn(),
  execute: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readPathFromWorkspace: mocks.read,
  checkCommandPermissions: mocks.permissions,
}));
vi.mock('@qwen-code/qwen-code-core/sandbox/runtime-shell.js', () => ({
  executeRuntimeShell: mocks.execute,
}));

// 【補足】出所情報のテスト。sourceLabel は表示用で翻訳され得るため、言語を英語に固定してから検証する。
// 拡張名なし → source 'skill-dir-command' / ラベル 'Custom'、拡張名あり → 'plugin-command' / 'Extension: <名前>'。
// sourceDetail（'custom' / 'extension'）は言語に依存しない安定した識別子で、プログラム側の判定に使う。
describe('createSlashCommandFromDefinition', () => {
  beforeEach(async () => {
    await setLanguageAsync('en');
  });

  it('marks custom file commands with stable source detail', () => {
    const command = createSlashCommandFromDefinition(
      '/workspace/.qwen/commands/review.toml',
      '/workspace/.qwen/commands',
      {
        prompt: 'Review the current changes',
      },
      undefined,
      '.toml',
    );

    expect(command.source).toBe('skill-dir-command');
    expect(command.sourceLabel).toBe('Custom');
    expect(command.sourceDetail).toBe('custom');
  });

  it('marks extension commands with stable source detail', () => {
    const command = createSlashCommandFromDefinition(
      '/workspace/.qwen/extensions/demo/commands/review.md',
      '/workspace/.qwen/extensions/demo/commands',
      {
        prompt: 'Review the current changes',
      },
      'demo',
      '.md',
    );

    expect(command.source).toBe('plugin-command');
    expect(command.extensionName).toBe('demo');
    expect(command.sourceLabel).toBe('Extension: demo');
    expect(command.sourceDetail).toBe('extension');
  });
});

// 【補足】テンプレート展開で「展開結果を再解釈しない」ことを検証するグループ。
// literal は、ファイルから読んだ内容の中に {{args}}・!{...}・閉じていない !{ が紛れ込んでいる例。
// media は画像ファイルを読んだときのパーツ（inlineData、base64 データ）で、テキスト処理せずにそのまま渡るべきもの。
// beforeEach の既定: シェル権限はすべて許可、シェル実行結果の出力にも @{other} / !{echo OUTPUT} / {{args}} を
// 含めておき、これらが展開されずに残ることを後で確認する。
describe('custom command file contents', () => {
  const literal = 'Literal {{args}} !{echo FROM_FILE} and unfinished !{';
  const media = { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.permissions.mockResolvedValue({
      allAllowed: true,
      disallowedCommands: [],
    });
    mocks.execute.mockResolvedValue({
      result: Promise.resolve({
        output: 'shell @{other} !{echo OUTPUT} {{args}}',
        exitCode: 0,
        error: null,
        aborted: false,
        signal: null,
      }),
    });
  });

  // 【補足】指定のテンプレート prompt を持つ /probe コマンドと、それを実行するための CommandContext を作るヘルパー。
  // sessionShellAllowlist は「このセッションでユーザーが実行を承認したシェルコマンド」の集合。
  function setup(prompt: string, args = 'USER_ARG') {
    const command = createSlashCommandFromDefinition(
      '/workspace/.qwen/commands/probe.toml',
      '/workspace/.qwen/commands',
      { prompt },
      undefined,
      '.toml',
    );
    const config = {
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getShellExecutionConfig: () => ({}),
      getTargetDir: () => '/workspace',
      getShouldUseNodePtyShell: () => false,
    } as Config;
    const context = createMockCommandContext({
      invocation: { raw: `/probe ${args}`, name: 'probe', args },
      services: { config },
      session: { sessionShellAllowlist: new Set() },
    });
    return { command, context };
  }

  // 【補足】ユーザー引数に $$・$&・$`・$' といった String.prototype.replace の特殊置換パターンや、
  // $ARGUMENTS・{{args}}・!{echo ARGS} が含まれていても、入力どおりの文字列がそのまま埋め込まれることを検証する。
  // replace(pattern, 文字列) を素朴に使うと '$&' が「一致した部分」に化けるなどの不具合が起きるため。
  // 引数中の !{...} は実行されない（権限判定もシェル実行も呼ばれない）。
  it('submits the exact typed replacement tokens through the custom command action', async () => {
    const args =
      "costs $$5 and $& with $` or $'; $ARGUMENTS {{args}} !{echo ARGS}";
    const { command, context } = setup('Review {{args}}.', args);
    await expect(command.action!(context, args)).resolves.toEqual({
      type: 'submit_prompt',
      content: [{ text: `Review ${args}.` }],
    });
    expect(mocks.permissions).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  // 【補足】@{notes.md} で読み込んだファイル内容（文字列パーツ／{ text } オブジェクトパーツの両形式）と画像パーツが、
  // 中の {{args}} や !{...} を展開されずにそのまま並ぶこと、一方でテンプレート自身の {{args}}（2 か所）は
  // USER_ARG に置換されることを検証する。結果のパーツ配列は「前のテキスト・ファイル内容・画像・後のテキスト」の順。
  it.each([
    { kind: 'string', content: 'Literal {{args}} !{echo FROM_FILE}' },
    { kind: 'object', content: literal },
  ])(
    'keeps $kind file text and media opaque while expanding template arguments',
    async ({ kind, content }) => {
      mocks.read.mockResolvedValue([
        kind === 'string' ? content : { text: content },
        media,
      ]);
      const { command, context } = setup('{{args}} @{notes.md} Task {{args}}');
      const result = await command.action!(context, 'USER_ARG');
      expect(result).toEqual({
        type: 'submit_prompt',
        content: [
          { text: 'USER_ARG ' },
          { text: content },
          media,
          { text: ' Task USER_ARG' },
        ],
      });
      expect(mocks.permissions).not.toHaveBeenCalled();
      expect(mocks.execute).not.toHaveBeenCalled();
    },
  );

  // 【補足】シェル実行の確認フローを検証する。手順:
  // 1. テンプレートの !{echo TEMPLATE} が未許可 → confirm_shell_commands を返し、確認対象は 'echo TEMPLATE' だけ
  //    （ファイル内容 literal 中の !{echo FROM_FILE} や引数中の !{echo ARGS} は確認対象にも実行対象にもならない）。
  //    この時点ではシェルを実行しない
  // 2. ユーザーが承認した想定で sessionShellAllowlist に追加し、同じ引数で再実行（retry）する
  // 3. 今度は submit_prompt となり、ファイル内容・シェル出力・ユーザー引数はいずれも再展開されずにそのまま入る
  // 4. 権限判定とファイル読み込みは 2 回（初回と再実行）行われるが、シェル実行は承認後の 1 回だけ
  it('approves only template shell commands and preserves file data when retried', async () => {
    mocks.read.mockImplementation(async () => [{ text: literal }]);
    mocks.permissions.mockResolvedValueOnce({
      allAllowed: false,
      disallowedCommands: ['echo TEMPLATE'],
    });
    const args = '@{from-args} !{echo ARGS} {{args}}';
    const { command, context } = setup(
      '@{notes.md} !{echo TEMPLATE} {{args}}',
      args,
    );
    expect(await command.action!(context, args)).toEqual({
      type: 'confirm_shell_commands',
      commandsToConfirm: ['echo TEMPLATE'],
      originalInvocation: { raw: `/probe ${args}` },
    });
    expect(mocks.execute).not.toHaveBeenCalled();
    context.session.sessionShellAllowlist.add('echo TEMPLATE');
    expect(await command.action!(context, args)).toEqual({
      type: 'submit_prompt',
      content: [
        { text: literal },
        { text: ` shell @{other} !{echo OUTPUT} {{args}} ${args}` },
      ],
    });
    expect(mocks.permissions.mock.calls.map(([command]) => command)).toEqual([
      'echo TEMPLATE',
      'echo TEMPLATE',
    ]);
    expect(mocks.read.mock.calls.map(([path]) => path)).toEqual([
      'notes.md',
      'notes.md',
    ]);
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });
});
