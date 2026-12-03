/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Config, OutputStyleDefinition } from '@qwen-code/qwen-code-core';
import {
  BUILT_IN_OUTPUT_STYLES,
  getBuiltInOutputStyle,
  loadOutputStyleCatalog,
} from '@qwen-code/qwen-code-core';
import { type CommandContext } from './types.js';
import { outputStyleCommand } from './output-style-command.js';
import { SettingScope } from '../../config/settings.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { t } from '../../i18n/index.js';

// 【補足】このファイルの役割: `/output-style` スラッシュコマンド（output-style-command.ts）の単体テスト。
// 出力スタイル（モデルの応答の書き方を変えるシステム指示の一部）の選択・保存・注意メッセージを検証する。
// 実処理の多くは ./output-style-utils.ts の applyOutputStyleSelection() にあり、ここでは
// コマンド経由で次の点を確かめる:
//   1. 引数なし: 対話モードならダイアログ、非対話なら一覧メッセージ
//   2. スタイル名指定: Config へ反映 → システム指示の再構築 → 設定ファイルへ保存（大文字小文字は区別しない）
//   3. 保存先スコープ（User / Workspace）の決まり方と、他の読み手が解決できない場合の注意
//   4. --bare / --safe-mode、保存失敗、ポリシー禁止などの拒否パス
// Config・LoadedSettings は必要なメソッドだけのモック、スタイル一覧（カタログ）もモックに置き換えている。

// t() returns the key verbatim so assertions can match on the key text.
// t()（i18n 翻訳関数）はキー文字列をそのまま返すようにし、アサーションでキーの文面と照合できるようにする。
// 【補足】`{{styles}}` のような埋め込み変数も置換されずに残るため、テストでは 'Available: {{styles}}' のまま比較している。
vi.mock('../../i18n/index.js', () => ({
  t: vi.fn((key: string) => key),
}));
const mockedT = vi.mocked(t);

// The catalog is read from disk; substitute a fixed one so the test never
// depends on the developer's own ~/.qwen/output-styles.
// カタログ（スタイル一覧）はディスクから読み込まれるので、固定のものに差し替え、
// 開発者自身の ~/.qwen/output-styles に依存しないようにする。
// 【補足】importOriginal で本物のモジュールを読み、loadOutputStyleCatalog だけを vi.fn() に置き換える部分モック。
// BUILT_IN_OUTPUT_STYLES や getBuiltInOutputStyle は本物を使う。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return { ...actual, loadOutputStyleCatalog: vi.fn() };
});
const mockedLoadCatalog = vi.mocked(loadOutputStyleCatalog);

// 【補足】カタログに含めるカスタムスタイルの例。source: 'user' は ~/.qwen 側（個人）由来であることを表し、
// 保存先スコープとの組み合わせで注意メッセージが変わるテストに使う。
const CUSTOM_STYLE: OutputStyleDefinition = {
  name: 'Reviewer',
  source: 'user',
  description: 'Reviews without editing',
  keepCodingInstructions: false,
  prompt: 'Review only.',
};

describe('outputStyleCommand', () => {
  let setOutputStyle: ReturnType<typeof vi.fn>;
  let getOutputStyle: ReturnType<typeof vi.fn>;
  let refreshSystemInstruction: ReturnType<typeof vi.fn>;
  let setValue: ReturnType<typeof vi.fn>;
  let context: CommandContext;

  // 【補足】各テストの前にモックを作り直す。
  // - カタログは「組み込み 4 種 + Reviewer」を返す
  // - setOutputStyle / getOutputStyle は currentStyle を共有する状態付きモック（下の英語コメント参照）
  // - refreshSystemInstruction: システム指示の再構築が呼ばれたか、呼び出し順を確認するためのスパイ
  // - setValue: 設定ファイルへの保存（スコープ・キー・値）を確認するためのスパイ
  // - settings は信頼済み（isTrusted: true）で、user / workspace どちらも outputStyle を持たない状態が既定
  beforeEach(() => {
    mockedT.mockClear();
    mockedLoadCatalog.mockReset();
    mockedLoadCatalog.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
      CUSTOM_STYLE,
    ]);
    // Stateful so the resolveMainSessionOutputStyle read-back after
    // setOutputStyle mirrors the real Config.
    // setOutputStyle の後に resolveMainSessionOutputStyle が値を読み戻したとき、
    // 本物の Config と同じ結果になるよう、状態を持たせている。
    let currentStyle: OutputStyleDefinition | undefined;
    setOutputStyle = vi.fn((style?: OutputStyleDefinition) => {
      currentStyle = style;
    });
    getOutputStyle = vi.fn(() => currentStyle);
    refreshSystemInstruction = vi.fn().mockResolvedValue(undefined);
    setValue = vi.fn();
    context = createMockCommandContext({
      services: {
        config: {
          getOutputStyle,
          setOutputStyle,
          getLlmClient: () => ({ refreshSystemInstruction }),
          getSystemPrompt: vi.fn().mockReturnValue(undefined),
          getExperimentalZedIntegration: vi.fn().mockReturnValue(false),
          getInputFormat: vi.fn().mockReturnValue('text'),
          isInteractive: vi.fn().mockReturnValue(true),
          getBareMode: vi.fn().mockReturnValue(false),
          isSafeMode: vi.fn().mockReturnValue(false),
          isTrustedFolder: vi.fn().mockReturnValue(true),
          getProjectRoot: vi.fn().mockReturnValue('/repo'),
        } as unknown as Config,
        settings: {
          setValue,
          isTrusted: true,
          user: { settings: {} },
          workspace: { settings: {} },
        } as never,
      },
    });
  });

  // 【補足】対話モードで引数なし → 選択ダイアログ（'output-style'）を開くだけで、スタイルは変更しないこと。
  it('opens the picker dialog when called with no args interactively', async () => {
    const res = await outputStyleCommand.action!(context, '');
    expect(res).toMatchObject({ type: 'dialog', dialog: 'output-style' });
    expect(setOutputStyle).not.toHaveBeenCalled();
    // The dialog loads the catalog itself when it opens.
    // カタログはダイアログが開いたときに自分で読み込むので、コマンド側では読まない。
    expect(mockedLoadCatalog).not.toHaveBeenCalled();
  });

  // 【補足】非対話モード（executionMode: 'non_interactive'）で引数なし → 現在のスタイルと選択肢を info で返すこと。
  // カスタムスタイル（Reviewer）も一覧に含まれ、カタログはプロジェクトルート '/repo' 付きで読まれる。
  // `{ ...context, executionMode }` はスプレッド構文で context をコピーし 1 項目だけ上書きしたオブジェクトを作っている。
  it('lists styles, custom ones included, when called with no args non-interactively', async () => {
    const nonInteractive = { ...context, executionMode: 'non_interactive' };
    const res = await outputStyleCommand.action!(
      nonInteractive as typeof context,
      '',
    );
    expect(res).toMatchObject({ type: 'message', messageType: 'info' });
    expect(getOutputStyle).toHaveBeenCalled();
    expect(setOutputStyle).not.toHaveBeenCalled();
    expect(mockedLoadCatalog).toHaveBeenCalledWith({ projectRoot: '/repo' });
    expect((res as { content: string }).content).toContain(
      'Available: {{styles}}',
    );
    // The key text is the same whether the list is the catalog or the
    // built-ins, so the interpolated names are what pins the catalog.
    // キーの文面は、一覧がカタログ由来でも組み込みのみでも同じなので、
    // 埋め込まれた名前（styles 引数）を見ることでカタログが使われたことを確定させる。
    expect(mockedT).toHaveBeenCalledWith(
      expect.stringContaining('Available:'),
      {
        styles: 'Concise, Proactive, Explanatory, Learning, Reviewer',
      },
    );
  });

  // 【補足】未信頼フォルダではプロジェクトのスタイル（.qwen/output-styles）を読まないこと（projectRoot: undefined）。
  // 未信頼のリポジトリに置かれたファイルがシステム指示に混入するのを防ぐセキュリティ上の確認。
  it('reads project styles only from a trusted folder', async () => {
    (
      context.services.config as unknown as {
        isTrustedFolder: ReturnType<typeof vi.fn>;
      }
    ).isTrustedFolder = vi.fn().mockReturnValue(false);

    await outputStyleCommand.action!(context, 'Concise');

    expect(mockedLoadCatalog).toHaveBeenCalledWith({ projectRoot: undefined });
  });

  // 【補足】'concise'（小文字）でも組み込みの 'Concise' に解決され、次の順で処理されること:
  //   1. config.setOutputStyle() で実行中の Config に反映
  //   2. refreshSystemInstruction() でシステム指示を作り直してモデルに届ける（invocationCallOrder で 1 より後と確認）
  //   3. settings.setValue() で User スコープの general.outputStyle に保存（throwOnWriteFailure で書き込み失敗を例外にする）
  // 順序が逆だと、古いスタイルのままシステム指示が再構築されてしまう。
  it('sets, refreshes, and persists a style, case-insensitively', async () => {
    const res = await outputStyleCommand.action!(context, 'concise');
    expect(setOutputStyle).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Concise' }),
    );
    expect(refreshSystemInstruction).toHaveBeenCalled();
    expect(setOutputStyle.mock.invocationCallOrder[0]!).toBeLessThan(
      refreshSystemInstruction.mock.invocationCallOrder[0]!,
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Concise',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(res).toMatchObject({ messageType: 'info' });
    expect((res as { content: string }).content).toContain(
      'Output style set to {{name}}.',
    );
  });

  // 【補足】カスタムスタイルも名前（大文字小文字無視）で選べ、正式名 'Reviewer' で保存されること。
  it('applies a custom style from the catalog by name', async () => {
    const res = await outputStyleCommand.action!(context, 'reviewer');
    expect(setOutputStyle).toHaveBeenCalledWith(CUSTOM_STYLE);
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Reviewer',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(res).toMatchObject({ messageType: 'info' });
  });

  // 【補足】'default' 指定でスタイルを解除（setOutputStyle(undefined)）し、設定には文字列 'default' を保存すること。
  // 先に Concise を設定してから mockClear() で呼び出し履歴だけ消し、解除の呼び出しだけを検証している。
  it('clears the style with "default" and persists the literal', async () => {
    setOutputStyle(getBuiltInOutputStyle('Concise'));
    setOutputStyle.mockClear();
    const res = await outputStyleCommand.action!(context, 'default');
    expect(setOutputStyle).toHaveBeenCalledWith(undefined);
    expect(refreshSystemInstruction).toHaveBeenCalled();
    expect(setOutputStyle.mock.invocationCallOrder[0]!).toBeLessThan(
      refreshSystemInstruction.mock.invocationCallOrder[0]!,
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'default',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect((res as { content: string }).content).toContain(
      'Output style cleared',
    );
  });

  // 【補足】存在しないスタイル名ではエラーを返し、Config にも設定ファイルにも何も書かないこと。
  it('rejects an unknown style without mutating config or settings', async () => {
    const res = await outputStyleCommand.action!(context, 'Verbose');
    expect(setOutputStyle).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
    expect(res).toMatchObject({ messageType: 'error' });
  });

  // 【補足】--system-prompt などでシステムプロンプトが置き換えられているとスタイルは効かないため、
  // その旨（has no effect）を案内すること。ただし保存と Config への反映は行う。
  it('notes that the style has no effect when the system prompt is replaced', async () => {
    (
      context.services.config as unknown as {
        getSystemPrompt: ReturnType<typeof vi.fn>;
      }
    ).getSystemPrompt = vi.fn().mockReturnValue('replaced');

    const res = await outputStyleCommand.action!(context, 'Concise');

    // Still applied and persisted for when the replacement goes away.
    // 置き換えが解除されたときに備えて、適用と保存はそのまま行う。
    expect(setOutputStyle).toHaveBeenCalled();
    expect(setValue).toHaveBeenCalled();
    expect((res as { content: string }).content).toContain('has no effect');
  });

  // 【補足】実行中セッションへの反映（refreshSystemInstruction）が失敗しても（例: まだチャットが始まっていない）、
  // 保存は行い成功（info）として報告すること。反映失敗は警告ログに留める設計。
  it('still persists and reports when the live refresh fails', async () => {
    refreshSystemInstruction.mockRejectedValue(new Error('no chat yet'));
    const res = await outputStyleCommand.action!(context, 'Proactive');
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Proactive',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(res).toMatchObject({ messageType: 'info' });
  });

  // 【補足】completion（引数の補完関数）を持たず、argumentHint（入力欄のヒント文字列）で選択肢を示すこと。
  it('does not offer style autocompletion (styles are hinted via argumentHint)', () => {
    // No completion so bare `/output-style` opens the picker instead of
    // auto-picking the first style.
    // 補完を持たないので、引数なしの `/output-style` は先頭のスタイルを自動選択せず、選択ダイアログを開く。
    expect(outputStyleCommand.completion).toBeUndefined();
    expect(outputStyleCommand.argumentHint).toBe(
      '[Concise|Proactive|Explanatory|Learning|<custom>|default]',
    );
  });

  // 【補足】説明文にもカスタムスタイルが選べる旨（custom style）が含まれ、argumentHint と食い違わないこと。
  it('describes custom styles as selectable, like the argumentHint does', () => {
    // A closed built-in-only enumeration would contradict the hint on the
    // same object, which offers `<custom>`.
    // 組み込みだけを列挙した説明文だと、同じオブジェクトの argumentHint（`<custom>` を提示）と矛盾してしまう。
    expect(outputStyleCommand.description).toContain('custom style');
  });

  // 【補足】信頼済みワークスペースの設定ファイルがすでに general.outputStyle を持っているなら、Workspace スコープに保存すること。
  // User に書いても Workspace の値が優先されて隠れてしまうため、キーを持っている側に書き戻す。
  it('persists back to a trusted workspace that owns the setting', async () => {
    context.services.settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: { general: { outputStyle: 'Concise' } } },
    } as never;

    await outputStyleCommand.action!(context, 'Learning');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'general.outputStyle',
      'Learning',
      undefined,
      { throwOnWriteFailure: true },
    );
  });

  // 【補足】個人スタイル（source: 'user'）を共有のワークスペース設定に書いた場合、他のメンバーには解決できない旨を警告すること。
  it('warns that a personal style written to the shared workspace file will not resolve for others', async () => {
    context.services.settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: { general: { outputStyle: 'Concise' } } },
    } as never;

    const res = await outputStyleCommand.action!(context, 'Reviewer');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'general.outputStyle',
      'Reviewer',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect((res as { content: string }).content).toContain(
      'will not resolve for anyone else who reads the project settings file',
    );
  });

  // 【補足】逆に、プロジェクトスタイル（source: 'project'）をユーザー設定に書いた場合、他のプロジェクトでは解決できない旨を警告すること。
  it('warns that a project style written to user settings will not resolve elsewhere', async () => {
    mockedLoadCatalog.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
      { ...CUSTOM_STYLE, source: 'project' },
    ]);

    const res = await outputStyleCommand.action!(context, 'Reviewer');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Reviewer',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect((res as { content: string }).content).toContain(
      'will not resolve in other projects that read your user settings',
    );
  });

  // 【補足】組み込みスタイル（どこでも解決できる）や、user スタイル × User 保存の組み合わせでは警告を出さないこと。
  it('does not warn when the style resolves for every reader of the target file', async () => {
    context.services.settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: { general: { outputStyle: 'Concise' } } },
    } as never;

    const builtIn = await outputStyleCommand.action!(context, 'Learning');
    expect((builtIn as { content: string }).content).not.toContain(
      'will not resolve',
    );

    // A user style in user settings is the matching pair, so it is silent too.
    // user スタイルをユーザー設定に保存するのは整合した組み合わせなので、これも警告は出ない。
    context.services.settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: {} },
    } as never;
    const userStyle = await outputStyleCommand.action!(context, 'Reviewer');
    expect((userStyle as { content: string }).content).not.toContain(
      'will not resolve',
    );
  });

  // 【補足】ワークスペースがキーを持っていても未信頼（isTrusted: false）なら、その値は使われないので User に保存すること。
  it('persists to user settings when an untrusted workspace owns the key', async () => {
    context.services.settings = {
      setValue,
      isTrusted: false,
      user: { settings: {} },
      workspace: { settings: { general: { outputStyle: 'Concise' } } },
    } as never;

    await outputStyleCommand.action!(context, 'Learning');

    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Learning',
      undefined,
      { throwOnWriteFailure: true },
    );
  });

  // 【補足】executionPolicy.allowWorkspaceSettingsWrite が false（ワークスペース設定への書き込み禁止のセッション）で、
  // 保存先が Workspace になる場合はエラーを返し、設定にも Config にも何もしないこと。
  it('honors a policy that forbids workspace settings writes', async () => {
    context.services.settings = {
      setValue,
      isTrusted: true,
      user: { settings: {} },
      workspace: { settings: { general: { outputStyle: 'Concise' } } },
    } as never;
    context.executionPolicy = {
      allowSessionReset: false,
      allowWorkspaceSettingsWrite: false,
      persistModelSelection: false,
      blockedBuiltinCommandNames: [],
    };

    const res = await outputStyleCommand.action!(context, 'Learning');

    expect(res).toMatchObject({ type: 'message', messageType: 'error' });
    expect(setValue).not.toHaveBeenCalled();
    expect(setOutputStyle).not.toHaveBeenCalled();
  });

  // 【補足】Learning スタイルはヘッドレス（非対話）実行では適用されないため、保存・反映はしたうえでその理由を案内すること。
  // システムプロンプト置換の文言とは混同しない（not.toContain）ことも確認する。
  it('reports why Learning is skipped in a headless run', async () => {
    (
      context.services.config as unknown as {
        isInteractive: ReturnType<typeof vi.fn>;
      }
    ).isInteractive = vi.fn().mockReturnValue(false);

    const res = await outputStyleCommand.action!(context, 'Learning');

    expect((res as { content: string }).content).toContain(
      'Learning is skipped in headless runs',
    );
    expect((res as { content: string }).content).not.toContain(
      'system prompt is replaced',
    );
    expect(setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'general.outputStyle',
      'Learning',
      undefined,
      { throwOnWriteFailure: true },
    );
    expect(setOutputStyle).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Learning' }),
    );
  });

  // 【補足】カタログ読み込み時は信頼済み（1 回目 true）だが、その後の判定では未信頼（false）になったケース。
  // プロジェクトスタイルは保存・反映されるが、未信頼の間は効かない旨を案内すること。
  // mockReturnValueOnce(true).mockReturnValue(false) で「1 回目だけ true、以降 false」を表現している。
  it('reports why a project style is inactive after trust is revoked', async () => {
    const projectStyle = { ...CUSTOM_STYLE, source: 'project' as const };
    mockedLoadCatalog.mockResolvedValue([
      ...BUILT_IN_OUTPUT_STYLES,
      projectStyle,
    ]);
    const isTrustedFolder = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    (
      context.services.config as unknown as {
        isTrustedFolder: ReturnType<typeof vi.fn>;
      }
    ).isTrustedFolder = isTrustedFolder;

    const res = await outputStyleCommand.action!(context, 'Reviewer');

    expect((res as { content: string }).content).toContain(
      'does not apply while this workspace is untrusted',
    );
    expect((res as { content: string }).content).not.toContain(
      'Learning is skipped in headless runs',
    );
    expect(setOutputStyle).toHaveBeenCalledWith(projectStyle);
  });

  // 【補足】非対話モードで引数なしのとき、有効なスタイルがあれば「Current output style: <名前>」と表示すること。
  it('reports an effective style in a non-interactive run', async () => {
    setOutputStyle(getBuiltInOutputStyle('Concise'));

    const res = await outputStyleCommand.action!(
      { ...context, executionMode: 'non_interactive' },
      '',
    );

    expect((res as { content: string }).content).toContain(
      'Current output style: {{current}}',
    );
  });

  // 【補足】Learning が設定されていてもヘッドレスでは実際に効かないため、現在のスタイルを「default」と表示すること。
  // 設定値ではなく、実際に有効なスタイル（resolveMainSessionOutputStyle の結果）を報告する仕様の確認。
  it('reports the effective default style in a headless Learning run', async () => {
    setOutputStyle(getBuiltInOutputStyle('Learning'));
    (
      context.services.config as unknown as {
        isInteractive: ReturnType<typeof vi.fn>;
      }
    ).isInteractive = vi.fn().mockReturnValue(false);

    const res = await outputStyleCommand.action!(
      { ...context, executionMode: 'non_interactive' },
      '',
    );

    expect((res as { content: string }).content).toContain(
      'Output style: default.',
    );
    expect((res as { content: string }).content).not.toContain(
      'Current output style: Learning',
    );
  });

  // 【補足】設定ファイルへの保存が失敗（例: ディスクフル）したらエラーを返し、実行中のスタイルも変えないこと。
  // 保存 → 反映の順なので、保存失敗時は setOutputStyle / refreshSystemInstruction まで進まない。
  it('reports persistence failure without changing the running style', async () => {
    setValue.mockImplementation(() => {
      throw new Error('disk full');
    });

    const res = await outputStyleCommand.action!(context, 'Concise');

    expect(res).toMatchObject({ type: 'message', messageType: 'error' });
    expect((res as { content: string }).content).toContain('Failed to set');
    expect(setOutputStyle).not.toHaveBeenCalled();
    expect(refreshSystemInstruction).not.toHaveBeenCalled();
  });

  // 【補足】--bare / --safe-mode ではシステム指示を最小化するため出力スタイルは使えない。
  // それぞれのモードを有効にしたとき、エラーを返してカタログ読み込みも保存も行わないこと。
  // it.each は同じテストを引数違いで繰り返す機能で、%s にモード名が入る。`as const` で配列要素をリテラル型にしている。
  it.each(['getBareMode', 'isSafeMode'] as const)(
    'rejects changes when %s is active',
    async (mode) => {
      (
        context.services.config as unknown as Record<
          typeof mode,
          ReturnType<typeof vi.fn>
        >
      )[mode] = vi.fn().mockReturnValue(true);

      const res = await outputStyleCommand.action!(context, 'Concise');

      expect(res).toMatchObject({ type: 'message', messageType: 'error' });
      expect(setOutputStyle).not.toHaveBeenCalled();
      expect(setValue).not.toHaveBeenCalled();
      expect(mockedLoadCatalog).not.toHaveBeenCalled();
    },
  );
});
