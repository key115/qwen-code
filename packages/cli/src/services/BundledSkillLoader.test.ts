/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: BundledSkillLoader.ts（CLI に同梱された「bundled スキル」（/review, /simplify, /loop 等）を
// スラッシュコマンドへ変換するローダー）の単体テスト。本番では slashCommandProcessor.ts や
// nonInteractiveCliCommands.ts から CommandService に渡される。
// 【補足】主な検証観点:
// 1. どの条件でスキルを一覧に出すか（config なし・bare モード・cron 無効・skills.disabled）
// 2. コマンド実行時の結果（submit_prompt でスキル本文を LLM へ送る、{{model}} 等のテンプレート置換）
// 3. 引数ファイル（skill-args-file.ts）への書き出し、allowedTools の権限付与、frontmatter フックの登録
// 4. サンドボックス時や実行直前に無効化された場合の拒否（副作用を起こさないこと）
// SkillManager や PermissionManager は vi.fn() のモックで置き換え、呼ばれ方を検証する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BundledSkillLoader } from './BundledSkillLoader.js';
import { skillArgsPath, writeSkillArgs } from './skill-args-file.js';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CommandKind, type CommandContext } from '../ui/commands/types.js';
import {
  buildSkillLlmContent,
  type Config,
  type SkillConfig,
} from '@qwen-code/qwen-code-core';

// 【補足】テスト用の同梱スキル設定（既定は /review）を作るヘルパー。overrides で一部だけ差し替える。
function makeSkill(overrides: Partial<SkillConfig> = {}): SkillConfig {
  return {
    name: 'review',
    description: 'Review code changes',
    level: 'bundled',
    filePath: '/bundled/review/SKILL.md',
    body: 'You are an expert code reviewer.',
    ...overrides,
  };
}

// 【補足】期待値の組み立て用。本番と同じ core の buildSkillLlmContent()（スキルのルートディレクトリ情報を
// 本文に付けて LLM 向けテキストにする）を使い、テストが整形の詳細に依存しないようにしている。
function makeSkillPrompt(body: string): string {
  return buildSkillLlmContent('/bundled/review', body);
}

describe('BundledSkillLoader', () => {
  let mockConfig: Config;
  let mockSkillManager: {
    listSkills: ReturnType<typeof vi.fn>;
  };
  let mockAddSessionAllowRule: ReturnType<typeof vi.fn>;
  let mockAddSessionHook: ReturnType<typeof vi.fn>;

  // 【補足】毎テストで SkillManager（既定は空のスキル一覧）・権限マネージャー・フックシステムの
  // モックを作り直す。`ReturnType<typeof vi.fn>` は「vi.fn() の戻り値の型」を取り出す型演算。
  beforeEach(() => {
    vi.clearAllMocks();
    mockAddSessionHook = vi.fn();
    mockSkillManager = {
      listSkills: vi.fn().mockResolvedValue([]),
    };
    mockAddSessionAllowRule = vi.fn();
    mockConfig = {
      getSkillManager: vi.fn().mockReturnValue(mockSkillManager),
      enableReviewWorkflow: vi.fn().mockResolvedValue(undefined),
      isCronEnabled: vi.fn().mockReturnValue(false),
      getModel: vi.fn().mockReturnValue(undefined),
      getCliVersion: vi.fn().mockReturnValue('0.21.2'),
      getPermissionManager: vi
        .fn()
        .mockReturnValue({ addSessionAllowRule: mockAddSessionAllowRule }),
      // BundledSkillLoader filters via this. Default empty so existing
      // assertions about bundled skills surfacing stay true; per-test
      // cases override.
      //
      // 日本語
      // BundledSkillLoader はこれで絞り込む。既定は空にして、同梱スキルが一覧に出るという
      // 既存のアサーションが成り立つようにする。個別テストで上書きする。
      getDisabledSkillNames: vi.fn().mockReturnValue(new Set<string>()),
      // The command action re-checks this, since `skills.disabled` can change
      // after the registry was built.
      //
      // 日本語
      // `skills.disabled` はレジストリ構築後に変わり得るため、コマンドの action 実行時にもこれで再確認する。
      isSkillEnabled: vi.fn().mockReturnValue(true),
      getSessionId: vi.fn().mockReturnValue('session-1'),
      getHookSystem: vi.fn().mockReturnValue({
        getSessionHooksManager: () => ({
          addSessionHook: mockAddSessionHook,
          getHooksForEvent: () => [],
        }),
      }),
    } as unknown as Config;
  });

  const signal = new AbortController().signal;

  // 【補足】ツール実行サンドボックス（getShellExecutionSandbox）が有効なときはスキルコマンドを
  // 'not yet supported' エラーで拒否し、その前に副作用を一切起こさないことを検証する:
  // - .qwen ディレクトリ（引数ファイル置き場）を作らない
  // - 引数なし起動でも既存の引数ファイル（'prior authority'）を消したり上書きしたりしない
  // - allowedTools の権限付与・フック登録・review ワークフロー有効化を行わない
  // process.chdir で一時ディレクトリへ移動し、実リポジトリにファイルを残さないようにしている。
  it('rejects sandbox skill invocation before side effects or argument writes and removal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sandbox-bundled-skill-'));
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      mockConfig.getShellExecutionSandbox = vi.fn().mockReturnValue({
        filesystem: 'read-only',
      });
      mockSkillManager.listSkills.mockResolvedValue([
        makeSkill({ allowedTools: ['Edit'] }),
      ]);
      const [command] = await new BundledSkillLoader(mockConfig).loadCommands(
        signal,
      );
      const invoke = (args: string) =>
        command.action!(
          { invocation: { raw: `/review ${args}`, args } } as never,
          args,
        );
      expect(await invoke('123')).toMatchObject({
        type: 'message',
        messageType: 'error',
        content: expect.stringContaining('not yet supported'),
      });
      expect(existsSync(join(dir, '.qwen'))).toBe(false);
      writeSkillArgs('review', 'prior authority');
      await invoke('');
      expect(readFileSync(skillArgsPath('review'), 'utf8')).toBe(
        'prior authority',
      );
      expect(mockAddSessionAllowRule).not.toHaveBeenCalled();
      expect(mockAddSessionHook).not.toHaveBeenCalled();
      expect(mockConfig.enableReviewWorkflow).not.toHaveBeenCalled();
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】以下 3 テスト: config が null、SkillManager が無い、bare モード（最小構成で起動）の場合は
  // 空配列を返すことを検証。bare モードでは listSkills 自体を呼ばない（無駄なスキル探索をしない）。
  it('should return empty array when config is null', async () => {
    const loader = new BundledSkillLoader(null);
    const commands = await loader.loadCommands(signal);
    expect(commands).toEqual([]);
  });

  it('should return empty array when SkillManager is not available', async () => {
    const config = {
      getSkillManager: vi.fn().mockReturnValue(null),
    } as unknown as Config;
    const loader = new BundledSkillLoader(config);
    const commands = await loader.loadCommands(signal);
    expect(commands).toEqual([]);
  });

  it('should return empty array in bare mode', async () => {
    const skill = makeSkill();
    mockSkillManager.listSkills.mockResolvedValue([skill]);
    (
      mockConfig as Config & { getBareMode: ReturnType<typeof vi.fn> }
    ).getBareMode = vi.fn().mockReturnValue(true);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toEqual([]);
    expect(mockSkillManager.listSkills).not.toHaveBeenCalled();
  });

  // 【補足】以下 3 テスト: スキル定義のメタ情報がスラッシュコマンドへ引き継がれることを検証。
  // argumentHint（補完時に表示する引数ヒント）、userInvocable（ユーザーが / で呼べるか、既定 true）。
  // userInvocable: false でも modelInvocable（モデルが Skill ツール経由で呼べるか）は true のまま。
  it('should propagate argumentHint from bundled skills to slash commands', async () => {
    const skill = makeSkill({ argumentHint: '[topic]' });
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0]?.argumentHint).toBe('[topic]');
  });

  it('should default bundled skills to user-invocable slash commands', async () => {
    const skill = makeSkill();
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0]?.userInvocable).toBe(true);
  });

  it('should propagate userInvocable from bundled skills to slash commands', async () => {
    const skill = makeSkill({ userInvocable: false });
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0]?.userInvocable).toBe(false);
    expect(commands[0]?.modelInvocable).toBe(true);
  });

  // 【補足】基本ケース: 同梱スキル 1 件が name/description を保ったまま CommandKind.SKILL のコマンドになり、
  // SkillManager へは level: 'bundled' で問い合わせていることを検証する。
  it('should load bundled skills as slash commands', async () => {
    const skill = makeSkill();
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toHaveLength(1);
    expect(commands[0].name).toBe('review');
    expect(commands[0].description).toBe('Review code changes');
    expect(commands[0].kind).toBe(CommandKind.SKILL);
    expect(mockSkillManager.listSkills).toHaveBeenCalledWith({
      level: 'bundled',
    });
  });

  // 【補足】スキルの priority は /skills 一覧の並び順専用で、補完メニュー用の completionPriority には
  // 写さないことを検証する（下の英語コメント参照）。
  it('does not propagate skill.priority to completionPriority', async () => {
    // Priority is intentionally scoped to the `/skills` listing (sorted in
    // SkillManager.listSkills) and must NOT leak into the slash-completion
    // menu / `/help` ordering — typing `/` should keep its prior behavior
    // regardless of any skill's priority value.
    //
    // 日本語
    // priority は意図的に `/skills` の一覧表示（SkillManager.listSkills でソート）だけに適用するもので、
    // スラッシュ補完メニューや `/help` の並び順に漏れてはならない。スキルの priority 値に関係なく、
    // `/` を入力したときの挙動は従来どおりであるべき。
    const skill = makeSkill({ priority: 42 });
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands[0].completionPriority).toBeUndefined();
  });

  // 【補足】引数なしで /review を実行すると、戻り値は submit_prompt（＝この内容をユーザー発言として
  // LLM へ送れ、という UI 側への指示）で、本文はスキル本文を buildSkillLlmContent で包んだものになる。
  it('should submit skill body as prompt without args', async () => {
    const skill = makeSkill();
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: makeSkillPrompt('You are an expert code reviewer.') }],
    });
  });

  // 【補足】/review 実行時は config.enableReviewWorkflow()（レビュー用ワークフローの登録、非同期）が
  // 完了するまで submit_prompt を返さないことを検証する。登録前にプロンプトを送ると、モデルが
  // 必要なツール等を使えない状態で動き出してしまうため。
  // 手順: 1) 手動で resolve できる Promise を enableReviewWorkflow の戻り値にする
  //       2) action を開始し、enableReviewWorkflow が呼ばれるまで待つ（vi.waitFor でポーリング）
  //       3) まだ submitted が false であること＝登録待ちで止まっていることを確認
  //       4) release() で登録完了させ、submit_prompt が返ることを確認
  // `let release!:` の `!` は「代入前に使わない」と TypeScript に伝える確定代入アサーション。
  it('waits for review workflow registration before submitting the slash prompt', async () => {
    let release!: () => void;
    const registration = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(mockConfig.enableReviewWorkflow).mockReturnValue(registration);
    mockSkillManager.listSkills.mockResolvedValue([makeSkill()]);
    const commands = await new BundledSkillLoader(mockConfig).loadCommands(
      signal,
    );
    let submitted = false;
    const pending = Promise.resolve(
      commands[0].action!(
        { invocation: { raw: '/review', args: '' } } as never,
        '',
      ),
    ).then((result) => {
      submitted = true;
      return result;
    });
    await vi.waitFor(() =>
      expect(mockConfig.enableReviewWorkflow).toHaveBeenCalledOnce(),
    );
    expect(submitted).toBe(false);
    release();
    expect(await pending).toMatchObject({ type: 'submit_prompt' });
  });

  // 【補足】/review 123 のように引数付きで呼んだときの扱いを検証するグループ。
  // 引数は (1) 生の呼び出し文字列としてプロンプト末尾に付き、(2) skill-args-file.ts の
  // writeSkillArgs() で .qwen/tmp 配下のファイルにも逐語的に書き出される。
  describe('invocation arguments', () => {
    let dir: string;
    let cwd: string;

    beforeEach(() => {
      // The args file is written relative to the process's directory. Without a
      // temp cwd the suite would write into the real repository.
      //
      // 日本語
      // 引数ファイルはプロセスのカレントディレクトリ（cwd）基準で書かれる。一時ディレクトリへ
      // cwd を移さないと、テストが実リポジトリにファイルを書き込んでしまう。
      dir = mkdtempSync(join(tmpdir(), 'bundled-skill-args-'));
      cwd = process.cwd();
      process.chdir(dir);
    });
    afterEach(() => {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    });

    // 【補足】同梱スキル /review を読み込んで action を実行し、submit_prompt の本文テキストだけを返すヘルパー。
    async function invoke(raw: string, args?: string) {
      mockSkillManager.listSkills.mockResolvedValue([makeSkill()]);
      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      const result = (await commands[0].action!(
        { invocation: { raw, args } } as never,
        args ?? '',
      )) as { content: Array<{ text: string }> };
      return result.content[0].text;
    }

    it('appends the raw invocation when args are provided', async () => {
      const text = await invoke('/review 123', '123');
      expect(text).toContain(
        makeSkillPrompt('You are an expert code reviewer.'),
      );
      expect(text).toContain('/review 123');
    });

    it('writes the arguments to a file the skill can read', async () => {
      // The skill used to be asked to copy its own arguments into a file, and a
      // dogfood run of `/review 6771` copied `--effort high` — an example out of
      // the skill's own documentation. The parser then resolved a *local* review,
      // found the tree clean, and reported "no changes to review". The arguments
      // are a fact of the invocation; they are now written down before the model
      // has any say in them.
      //
      // 日本語
      // 以前はスキル自身に「自分の引数をファイルへコピーせよ」と指示していたが、社内試用（dogfood）で
      // `/review 6771` を実行したところ、モデルはスキルのドキュメント内の例である `--effort high` を
      // コピーしてしまった。その結果パーサーは「ローカルのレビュー」と解釈し、作業ツリーがクリーンなので
      // 「レビューする変更がない」と報告した。引数は呼び出し時点で確定した事実なので、現在はモデルが
      // 関与する前に CLI がファイルへ書き出している。
      const text = await invoke('/review 6771', '6771');

      const path = skillArgsPath('review');
      expect(existsSync(path)).toBe(true);
      // Verbatim: no newline, no quoting, no trimming.
      // 逐語的に保存する: 改行も引用符も付けず、前後の空白も削らない。
      expect(readFileSync(path, 'utf8')).toBe('6771');
      // And the skill is told where to find it.
      // さらに、そのファイルの場所がスキル（プロンプト本文）に伝えられていること。
      expect(text).toContain(path);
      expect(text).toContain('<skill-args>6771</skill-args>');
    });

    it('preserves flags and spacing exactly', async () => {
      await invoke(
        '/review 6771 --comment --effort high',
        '6771 --comment --effort high',
      );
      expect(readFileSync(skillArgsPath('review'), 'utf8')).toBe(
        '6771 --comment --effort high',
      );
    });

    // 【補足】引数なし（bare）の呼び出しではファイルを作らず、<skill-args> タグもプロンプトに入れない。
    it('writes no args file for a bare invocation', async () => {
      const text = await invoke('/review');
      expect(existsSync(skillArgsPath('review'))).toBe(false);
      expect(text).not.toContain('<skill-args>');
    });
  });

  // 【補足】スキルの frontmatter で宣言された allowedTools（例: 'Bash(git *)'）を、コマンド実行時に
  // PermissionManager.addSessionAllowRule() でセッション限定の許可ルールとして登録することを検証する。
  // これにより、スキル実行中にツール使用のたびに確認ダイアログが出るのを避けられる。
  // trustGated: false は「同梱スキルは CLI 自体の一部なのでフォルダ信頼（trusted folder）判定に縛られない」意味。【推測】
  describe('allowedTools grant', () => {
    it('grants allowedTools as session allow rules when the command runs', async () => {
      const skill = makeSkill({ allowedTools: ['Bash(git *)', 'Edit'] });
      mockSkillManager.listSkills.mockResolvedValue([skill]);

      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      await commands[0].action!(
        { invocation: { raw: '/review', args: '' } } as never,
        '',
      );

      expect(mockAddSessionAllowRule).toHaveBeenCalledTimes(2);
      expect(mockAddSessionAllowRule).toHaveBeenNthCalledWith(
        1,
        'Bash(git *)',
        {
          trustGated: false,
        },
      );
      expect(mockAddSessionAllowRule).toHaveBeenNthCalledWith(2, 'Edit', {
        trustGated: false,
      });
    });

    it('does not grant when the bundled skill declares no allowedTools', async () => {
      const skill = makeSkill(); // no allowedTools （allowedTools を指定しない）
      mockSkillManager.listSkills.mockResolvedValue([skill]);

      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      await commands[0].action!(
        { invocation: { raw: '/review', args: '' } } as never,
        '',
      );

      expect(mockAddSessionAllowRule).not.toHaveBeenCalled();
    });
  });

  // 【補足】スキル一覧の取得に失敗しても例外を投げず空配列を返す（CLI 起動全体を止めないため）。
  it('should return empty array when listSkills throws', async () => {
    mockSkillManager.listSkills.mockRejectedValue(new Error('load failed'));

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toEqual([]);
  });

  it('should load multiple bundled skills', async () => {
    const skills = [
      makeSkill({ name: 'review', description: 'Review code' }),
      makeSkill({ name: 'deploy', description: 'Deploy app' }),
    ];
    mockSkillManager.listSkills.mockResolvedValue(skills);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toHaveLength(2);
    expect(commands.map((c) => c.name)).toEqual(['review', 'deploy']);
  });

  it('should load simplify bundled skill like other slash commands', async () => {
    const skills = [
      makeSkill({
        name: 'simplify',
        description: 'Simplify recent changes',
        filePath: '/bundled/simplify/SKILL.md',
        body: 'Simplify body',
      }),
    ];
    mockSkillManager.listSkills.mockResolvedValue(skills);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toHaveLength(1);
    expect(commands[0].name).toBe('simplify');
    expect(commands[0].description).toBe('Simplify recent changes');
    expect(commands[0].kind).toBe(CommandKind.SKILL);
  });

  // 【補足】以下のテスト群: スキル本文中のテンプレート変数の置換を検証する。
  // - {{model}} は config.getModel() の値に置換され、さらに本文先頭へ YOUR_MODEL_ID="..." 行が付く
  //   （レビュー結果の署名などにモデル名を使うため【推測】）
  // - {{cliVersion}} は config.getCliVersion() の値に置換される
  // - モデルが未設定（undefined / 空文字）なら空文字に置換し、YOUR_MODEL_ID 行も付けない
  it('should resolve {{model}} template variable in skill body', async () => {
    const skill = makeSkill({
      body: 'Review by {{model}} via Qwen Code',
    });
    mockSkillManager.listSkills.mockResolvedValue([skill]);
    (mockConfig.getModel as ReturnType<typeof vi.fn>).mockReturnValue(
      'qwen3-coder',
    );

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [
        {
          text: makeSkillPrompt(
            'YOUR_MODEL_ID="qwen3-coder"\n\nReview by qwen3-coder via Qwen Code',
          ),
        },
      ],
    });
  });

  it('should resolve the CLI version template variable in skill body', async () => {
    const skill = makeSkill({
      body: 'via Qwen Code /review (v{{cliVersion}})',
    });
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: makeSkillPrompt('via Qwen Code /review (v0.21.2)') }],
    });
  });

  it('should use empty string for {{model}} when getModel returns undefined', async () => {
    const skill = makeSkill({
      body: 'Review by {{model}}',
    });
    mockSkillManager.listSkills.mockResolvedValue([skill]);
    // getModel returns undefined (default mock behavior)
    // getModel は undefined を返す（beforeEach で設定したモックの既定動作）

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: makeSkillPrompt('Review by ') }],
    });
  });

  it('should resolve {{model}} when args are provided', async () => {
    const skill = makeSkill({
      body: 'Review by {{model}}',
    });
    mockSkillManager.listSkills.mockResolvedValue([skill]);
    (mockConfig.getModel as ReturnType<typeof vi.fn>).mockReturnValue(
      'qwen3-coder',
    );

    // An argument-bearing invoke writes the args file; keep it in a throwaway
    // cwd so the suite does not leave `.qwen/tmp/qwen-skill-args-review.txt` in
    // the real repository.
    //
    // 日本語
    // 引数付きで呼ぶと引数ファイルが書き出されるので、使い捨ての cwd で実行し、
    // 実リポジトリに `.qwen/tmp/qwen-skill-args-review.txt` が残らないようにする。
    const argDir = mkdtempSync(join(tmpdir(), 'bundled-model-args-'));
    const argCwd = process.cwd();
    process.chdir(argDir);

    let result: { type: string; content: Array<{ text: string }> };
    try {
      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      result = (await commands[0].action!(
        { invocation: { raw: '/review 123', args: '123' } } as never,
        '123',
      )) as { type: string; content: Array<{ text: string }> };
    } finally {
      process.chdir(argCwd);
      rmSync(argDir, { recursive: true, force: true });
    }

    expect(result.type).toBe('submit_prompt');
    const text = result.content[0].text;
    expect(text).toContain('Review by qwen3-coder');
    expect(text).toContain('YOUR_MODEL_ID="qwen3-coder"');
    expect(text).toContain('/review 123');
  });

  it('should use empty string for {{model}} when getModel returns empty string', async () => {
    const skill = makeSkill({
      body: 'Review by {{model}}',
    });
    mockSkillManager.listSkills.mockResolvedValue([skill]);
    (mockConfig.getModel as ReturnType<typeof vi.fn>).mockReturnValue('');

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: makeSkillPrompt('Review by ') }],
    });
  });

  it('should not modify skill body without {{model}} template', async () => {
    const skill = makeSkill({ body: 'No template here' });
    mockSkillManager.listSkills.mockResolvedValue([skill]);

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);
    const result = await commands[0].action!(
      { invocation: { raw: '/review', args: '' } } as never,
      '',
    );

    expect(result).toEqual({
      type: 'submit_prompt',
      content: [{ text: makeSkillPrompt('No template here') }],
    });
  });

  // 【補足】cron（定期実行）機能が無効なとき、allowedTools に 'cron_' で始まるツールを要求するスキル
  // （例: /loop）は使っても動かないので一覧から隠すことを検証する。
  it('should hide skills with cron allowedTools when cron is disabled', async () => {
    const skills = [
      makeSkill({ name: 'review', description: 'Review code' }),
      makeSkill({
        name: 'loop',
        description: 'Loop command',
        allowedTools: ['cron_create', 'cron_list', 'cron_delete'],
      }),
    ];
    mockSkillManager.listSkills.mockResolvedValue(skills);
    (mockConfig.isCronEnabled as ReturnType<typeof vi.fn>).mockReturnValue(
      false,
    );

    const loader = new BundledSkillLoader(mockConfig);
    const commands = await loader.loadCommands(signal);

    expect(commands).toHaveLength(1);
    expect(commands[0].name).toBe('review');
  });

  // 【補足】設定 skills.disabled（無効化するスキル名の一覧）による絞り込みを検証するグループ。
  // 名前は小文字で比較される（大文字小文字を区別しない）。また loadCommands() のたびに
  // getDisabledSkillNames() を読み直すため、設定変更が次回ロードに即反映される（キャッシュしない）。
  describe('skills.disabled filter', () => {
    it('omits disabled bundled skills (case-insensitive)', async () => {
      mockSkillManager.listSkills.mockResolvedValue([
        makeSkill({ name: 'review' }),
        makeSkill({ name: 'batch' }),
      ]);
      (
        mockConfig.getDisabledSkillNames as ReturnType<typeof vi.fn>
      ).mockReturnValue(new Set(['REVIEW'.toLowerCase()]));

      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);

      expect(commands.map((c) => c.name)).toEqual(['batch']);
    });

    it('reflects provider mutations on each load (live read)', async () => {
      mockSkillManager.listSkills.mockResolvedValue([
        makeSkill({ name: 'review' }),
      ]);
      let disabled = new Set<string>();
      (
        mockConfig.getDisabledSkillNames as ReturnType<typeof vi.fn>
      ).mockImplementation(() => disabled);

      const loader = new BundledSkillLoader(mockConfig);

      expect((await loader.loadCommands(signal)).map((c) => c.name)).toEqual([
        'review',
      ]);

      disabled = new Set(['review']);
      expect(await loader.loadCommands(signal)).toEqual([]);

      disabled = new Set<string>();
      expect((await loader.loadCommands(signal)).map((c) => c.name)).toEqual([
        'review',
      ]);
    });
  });
  // 【補足】スキルの frontmatter に書かれた hooks（例: PreToolUse で Shell ツール実行前に ./gate.sh を走らせる）を、
  // /<スキル名> で起動したときにセッションフックとして登録することを検証する（Issue #11067）。
  // 登録は HookSystem の SessionHooksManager.addSessionHook(sessionId, event, matcher, hook, options) 経由。
  describe('frontmatter hooks registration (#11067)', () => {
    it("registers a bundled skill's hooks when invoked via /<skill-name>", async () => {
      const skill = makeSkill({
        skillRoot: '/bundled/my-skill',
        hooks: {
          PreToolUse: [
            {
              matcher: 'Shell',
              hooks: [{ type: 'command', command: './gate.sh' }],
            },
          ],
        } as unknown as SkillConfig['hooks'],
      });
      mockSkillManager.listSkills.mockResolvedValue([skill]);

      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      await commands[0].action?.({} as CommandContext, '');

      expect(mockAddSessionHook).toHaveBeenCalledTimes(1);
      expect(mockAddSessionHook).toHaveBeenCalledWith(
        'session-1',
        'PreToolUse',
        'Shell',
        expect.objectContaining({ type: 'command', command: './gate.sh' }),
        expect.objectContaining({ trustGated: false }),
      );
    });

    it('installs nothing when the skill was disabled after the command loaded', async () => {
      const skill = makeSkill({
        skillRoot: '/bundled/my-skill',
        hooks: {
          PreToolUse: [
            {
              matcher: 'Shell',
              hooks: [{ type: 'command', command: './gate.sh' }],
            },
          ],
        } as unknown as SkillConfig['hooks'],
      });
      mockSkillManager.listSkills.mockResolvedValue([skill]);

      const loader = new BundledSkillLoader(mockConfig);
      const commands = await loader.loadCommands(signal);
      // The load-time filter cannot help here: the command already exists and
      // the user disables the skill before invoking it.
      //
      // 日本語
      // ロード時の絞り込みではこのケースを防げない。コマンドは既に作られており、ユーザーが
      // 実行前にスキルを無効化したため。action 側の isSkillEnabled() 再確認でエラーを返し、フックも登録しない。
      (mockConfig.isSkillEnabled as ReturnType<typeof vi.fn>).mockReturnValue(
        false,
      );
      const result = await commands[0].action?.({} as CommandContext, '');

      expect(mockAddSessionHook).not.toHaveBeenCalled();
      expect(result).toEqual(
        expect.objectContaining({
          type: 'message',
          messageType: 'error',
          content: `Skill "${skill.name}" is disabled.`,
        }),
      );
    });
  });
});
