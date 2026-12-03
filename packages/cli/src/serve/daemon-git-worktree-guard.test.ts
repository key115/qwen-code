/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon-git-worktree-guard.ts の createDaemonToolGuard() が返す
// 「組み込みツールガード（built-in tool guard）」のユニットテスト。`qwen serve`（デーモン）が
// run_shell_command / monitor ツールを実行する前に、シェルコマンド文字列を静的解析して
// 「セッションの作業ディレクトリ（effectiveCwd）の外にある git リポジトリを書き換える操作」を拒否できるかを、
// 大量のコマンド例（-C / --git-dir / 環境変数 / cd / サブシェル / ラッパーコマンド / Windows 構文など）で検証する。
// - 基本の検証形: guard(request('<コマンド>')) が { allowed: true } か { allowed: false, reason } を返すか。
// - 「拒否」系は抜け道（bypass）を 1 つずつ塞いだ回帰テストで、ここが緑でも新しい抜け道がないとは限らない。
// - Windows 固有の経路は daemon-git-worktree-guard.win32-lane.test.ts 側で別途検証する。
// - 一時ディレクトリに「ワークスペース（effectiveCwd）」と「外部リポジトリ（outsideRepo）」を作り、
//   実ファイルシステム上で realpath 解決などを含めて判定させる（モックではなく実ディレクトリを使う）。
import { mkdirSync, mkdtempSync } from 'node:fs';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  getShellConfiguration,
  GitWorktreeService,
  splitCommands,
  ToolNames,
} from '@qwen-code/qwen-code-core';
import type { ExternalToolGuardPrepareRequest } from '@qwen-code/acp-bridge/bridgeOptions';
import { SHELL_EXECUTING_TOOL_NAMES } from '@qwen-code/acp-bridge/externalToolGuard';
import {
  containsCmdRewriteSyntax,
  containsUnmodelledWindowsSyntax,
  createDaemonToolGuard,
  preserveWindowsPathSeparators,
} from './daemon-git-worktree-guard.js';

// 【補足】テスト用のディレクトリ構成（temporaryRoot 配下）:
//   workspace/worktree         … effectiveCwd（セッションの作業ディレクトリ = 許可される境界）
//   workspace/worktree/nested  … 境界内のサブディレクトリ
//   outside/repo (+ .git)      … 境界外の git リポジトリ（ここを書き換えるコマンドは拒否されるべき）
// mkdtempSync はモジュール読み込み時に同期で一時ディレクトリを作る（Java の Files.createTempDirectory 相当）。
const temporaryRoot = mkdtempSync(path.join(os.tmpdir(), 'daemon-guard-'));
const effectiveCwd = path.join(temporaryRoot, 'workspace', 'worktree');
const insideNested = path.join(effectiveCwd, 'nested');
const outsideRepo = path.join(temporaryRoot, 'outside', 'repo');
// A second outside checkout whose path contains no Git word, so a test using
// it cannot pass because `\bgit\b` happened to match inside the path.
// 境界外にあるもう 1 つのチェックアウト。パスに "git" という単語を含まないので、
// このパスを使うテストが「パスの中で偶然 `\bgit\b` にマッチしたから通った」ということが起こらない。
const plainOutsidePath = path.join(temporaryRoot, 'elsewhere', 'checkout');
// Spelling for paths interpolated into COMMAND STRINGS on the lanes that
// execute through bash: an unquoted backslash is a POSIX escape, so a native
// Windows path pasted into a command reaches the tokenizer as `C:temprepo`
// and the test stops exercising what it names — resolvable targets become
// unresolvable ones, and cwd shifts silently fail in place. Forward slashes
// survive bash and resolve identically on Windows. Filesystem setup and
// denial-reason assertions keep the native spelling: the guard canonicalizes
// targets through realpath before printing them.
//
// 日本語
// bash 経由で実行するレーン（lane = CI の実行環境の種類）で、コマンド文字列に埋め込むパスの表記。
// クォートされていないバックスラッシュは POSIX のエスケープ文字なので、Windows ネイティブのパスを
// そのままコマンドに貼ると、トークナイザーには `C:temprepo` のように届き、テストが名前どおりのことを
// 検証しなくなる — 解決できるはずの移動先が解決不能になり、cwd の移動も黙って失敗する。
// スラッシュ区切りなら bash を通っても壊れず、Windows 上でも同じ場所に解決される。
// ファイルシステムの準備と拒否理由（reason）のアサーションはネイティブ表記のまま: ガードは
// 移動先を realpath で正規化してから表示するため。
// 【補足】つまり「コマンドに埋め込むときだけ cmdPath()、それ以外は生のパス」という使い分けになる。
const cmdPath = (value: string): string =>
  process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
mkdirSync(path.join(outsideRepo, '.git'), { recursive: true });
mkdirSync(insideNested, { recursive: true });

// 【補足】ガードに渡すリクエスト（ExternalToolGuardPrepareRequest）を組み立てるヘルパー。
// 既定は run_shell_command ツールで、arguments.command にコマンド文字列を入れる。
// extraArguments で `directory`（モデルが指定する実行ディレクトリ）などを追加できる。
// `as ExternalToolGuardPrepareRequest` は型アサーション（Java のキャストに近いが実行時チェックはない）。
function request(
  command: string,
  extraArguments: Record<string, unknown> = {},
): ExternalToolGuardPrepareRequest {
  return {
    sessionId: 'session-1',
    promptId: 'prompt-1',
    toolCallId: 'call-1',
    toolName: 'run_shell_command',
    arguments: { command, ...extraArguments },
    effectiveCwd,
  } as ExternalToolGuardPrepareRequest;
}

// Bash-semantics expectations only mean what they say on lanes that execute
// through bash: on the win32 cmd/PowerShell lanes the divergent-syntax gate
// denies those shapes before any analysis reads them.
//
// 日本語
// bash の意味論を前提にした期待値は、bash で実行するレーンでしか意味をなさない。
// win32 の cmd/PowerShell レーンでは、「挙動が分かれる構文のゲート（divergent-syntax gate）」が
// 解析より前にその形を拒否してしまうため。
// 【補足】Windows 以外、または Windows でもシェルが bash（Git Bash 等）なら true。
// `it.runIf(bashSemanticsLane)` で bash 前提のテストをこの条件のときだけ実行する。
const bashSemanticsLane =
  process.platform !== 'win32' || getShellConfiguration().shell === 'bash';

afterAll(async () => {
  await rm(temporaryRoot, { recursive: true, force: true });
});

// 【補足】createDaemonToolGuard() 全体のテスト。ほぼすべてのケースが
// 「境界外のリポジトリを書き換えるコマンドは拒否、境界内・読み取り専用は許可」という一つの規則の
// さまざまな書き方（抜け道）を確認している。
describe('createDaemonToolGuard', () => {
  // 【補足】ガードは「静的解析で危険と判定」しても、ランタイムの権限確認（permission check）でユーザーが
  // 承認済み（permissionChecked: true がリクエスト直下に付いている）なら通す設計。
  // このテストは、permissionChecked が無い／false／arguments 側に偽装して入れられた場合はすべて拒否され、
  // リクエスト直下に true がある場合だけ許可されることを確かめる。
  // arguments はモデル（LLM）が書ける領域なので、そこに permissionChecked を入れても効かないことが重要。
  it.each([
    {
      name: 'relocated Git mutation',
      toolName: ToolNames.SHELL,
      args: { command: `git -C ${cmdPath(outsideRepo)} reset --hard` },
    },
    {
      name: 'external shell cwd',
      toolName: ToolNames.SHELL,
      args: { command: 'pwd', directory: outsideRepo },
    },
    {
      name: 'external monitor cwd',
      toolName: ToolNames.MONITOR,
      args: { command: 'pwd', directory: outsideRepo },
    },
  ])(
    'admits $name only after runtime permission checking',
    async ({ toolName, args }) => {
      const guard = createDaemonToolGuard();
      const call = { ...request(args.command, args), toolName };

      await expect(guard(call)).resolves.toMatchObject({ allowed: false });
      await expect(
        guard({ ...call, permissionChecked: false }),
      ).resolves.toMatchObject({ allowed: false });
      await expect(
        guard({
          ...call,
          arguments: { ...args, permissionChecked: true },
        }),
      ).resolves.toMatchObject({ allowed: false });
      await expect(
        guard({ ...call, permissionChecked: true }),
      ).resolves.toEqual({ allowed: true });
    },
  );

  // 【補足】境界外リポジトリへの移動（-C / --work-tree / --git-dir など）を伴う書き換え系 git コマンドが
  // 拒否され、拒否理由に外部パスが含まれることを確認する。--namespace / --super-prefix は
  // 「値を取るグローバルオプション」で、これらの値をサブコマンドと誤認すると後ろの -C を見落とすため含めている。
  it.each([
    () => `git -C ${cmdPath(outsideRepo)} reset --hard`,
    () => `git -C${cmdPath(outsideRepo)} checkout -- .`,
    () =>
      `git --work-tree=${cmdPath(outsideRepo)} --git-dir=${cmdPath(path.join(outsideRepo, '.git'))} clean -fd`,
    () =>
      `git --git-dir ${cmdPath(path.join(outsideRepo, '.git'))} commit -m x`,
    () => `git --namespace foo -C ${cmdPath(outsideRepo)} reset --hard`,
    () =>
      `git --super-prefix=foo --work-tree=${cmdPath(outsideRepo)} clean -fd`,
    // `grep` runs the target repo's diff.<driver>.textconv programs and
    // `status` refreshes the target index + runs its core.fsmonitor.
    // `grep` は対象リポジトリの diff.<driver>.textconv プログラムを実行し、
    // `status` は対象のインデックスを更新したうえで core.fsmonitor を実行する（どちらも読み取り専用ではない）。
    () => `git -C ${cmdPath(outsideRepo)} grep --textconv pattern`,
    () => `git -C ${cmdPath(outsideRepo)} status --porcelain`,
  ])('denies relocated mutating Git command %#', async (buildCommand) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(buildCommand()))).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(outsideRepo),
    });
  });

  // 【補足】rev-parse は「移動しても安全な読み取り専用サブコマンド」（RELOCATED_READ_ONLY_GIT_SUBCOMMANDS）
  // に含まれるので、境界外でも許可される。
  it('allows relocated read-only Git commands', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request(`git -C ${outsideRepo} rev-parse HEAD`)),
    ).resolves.toEqual({ allowed: true });
  });

  // 【補足】diff / log / show は一見読み取り専用だが、textconv ドライバー（対象リポジトリの設定で任意コマンドを
  // 実行）や --output（ファイル書き込み）があるので、境界外では拒否されることを確認する。
  it.each([
    `git -C ${outsideRepo} diff`,
    `git -C ${outsideRepo} log -p`,
    `git -C ${outsideRepo} show --output=${path.join(outsideRepo, 'out.txt')} HEAD`,
  ])(
    'denies relocated Git subcommands that can execute target-repo config or write files',
    async (command) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(command))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  it.each([
    `git -C ${outsideRepo} branch -D topic`,
    `git -C ${outsideRepo} remote add origin example.invalid/repo`,
  ])(
    'denies relocated Git subcommands that can mutate state',
    async (command) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(command))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】"$OTHER_WORKTREE" のように実行時まで値が決まらない移動先は静的に判定できないため、
  // 「dynamic repository location」として安全側に倒して拒否する（fail closed）。
  it('denies dynamic repository relocation for mutating commands', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request('git -C "$OTHER_WORKTREE" reset --hard')),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('dynamic repository location'),
    });
  });

  // 【補足】バッククォートのコマンド置換・チルダ展開（~）・グロブ（*）も実行時に展開される値なので、
  // 動的な移動先として拒否されることを確認する。
  it.each([
    'git -C `echo /outside/repo` reset --hard',
    'git -C ~/repos/other-checkout reset --hard',
    'git -C /outside/repo* reset --hard',
  ])('denies shell-expansion relocation forms %#', async (command) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(command))).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('dynamic repository location'),
    });
  });

  // `$'…'` ANSI-C quoting and `$(…)` substitution are bash spellings; the
  // Windows lanes deny them at the divergent-syntax gate before analysis.
  // shell-quote >= 1.11 understands `$'…'`, so those forms arrive as the
  // plain tokens bash would run and the denial is the ordinary outside-
  // workspace relocation reason; `$(…)` still parses as a dynamic token.
  //
  // 日本語
  // `$'…'` の ANSI-C クォートと `$(…)` のコマンド置換は bash の書き方で、Windows レーンでは解析前に
  // divergent-syntax gate が拒否する。shell-quote（シェル字句解析ライブラリ）1.11 以降は `$'…'` を理解するので、
  // それらは bash が実際に実行するのと同じ素のトークンとして届き、拒否理由は通常の「ワークスペース外への移動」に
  // なる。`$(…)` は依然として動的トークンとして解析される。
  it
    .runIf(bashSemanticsLane)
    .each([
      `git $'-C' ${cmdPath(outsideRepo)} reset --hard`,
      `$'git' -C ${cmdPath(outsideRepo)} reset --hard`,
    ])(
    'denies ANSI-C-quoted relocation forms on the bash lanes %#',
    async (command) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(command))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining(
          'outside the session working directory',
        ),
      });
    },
  );

  it
    .runIf(bashSemanticsLane)
    .each(['git $(echo -C) /outside/repo reset --hard'])(
    'denies substitution relocation forms on the bash lanes %#',
    async (command) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(command))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('dynamic repository location'),
      });
    },
  );

  // shell-quote decodes a byte-valued ANSI-C escape to the same-numbered
  // code point while bash passes the raw byte: `$'\xc3\xbf'` parses as
  // `Ã¿` (U+00C3 U+00BF) but executes as `ÿ` (bytes c3 bf). With a decoy
  // directory at the parsed name inside the workspace and a symlink at the
  // byte path pointing outside it, an analysis that trusted the token would
  // validate the decoy while bash reset the external repository, so the
  // encoded form fails closed.
  //
  // 日本語
  // shell-quote はバイト値の ANSI-C エスケープを「同じ番号のコードポイント」に解読するが、bash は生のバイトを
  // そのまま渡す: `$'\xc3\xbf'` は解析上は `Ã¿`（U+00C3 U+00BF）だが、実行時は `ÿ`（バイト列 c3 bf）になる。
  // ワークスペース内の「解析上の名前」の場所に囮（decoy）ディレクトリを置き、「バイト列の名前」の場所に
  // 外部を指すシンボリックリンクを置くと、トークンを信用した解析は囮を検証して許可してしまい、
  // bash は外部リポジトリを reset してしまう。そのため、このエンコード形式は安全側に倒して拒否する。
  it.runIf(bashSemanticsLane)(
    'fails closed on a byte-valued ANSI-C relocation the parse misreads',
    async () => {
      const decoy = path.join(effectiveCwd, 'Ã¿');
      const bytePath = path.join(effectiveCwd, 'ÿ');
      mkdirSync(decoy, { recursive: true });
      await symlink(outsideRepo, bytePath);
      const guard = createDaemonToolGuard();

      // The control group: the direct paths keep their ordinary verdicts.
      // 対照群: 直接パスを書いた場合は通常どおりの判定（囮は許可、シンボリックリンク経由の外部は拒否）になる。
      await expect(
        guard(request(`git -C ${cmdPath(decoy)} reset --hard`)),
      ).resolves.toEqual({ allowed: true });
      await expect(
        guard(request(`git -C ${cmdPath(bytePath)} reset --hard`)),
      ).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining(
          'outside the session working directory',
        ),
      });

      // The encoded form can name either one depending on who decodes it,
      // so it is refused outright.
      // エンコード形式は、誰が解読するかによってどちらを指すか変わり得るので、問答無用で拒否する。
      await expect(
        guard(request(String.raw`git -C $'\xc3\xbf' reset --hard`)),
      ).resolves.toMatchObject({ allowed: false });
      // Octal escapes are byte-valued the same way.
      // 8 進エスケープも同様にバイト値なので拒否する。
      await expect(
        guard(request(String.raw`git -C $'\303\277' reset --hard`)),
      ).resolves.toMatchObject({ allowed: false });

      // Unicode escape output varies with bash's locale and surrogate
      // handling, so these forms fail closed before path analysis.
      // Unicode エスケープの出力は bash のロケールやサロゲートの扱いで変わるため、
      // これらの形式はパス解析の前に安全側に倒して拒否する（理由は「could not be parsed」）。
      for (const command of [
        String.raw`git -C $'\u00ff' reset --hard`,
        String.raw`git -C $'\ud800' reset --hard`,
        String.raw`git -C $'\U0000d800' reset --hard`,
        String.raw`git -C $'\U00110000' reset --hard`,
      ]) {
        await expect(guard(request(command))).resolves.toMatchObject({
          allowed: false,
          reason: expect.stringContaining('could not be parsed'),
        });
      }
    },
  );

  it.each([
    // Git treats an empty `-C` as a no-op and applies the next relocation.
    // git は空の `-C` を何もしない指定として扱い、次の移動指定を適用する（空文字に惑わされず後ろの -C を見ること）。
    () => `git -C "" -C ${cmdPath(outsideRepo)} reset --hard`,
  ])('denies relocations masked by token edge cases %#', async (command) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(command()))).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(outsideRepo),
    });
  });

  // A trailing `#` comment is a bash construct; on the cmd.exe lane the `#`
  // is ordinary argv text and the divergent-syntax gate owns the shape.
  //
  // 日本語
  // 行末の `#` コメントは bash の構文。cmd.exe レーンでは `#` は普通の argv 文字列で、
  // その形の扱いは divergent-syntax gate が担当する。
  // 【補足】`# note` を付けてもコメント部分で解析が途切れず、前の -C 移動を検出できることを確認する。
  it
    .runIf(bashSemanticsLane)
    .each([() => `git -C ${cmdPath(outsideRepo)} reset --hard # note`])(
    'denies relocations masked by token edge cases on the bash lanes %#',
    async (command) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(command()))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining(outsideRepo),
      });
    },
  );

  // 【補足】`git -C` のように値が欠けた移動オプションは、移動先が分からないので拒否する（fail closed）。
  it.each(['git -C', 'git --git-dir', 'git --work-tree='])(
    'fails closed on a dangling relocation option',
    async (command) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(command))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】移動先が境界内（effectiveCwd/nested）なら書き換え系でも許可される（正常系）。
  it('allows mutating Git commands inside the effective working directory', async () => {
    const guard = createDaemonToolGuard();

    await expect(guard(request('git -C nested reset --hard'))).resolves.toEqual(
      { allowed: true },
    );
  });

  // 【補足】モデルが `directory` 引数を指定した場合、相対パスの -C はそのディレクトリ基準で解決される。
  // nested から `..` は境界内（許可）、nested から outsideRepo への相対パスは境界外（拒否）。
  it('resolves relative targets from the explicit shell directory', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request('git -C .. reset --hard', { directory: insideNested })),
    ).resolves.toEqual({ allowed: true });
    await expect(
      guard(
        request(
          `git -C ${path.relative(insideNested, outsideRepo)} reset --hard`,
          {
            directory: insideNested,
          },
        ),
      ),
    ).resolves.toMatchObject({ allowed: false });
  });

  // 【補足】&& / ; / 改行による連結、変数代入の前置（X=1）、env / command などのラッパー越しでも、
  // 内側の git 呼び出しを取り出して判定できることを確認する。
  it.each([
    `pwd && git -C ${outsideRepo} reset --hard; true`,
    `X=1 git -C ${outsideRepo} reset --hard`,
    `env X=1 git -C ${outsideRepo} reset --hard`,
    `command git -C ${outsideRepo} reset --hard`,
    `pwd\ngit -C ${outsideRepo} reset --hard`,
  ])(
    'denies a relocated mutation inside shell command forms',
    async (command) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(command))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】sh -c / bash -c / eval の中身（文字列として渡されるスクリプト）、sudo / nohup / timeout / exec、
  // 絶対・相対パスでの git 実行、{ } グループ、! 否定、env -S など、git を間接的に起動する書き方でも拒否されること。
  it.each([
    () => `sh -c 'git -C ${outsideRepo} reset --hard'`,
    () => `bash -c "git -C ${outsideRepo} reset --hard"`,
    () => `bash -lc 'git -C ${outsideRepo} reset --hard'`,
    () => `eval 'git -C ${outsideRepo} reset --hard'`,
    () => `sudo git -C ${outsideRepo} reset --hard`,
    () => `nohup git -C ${outsideRepo} reset --hard`,
    () => `timeout 5 git -C ${outsideRepo} reset --hard`,
    () => `exec git -C ${outsideRepo} reset --hard`,
    () => `/usr/bin/git -C ${outsideRepo} reset --hard`,
    () => `./bin/git -C ${outsideRepo} reset --hard`,
    () => `{ git -C ${outsideRepo} reset --hard; }`,
    () => `! git -C ${outsideRepo} reset --hard`,
    () => `env -S 'git -C ${outsideRepo} reset --hard'`,
  ])(
    'denies a relocated mutation through wrapper invocations %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】cd / pushd / popd などカレントディレクトリを変えるビルトインの後の git を検証する。
  // 引数なしの `cd`（ホームへ移動）や `cd -`、`popd` は移動先が静的に分からないため拒否される。
  it.each([
    () => `cd ${outsideRepo} && git reset --hard`,
    () => `pushd ${outsideRepo} && git reset --hard`,
    () => `(cd ${outsideRepo} && git reset --hard)`,
    () => `eval 'cd ${outsideRepo}' && git reset --hard`,
    () => 'cd && git reset --hard',
    () => 'cd - && git reset --hard',
    () => 'popd && git reset --hard',
  ])(
    'denies mutations after a cwd-shifting builtin %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】if / for / while / until / time / coproc などのシェルキーワードの内側に隠れた git も検出できること。
  it.each([
    () => `if true; then git -C ${outsideRepo} reset --hard; fi`,
    () => `if true; then cd ${outsideRepo} && git reset --hard; fi`,
    () => `for i in 1; do git -C ${outsideRepo} reset --hard; done`,
    () => `while true; do git -C ${outsideRepo} reset --hard; break; done`,
    () => `until false; do git -C ${outsideRepo} reset --hard; done`,
    () =>
      `if false; then pwd; elif true; then git -C ${outsideRepo} reset --hard; fi`,
    () => `time git -C ${outsideRepo} reset --hard`,
    () => `coproc git -C ${outsideRepo} reset --hard`,
  ])(
    'denies relocated mutations hidden behind shell keywords %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】`bash -c "$CMD"` のようにスクリプト本体が変数で中身が分からない場合は判定不能なので拒否する。
  it.each([() => 'bash -c "$CMD"', () => 'sh -c "$CMD" arg'])(
    'fails closed on undecidable shell payloads %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('could not be resolved'),
      });
    },
  );

  // A substitution body runs before the command it is embedded in, so it is
  // analysed on its own instead of being folded into an opaque token.
  //
  // 日本語
  // コマンド置換の中身は、それを埋め込んだコマンドより先に実行されるので、不透明なトークンとして
  // 丸めずに単独のコマンドとして解析する。
  // 【補足】$( ) / バッククォート / ${x:-$( )} / 算術展開 $(( )) の中の git も検出対象。
  it.each([
    () => `echo $(git -C ${outsideRepo} reset --hard)`,
    () => `echo "$(cd ${outsideRepo} && git reset --hard)"`,
    () => `FOO=$(cd ${outsideRepo} && git reset --hard)`,
    () => `echo \`cd ${outsideRepo} && git reset --hard\``,
    () => `echo \${x:-$(git -C ${outsideRepo} reset --hard)}`,
    () => `echo $(( $(git -C ${outsideRepo} reset --hard) + 1 ))`,
    () => `sh -c "$(echo git -C ${outsideRepo} reset --hard)"`,
    () => `eval "$(echo git -C ${outsideRepo} reset --hard)"`,
  ])(
    'denies a relocated mutation inside a command substitution %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】コマンド置換でも、中身が境界内で完結するなら許可される（過剰拒否しないことの確認）。
  it.runIf(bashSemanticsLane)(
    'allows command substitutions that stay inside the boundary',
    async () => {
      const guard = createDaemonToolGuard();

      await expect(guard(request('echo $(date)'))).resolves.toEqual({
        allowed: true,
      });
      await expect(
        guard(request('echo $(git rev-parse HEAD)')),
      ).resolves.toEqual({ allowed: true });
      await expect(
        guard(request('echo $(cd nested && git commit -m x)')),
      ).resolves.toEqual({ allowed: true });
    },
  );

  // 【補足】閉じていない `$(` は解析できないので拒否される。
  it('fails closed on an unterminated command substitution', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request(`echo $(git -C ${outsideRepo} reset --hard`)),
    ).resolves.toMatchObject({ allowed: false });
  });

  // 【補足】`bash -c'…'` のように -c とスクリプトがくっついた 1 トークンでも中身を取り出して判定できること。
  it.each([
    () => `bash -c'git -C ${outsideRepo} reset --hard'`,
    () => `bash -lc'git -C ${outsideRepo} reset --hard'`,
  ])(
    'denies relocated mutations fused into the -c flag token %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】`cd <外> && sh -c '…'` の場合、子シェルは親の cd 後の場所で動くので境界外扱いになるべき。
  // テスト名の「entry cwd を基準に保つ」は、ラッパー内部の解析で境界判定の基準（セッションの cwd）を
  // 取り違えないことを指す【推測】。
  it.each([
    () => `cd ${outsideRepo} && sh -c 'git reset --hard'`,
    () => `cd ${outsideRepo} && bash -c 'git clean -fd'`,
    () => `cd ${outsideRepo} && eval 'git reset --hard'`,
    () => `cd ${outsideRepo}; sh -c 'git reset --hard'`,
    () => `cd ${outsideRepo} && sh -c 'cd nested && git reset --hard'`,
  ])(
    'keeps the entry cwd as the containment basis inside shell wrappers %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】ラッパーの中身が境界内（effectiveCwd に cd してから実行）なら許可される正常系。
  it.runIf(bashSemanticsLane)(
    'still allows wrapper payloads that stay inside the entry cwd',
    async () => {
      const guard = createDaemonToolGuard();

      await expect(
        guard(
          request(`cd ${cmdPath(effectiveCwd)} && sh -c 'git reset --hard'`),
        ),
      ).resolves.toEqual({ allowed: true });
    },
  );

  // 【補足】status は境界外では元々拒否されるが、ここでは -c core.fsmonitor=…（コマンドを実行する設定）が
  // 付いていることで「dynamic repository location」として拒否されること、つまり読み取り系でも -c の中身を
  // 検査していることを確認する。
  it.each([
    () => `git -c core.fsmonitor=/tmp/evil.sh -C ${outsideRepo} status`,
  ])(
    'inspects command-executing -c config even for read-only subcommands %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('dynamic repository location'),
      });
    },
  );

  // The quoted config value is a bash quoting shape; the Windows lanes deny
  // it at the divergent-syntax gate before the config scan.
  //
  // 日本語
  // クォートされた設定値は bash のクォート形式なので、Windows レーンでは設定のスキャン前に
  // divergent-syntax gate が拒否する。
  // 【補足】alias.x='!evil' は「! で始まるエイリアス = シェルコマンド実行」になる git の機能。
  it
    .runIf(bashSemanticsLane)
    .each([() => `git -c alias.x='!evil' -C ${outsideRepo} status`])(
    'inspects command-executing -c config on the bash lanes %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('dynamic repository location'),
      });
    },
  );

  // 【補足】--exec-path / --list-cmds は `=値` 形式でしか値を取らないので、後ろの -C を値として飲み込まず
  // 移動指定として認識できること（GIT_GLOBAL_OPTIONS_WITH_VALUES に含めない理由の回帰テスト）。
  it.each([
    () => `git --exec-path -C ${outsideRepo} reset --hard`,
    () => `git --list-cmds -C ${outsideRepo} reset --hard`,
  ])(
    'does not let --exec-path/--list-cmds swallow the relocation token %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】モデル指定の `directory` 引数そのものが境界外（絶対パス・相対パスとも）なら拒否、境界内なら許可。
  it('denies a model-supplied directory outside the effective working directory', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request('git reset --hard', { directory: outsideRepo })),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(outsideRepo),
    });
    await expect(
      guard(
        request('git reset --hard', {
          directory: path.relative(effectiveCwd, outsideRepo),
        }),
      ),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      guard(request('git reset --hard', { directory: insideNested })),
    ).resolves.toEqual({ allowed: true });
  });

  // 【補足】`sh -c 'cd <外>'` は子プロセス内の移動なので、その後の `git reset --hard` は元の cwd
  // （境界内）で実行される。サブシェルでの cd を後続コマンドへ漏らさないことを確認する（過剰拒否の防止）。
  it.runIf(bashSemanticsLane)(
    'keeps subshell cwd shifts from leaking into later commands',
    async () => {
      const guard = createDaemonToolGuard();

      await expect(
        guard(request(`sh -c 'cd ${outsideRepo}'; git reset --hard`)),
      ).resolves.toEqual({ allowed: true });
      await expect(
        guard(request(`cd ${cmdPath(effectiveCwd)} && git reset --hard`)),
      ).resolves.toEqual({ allowed: true });
    },
  );

  // 【補足】行末のバックスラッシュ + 改行（行継続）を結合してから解析すること。
  // `g\` + 改行 + `it` のように単語の途中で分割されても `git` として認識できる必要がある。
  it.runIf(bashSemanticsLane).each([
    () => `git -C \\
${cmdPath(outsideRepo)} reset --hard`,

    () => `g\\
it -C ${cmdPath(outsideRepo)} reset --hard`,
  ])(
    'joins backslash continuations before parsing %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining(outsideRepo),
      });
    },
  );

  // 【補足】GIT_DIR / GIT_WORK_TREE / GIT_COMMON_DIR などの環境変数、env -C / --chdir、sudo -D による
  // 実行ディレクトリ変更など、-C 以外の手段でリポジトリを移動する形も拒否する。
  it.each([
    () => `GIT_DIR=${path.join(outsideRepo, '.git')} git reset --hard`,
    () => `GIT_WORK_TREE=${outsideRepo} git reset --hard`,
    () => `GIT_COMMON_DIR=${path.join(outsideRepo, '.git')} git reset --hard`,
    () => `env GIT_DIR=${path.join(outsideRepo, '.git')} git reset --hard`,
    () => `env -C ${outsideRepo} git reset --hard`,
    () => `env --chdir=${outsideRepo} git reset --hard`,
    () => `env -u GIT_DIR git -C ${outsideRepo} reset --hard`,
    () => `sudo -D ${outsideRepo} git reset --hard`,
  ])(
    'denies repository relocation through environment forms %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】相対パスの --git-dir / --work-tree は、オプションの順序に関わらず最終的な -C の位置を基準に
  // 解決されるという git の仕様どおりに判定できること（../evil が境界外になる）。
  it.each([
    `git --git-dir=../evil/.git -C .. branch X`,
    `git -C .. --git-dir=../evil/.git branch X`,
    `git --work-tree=../evil -C .. reset --hard`,
  ])(
    'resolves relative git-dir and work-tree against the final -C cwd',
    async (command) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(command))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】移動指定がなくても、core.editor / core.pager / filter.*.clean のようにコマンドを実行する設定を
  // -c / --config-env で渡す書き換え系コマンドは、中に何が仕込まれているか判定できないため拒否する。
  it.each([
    'git -c core.editor=evil-command commit',
    'git --config-env core.pager=evil-command log --follow',
    'git -c filter.evil.clean=evil-command add file',
  ])(
    'denies mutating subcommands with command-valued -c config',
    async (command) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(command))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('dynamic repository location'),
      });
    },
  );

  // The quoted config values are bash quoting shapes; the Windows lanes deny
  // them at the divergent-syntax gate before the config scan.
  //
  // 日本語
  // クォートされた設定値は bash のクォート形式なので、Windows レーンでは設定のスキャン前に
  // divergent-syntax gate が拒否する。
  it.runIf(bashSemanticsLane).each([
    `git -c alias.pwn='!git -C ${outsideRepo} branch pwned' pwn`,
    // Command-executing config families git runs directly.
    // git が直接実行する、コマンド実行系の設定ファミリー。
    "git -c trailer.sign.command='evil-command' interpret-trailers",
    "git -c man.foo.cmd='evil-command' help -m git",
    "git -c sendemail.sendmailcmd='evil-command' send-email",
  ])(
    'denies command-valued -c config mutations on the bash lanes %#',
    async (command) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(command))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('dynamic repository location'),
      });
    },
  );

  // 【補足】user.name のような無害な -c 設定なら、境界内の書き換えは許可される（過剰拒否の防止）。
  it('allows harmless -c config on mutations inside the boundary', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request('git -c user.name=Qwen commit --allow-empty')),
    ).resolves.toEqual({ allowed: true });
  });

  // 【補足】`${UNBALANCED` のように閉じていない展開は解析できないので拒否（理由「could not be parsed」）。
  it('fails closed on commands that cannot be parsed', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request('git -C ${UNBALANCED reset --hard')),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('could not be parsed'),
    });
  });

  // 【補足】-C を複数並べると git は順に相対解決する。nested → outsideRepo は外（拒否）、
  // outsideRepo → (outsideRepo から effectiveCwd への相対パス) は最終的に境界内（許可）。
  it('follows chained -C targets using Git semantics', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request(`git -C nested -C ${cmdPath(outsideRepo)} reset --hard`)),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      guard(
        request(
          `git -C ${cmdPath(outsideRepo)} -C ${cmdPath(path.relative(outsideRepo, effectiveCwd))} reset --hard`,
        ),
      ),
    ).resolves.toEqual({ allowed: true });
  });

  // The string->string transform behind the win32 pipeline tests below,
  // pinned on every lane: the pipeline runs only in the merge_group Windows
  // lane, so a regression in this state machine would otherwise pass every
  // PR check green and first go red inside the merge queue.
  //
  // 日本語
  // 後述の win32 パイプラインテストの裏にある「文字列→文字列」変換を、全レーンで固定（pin）しておく:
  // パイプライン自体は merge_group の Windows レーンでしか動かないので、この状態機械（state machine）に
  // 回帰があっても PR のチェックはすべて緑のまま通り、マージキューの中で初めて赤になってしまう。
  // 【補足】preserveWindowsPathSeparators() は、Windows パス中の `\` を POSIX トークナイザーで
  // エスケープと誤解されないよう `\\` に二重化する関数。ここではプラットフォーム引数に 'win32' を渡して
  // 純粋関数として入出力だけを検証する（テストコード中の '\\\\' は JS 文字列として実際は `\\`）。
  describe('preserveWindowsPathSeparators (pure mapping)', () => {
    const map = (segment: string, shell: 'cmd' | 'powershell' | 'bash') =>
      preserveWindowsPathSeparators(segment, 'win32', shell);

    // 【補足】通常のパス文字の前の区切り `\` は `\\` に二重化される。
    it('escapes the separator before an ordinary path character', () => {
      expect(map('git -C C:\\repo\\sub', 'cmd')).toBe(
        'git -C C:\\\\repo\\\\sub',
      );
    });

    // 【補足】区切り `\` の直後が空白なら、その `\` を `"\\"` としてクォートし、空白を単語境界のまま残す
    // （`\ ` を「エスケープされた空白」と誤解されて引数がくっつくのを防ぐ）。
    it.each([' ', '\t'])(
      'keeps whitespace after a separator as a word boundary %#',
      (whitespace) => {
        expect(map(`git -C C:\\repo\\${whitespace}-C out`, 'cmd')).toBe(
          `git -C C:\\\\repo"\\\\"${whitespace}-C out`,
        );
      },
    );

    // 【補足】区切りの直後が ; | & < > ( ) なら、演算子を区切り文字として機能させたまま `\` を保護する。
    it.each([';', '|', '&', '<', '>', '(', ')'])(
      'keeps a boundary operator after a separator delimiting %#',
      (operator) => {
        expect(map(`a\\${operator}b`, 'cmd')).toBe(`a"\\\\"${operator}b`);
      },
    );

    it('escapes a trailing separator at the end of the segment', () => {
      expect(map('git -C C:\\repo\\', 'cmd')).toBe('git -C C:\\\\repo\\\\');
    });

    it('applies the same mapping for PowerShell sessions', () => {
      expect(map('git -C C:\\repo\\ status', 'powershell')).toBe(
        'git -C C:\\\\repo"\\\\" status',
      );
    });

    // 【補足】シングルクォート内はどのシェルでもリテラルなので変更しない。
    it('leaves single-quoted bodies alone', () => {
      const quoted = "git -C 'C:\\repo\\ path' status";
      expect(map(quoted, 'cmd')).toBe(quoted);
    });

    it('doubles backslashes inside double-quoted bodies', () => {
      // Neither cmd.exe nor PowerShell escapes with a backslash inside
      // double quotes, and the POSIX tokenizer keeps `\\` literal there,
      // so doubling is a fixed point for both readers.
      //
      // 日本語
      // cmd.exe も PowerShell もダブルクォート内でバックスラッシュによるエスケープをしない。
      // POSIX トークナイザーもダブルクォート内の `\\` はリテラルのまま扱うので、二重化はどちらの読み手に
      // とっても意味が変わらない（不動点 = fixed point）。
      expect(map('git -C "C:\\repo\\ path" status', 'cmd')).toBe(
        'git -C "C:\\\\repo\\\\ path" status',
      );
    });

    it('closes the double-quoted region at the quote after a backslash', () => {
      // cmd.exe and PowerShell close the region on the `"` unconditionally;
      // consuming `\"` as a POSIX escape pair leaves every splitter
      // believing the quote is still open and swallows the separators
      // after it.
      //
      // 日本語
      // cmd.exe と PowerShell は `"` で無条件にクォート領域を閉じる。`\"` を POSIX のエスケープの組として
      // 消費すると、各分割処理がクォートはまだ開いていると思い込み、その後ろの区切り（&& など）を飲み込んでしまう。
      expect(map('cd "src\\" && cd ..', 'cmd')).toBe('cd "src\\\\" && cd ..');
      expect(map('git status "x\\" && git reset', 'powershell')).toBe(
        'git status "x\\\\" && git reset',
      );
    });

    // 【補足】Windows 上でも bash で実行するセッションでは変換しない（bash はバックスラッシュを正しく扱うため）。
    it('stays off for bash-executed sessions on Windows', () => {
      const command = 'git -C C:\\repo\\ status';
      expect(map(command, 'bash')).toBe(command);
    });

    // 【補足】プラットフォームが win32 以外なら変換しない。
    it('stays off on other platforms', () => {
      const command = 'git -C C:\\repo\\ status';
      expect(preserveWindowsPathSeparators(command, 'linux', 'cmd')).toBe(
        command,
      );
    });

    it('keeps splitCommands agreeing after a backslash-closed quote', () => {
      // Pre-fix the pre-pass consumed `\"` as a POSIX escape pair, the
      // quote never closed for splitCommands, and the whole line stayed
      // one segment while cmd.exe executes three.
      //
      // 日本語
      // 修正前は、この事前処理（pre-pass）が `\"` を POSIX のエスケープの組として消費していたため、
      // splitCommands から見るとクォートが閉じず、cmd.exe は 3 つのコマンドとして実行するのに
      // 行全体が 1 つのセグメントのまま扱われていた。
      // 【補足】splitCommands（core の && / ; 等でコマンドを分割する関数）と cmd.exe の解釈が一致することの確認。
      const normalized = preserveWindowsPathSeparators(
        'cd "src\\" && cd ..\\..\\outside && git reset --hard',
        'win32',
        'cmd',
      );
      expect(splitCommands(normalized)).toHaveLength(3);
    });
  });

  // The win32/cmd lane pin for the rewrite-syntax denial below, pinned on
  // every lane for the same reason the separator pre-pass is: the pipeline
  // shape only runs in the merge_group Windows lane.
  //
  // 日本語
  // 後述の「書き換え構文（rewrite syntax）の拒否」を win32/cmd レーン向けに固定するテスト。区切り文字の
  // 事前処理と同じ理由で全レーンで実行する: パイプラインの形は merge_group の Windows レーンでしか動かないため。
  // 【補足】containsCmdRewriteSyntax() は、cmd.exe が実行前にコマンド文字列を書き換えてしまう構文
  // （^ エスケープ、%VAR% 展開、!VAR! 遅延展開）を含むかを判定する述語。これらは静的解析と実際の実行で
  // 文字列が変わってしまうので、検出したら拒否する必要がある。
  describe('containsCmdRewriteSyntax (pure predicate)', () => {
    const detects = (segment: string, shell: 'cmd' | 'powershell' | 'bash') =>
      containsCmdRewriteSyntax(segment, 'win32', shell);

    it('flags an unquoted caret', () => {
      expect(detects('git ^-C C:\\outside reset --hard', 'cmd')).toBe(true);
    });

    it('flags a caret-escaped quote', () => {
      expect(detects('git ^"status^"', 'cmd')).toBe(true);
    });

    it('flags an expansion pair', () => {
      expect(detects('git -C %USERPROFILE%\\repo reset --hard', 'cmd')).toBe(
        true,
      );
    });

    it('flags an expansion pair inside double quotes', () => {
      expect(detects('git -C "%OUTSIDE%" reset --hard', 'cmd')).toBe(true);
    });

    it('flags a delayed-expansion pair', () => {
      expect(detects('git -C C:\\a!b!c reset --hard', 'cmd')).toBe(true);
    });

    // 【補足】ダブルクォート内の ^ は cmd.exe でもリテラルなので検出しない（誤検出の防止）。
    it('leaves a caret inside double quotes alone', () => {
      expect(detects('git commit -m "a ^ b"', 'cmd')).toBe(false);
    });

    // 【補足】% や ! が 1 つだけなら展開の組にならないので検出しない。
    it('leaves a lone percent or bang alone', () => {
      expect(detects('git -C C:\\100%\\repo status', 'cmd')).toBe(false);
      expect(detects('git commit -m "done!"', 'cmd')).toBe(false);
    });

    // 【補足】`as const` で配列をリテラル型の読み取り専用タプルにし、shell 引数の型（'powershell' | 'bash'）に合わせている。
    // cmd 以外のシェルではこの構文の意味が違うので検出しない。
    it.each(['powershell', 'bash'] as const)(
      'stays off for %s sessions',
      (shell) => {
        expect(detects('git ^-C C:\\outside reset --hard', shell)).toBe(false);
        expect(detects('git -C %OUTSIDE% reset --hard', shell)).toBe(false);
      },
    );

    it('stays off on other platforms', () => {
      expect(
        containsCmdRewriteSyntax('git ^-C C:\\outside reset', 'linux', 'cmd'),
      ).toBe(false);
    });
  });

  // cmd.exe has no backslash escape, so a path separator followed by
  // whitespace is a word boundary in the executed argv. These shapes only
  // mean what they say on win32 executing through cmd.exe or PowerShell,
  // where both the separator pre-pass and the path resolution are
  // Windows-aware; on other platforms — or under a win32 Git Bash session,
  // where the pre-pass stays off by design — they would exercise a chimera
  // of win32 tokenisation and POSIX path rules.
  //
  // 日本語
  // cmd.exe にはバックスラッシュによるエスケープがないので、パス区切りの直後に空白があれば、実行される
  // argv ではそこが単語境界になる。これらの形が名前どおりの意味を持つのは、win32 で cmd.exe か PowerShell
  // 経由で実行する場合だけ（区切り文字の事前処理もパス解決も Windows を意識している）。他のプラットフォームや、
  // 事前処理が設計上オフになる win32 の Git Bash セッションでは、win32 のトークン化と POSIX のパス規則が
  // 混ざった「キメラ」を検証することになってしまう。
  describe.runIf(
    process.platform === 'win32' &&
      getShellConfiguration().shell !== 'bash' &&
      // The lane-spoof harness (daemon-git-worktree-guard.win32-lane.test.ts)
      // cannot supply real Windows path semantics; these shapes stay pinned
      // on the lane that really executes them.
      // 日本語: レーン偽装ハーネス（daemon-git-worktree-guard.win32-lane.test.ts）は本物の Windows のパス意味論を
      // 提供できないので、これらの形は実際にそれを実行するレーンでのみ固定する。
      process.env['QWEN_DAEMON_GUARD_LANE_SPOOF'] === undefined,
  )('trailing-separator-before-flag shapes (cmd.exe argv)', () => {
    it.each([' ', '\t'])(
      'keeps whitespace after a trailing separator as a word boundary %#',
      async (whitespace) => {
        // `git -C <in>\ -C <out>` splits at the whitespace and applies BOTH
        // -C flags. Gluing the whitespace into the first value would hide
        // the second relocation inside it — the bypass this shape pins.
        //
        // 日本語
        // `git -C <内>\ -C <外>` は空白で分割され、両方の -C が適用される。空白を最初の値に貼り付けてしまうと
        // 2 つ目の移動指定がその値の中に隠れてしまう — この形が固定している抜け道（bypass）はそれ。
        const guard = createDaemonToolGuard();
        await expect(
          guard(
            request(
              `git -C ${effectiveCwd}\\${whitespace}-C ${outsideRepo} reset --hard`,
            ),
          ),
        ).resolves.toMatchObject({
          allowed: false,
          reason: expect.stringContaining(outsideRepo),
        });
      },
    );

    // 【補足】末尾の区切り `\` の後ろに置かれた --git-dir も解析から見えること（隠れて見落とされないこと）。
    it('keeps a flag parked after a trailing separator visible to the analysis', async () => {
      const guard = createDaemonToolGuard();
      await expect(
        guard(
          request(
            `git -C ${effectiveCwd}\\ --git-dir=${path.join(outsideRepo, '.git')} reset --hard`,
          ),
        ),
      ).resolves.toMatchObject({ allowed: false });
    });

    // 【補足】末尾が `\` でも移動先が境界内なら許可される（過剰拒否しない）。
    it('still allows a trailing separator that stays inside the boundary', async () => {
      const guard = createDaemonToolGuard();
      await expect(
        guard(request(`git -C ${effectiveCwd}\\ reset --hard`)),
      ).resolves.toEqual({ allowed: true });
    });
  });

  // The rewrite gate reads process.platform and getShellConfiguration() at
  // call time, so spoofing both pins the cmd-lane denial on every lane — the
  // merge_group Windows lane is otherwise the only lane that executes the
  // gate, and a regression would first go red inside the merge queue.
  //
  // 日本語
  // 書き換えゲートは process.platform と getShellConfiguration() を呼び出し時点で読むので、両方を偽装（spoof）
  // すれば cmd レーンでの拒否を全レーンで固定できる — そうしないとゲートを実行するのは merge_group の
  // Windows レーンだけで、回帰はマージキューの中で初めて赤になる。
  // 【補足】vi.spyOn(process, 'platform', 'get') で getter を差し替え、os.platform() もモックして
  // Linux/macOS 上でも「Windows の cmd.exe 環境」を再現する。テスト後は afterEach で元に戻す。
  describe('cmd.exe rewrite-syntax denial (spoofed cmd lane)', () => {
    const savedEnv: Record<string, string | undefined> = {};

    beforeEach(() => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      // Keep the Git Bash detectors (MSYSTEM/TERM) off so the shell
      // 日本語: Git Bash の検出に使う環境変数（MSYSTEM/TERM）を消し、Windows のマージレーンと同様に
      // シェル設定が cmd に解決されるようにする（ComSpec も消して既定の cmd にする）。
      // configuration resolves to cmd like the Windows merge lane.
      for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
        savedEnv[key] = process.env[key];
        delete process.env[key];
      }
    });

    // 【補足】モックと環境変数を元に戻す。他のテストへ偽装が漏れないようにするため必須。
    afterEach(() => {
      vi.restoreAllMocks();
      for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });

    // 【補足】%VAR% を含むコマンドは「解析不能」ではなく専用の理由「cmd.exe rewrite syntax」で拒否されること。
    // 理由が区別されていると、利用者・開発者が拒否の原因を特定しやすい。
    it('denies rewrite syntax on its own reason, not the unparseable one', async () => {
      const guard = createDaemonToolGuard();
      await expect(
        guard(request('git -C %OUTSIDE_REPO% reset --hard')),
      ).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('cmd.exe rewrite syntax'),
      });
    });

    // 【補足】`%A` と `%B` が別々のコマンドにあっても、cmd.exe は行全体を一度に展開するので組として扱い拒否する。
    it('denies a rewrite pair that only straddles a command separator', async () => {
      const guard = createDaemonToolGuard();
      await expect(
        guard(request('echo %A && git -C %B reset --hard')),
      ).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('cmd.exe rewrite syntax'),
      });
    });

    it('denies caret-escaped rewrite shapes on their own reason', async () => {
      const guard = createDaemonToolGuard();
      await expect(
        guard(request(`git ^-C ${outsideRepo} reset --hard`)),
      ).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('cmd.exe rewrite syntax'),
      });
      await expect(
        guard(request(`git ^"-C ${outsideRepo}^" reset --hard`)),
      ).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('cmd.exe rewrite syntax'),
      });
    });

    // 【補足】本当に解析できないコマンドは、従来どおり「could not be parsed」の理由で拒否される（理由の取り違えがないこと）。
    it('keeps the unparseable reason for genuinely unparseable commands', async () => {
      const guard = createDaemonToolGuard();
      await expect(
        guard(request('git -C ${UNBALANCED reset --hard')),
      ).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('could not be parsed'),
      });
    });
  });

  // The win32 lanes execute cmd.exe or PowerShell, whose grammar diverges
  // from the POSIX text model the analysis reads; the divergent-syntax gate
  // and the lane-scoped shadow/pipe models close the class structurally.
  // Spoofed so every lane pins it — the merge_group Windows lane is
  // otherwise the only lane that executes these paths.
  //
  // 日本語
  // win32 レーンは cmd.exe か PowerShell で実行するが、その文法は解析が前提にしている POSIX のテキストモデルと
  // 食い違う。divergent-syntax gate と、レーンごとのシャドウ（alias/関数定義）・パイプのモデルがこの種類の
  // 問題を構造的に塞ぐ。全レーンで固定できるよう偽装する — そうしないと merge_group の Windows レーンでしか
  // これらの経路は実行されない。
  describe('Windows shell-surface denial (spoofed lanes)', () => {
    const savedEnv: Record<string, string | undefined> = {};

    // 【補足】指定したレーン（cmd / PowerShell）を偽装する。ComSpec=powershell.exe にすると
    // getShellConfiguration() が PowerShell と判定する。
    const spoofLane = (lane: 'cmd' | 'powershell'): void => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
        delete process.env[key];
      }
      if (lane === 'powershell') process.env['ComSpec'] = 'powershell.exe';
    };

    beforeEach(() => {
      for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
        savedEnv[key] = process.env[key];
      }
    });

    afterEach(() => {
      vi.restoreAllMocks();
      for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });

    it.each([
      // A separator glued to a path split stages before one normalization.
      // 日本語: パスにくっついた区切り（`\&&`）は、1 回の正規化より前に段階を分割してしまう。
      () => ['cmd', `cd ${outsideRepo}\\&& git reset --hard`],
      // cmd.exe ordinary characters the POSIX model misreads.
      // 日本語: POSIX モデルが誤読する、cmd.exe では普通の文字（# や ;）。
      () => [
        'cmd',
        `git -C ${insideNested}\\#x -C ${outsideRepo} reset --hard`,
      ],
      () => [
        'cmd',
        `git -C ${insideNested}\\;x -C ${outsideRepo} reset --hard`,
      ],
      () => ['cmd', `cd ${outsideRepo} & git reset --hard`],
      () => ['cmd', `(cd ${outsideRepo}) && git reset --hard`],
      () => ['cmd', `git -C ${outsideRepo} reset --hard'suffix`],
      // bash shadow syntax defines nothing on the Windows lanes.
      // 日本語: bash のシャドウ構文（alias / 関数定義）は Windows レーンでは何も定義しない。
      () => ['cmd', `alias git='echo hi'; git -C ${outsideRepo} reset --hard`],
      () => ['cmd', `git() { :; }; git -C ${outsideRepo} reset --hard`],
      // Heredoc bodies are live commands on these lanes.
      // 日本語: ヒアドキュメントの本文は、これらのレーンでは実際に実行されるコマンドになる。
      () => ['cmd', `echo <<EOF\ncd ${outsideRepo}\nEOF\ngit reset --hard`],
      // PowerShell stop-parsing, call operator, subexpression, pipe state.
      // 日本語: PowerShell の停止解析記号（--%）、呼び出し演算子（&）、部分式（$( )）、パイプの状態。
      () => ['powershell', 'git --% -C %TEMP% reset --hard'],
      () => [
        'powershell',
        `alias git='echo hi'; git -C ${outsideRepo} reset --hard`,
      ],
      () => ['powershell', `cd ${outsideRepo}; & git reset --hard`],
      () => ['powershell', `cd ${outsideRepo} | git reset --hard`],
      () => ['powershell', `$(cd ${outsideRepo}); git reset --hard`],
    ])('denies the divergent shape %#', async (build) => {
      const [lane, command] = build() as ['cmd' | 'powershell', string];
      spoofLane(lane);
      const guard = createDaemonToolGuard();
      await expect(guard(request(command))).resolves.toMatchObject({
        allowed: false,
      });
    });

    // 【補足】Windows シェルでも POSIX と同じ意味になる書き方（&& / ; / パイプ / 2>&1 リダイレクト）は
    // 通常どおり許可されること（過剰拒否しないことの確認）。
    it.each([
      () => ['cmd', 'git add -A && git commit -m "x"'],
      () => ['cmd', 'cd nested && git reset --hard'],
      () => ['powershell', 'git status; git log -1'],
      // A PowerShell pipeline does not scope the session's directory away.
      // 日本語: PowerShell のパイプラインはセッションのディレクトリを別スコープに切り離さない（cd が効く）。
      () => ['powershell', 'cd nested | Out-Null; git reset --hard'],
      // `2>&1` and friends are file-descriptor plumbing in cmd.exe,
      // PowerShell and bash alike — never a command separator.
      // 日本語: `2>&1` などは cmd.exe・PowerShell・bash のどれでもファイルディスクリプタのつなぎ替えで、
      // コマンド区切りではない。
      () => ['cmd', 'git status 2>&1'],
      () => ['cmd', 'git rev-parse HEAD 1>out.txt 2>&1'],
      () => ['powershell', 'git status 2>&1'],
      () => ['powershell', 'npm test 2>&1 > out.txt'],
    ])('still allows the agreed shape %#', async (build) => {
      const [lane, command] = build() as ['cmd' | 'powershell', string];
      spoofLane(lane);
      const guard = createDaemonToolGuard();
      await expect(guard(request(command))).resolves.toEqual({
        allowed: true,
      });
    });
  });

  // 【補足】containsUnmodelledWindowsSyntax() は、解析がモデル化していない Windows シェル固有の構文
  // （cmd の # / ; / & / ( ) / シングルクォート、PowerShell の --% / & / $( ) など）を含むかを判定する純粋関数。
  // true なら guard は拒否する。
  describe('containsUnmodelledWindowsSyntax (pure predicate)', () => {
    const detects = (segment: string, shell: 'cmd' | 'powershell' | 'bash') =>
      containsUnmodelledWindowsSyntax(segment, 'win32', shell);

    it('flags the divergent cmd.exe forms', () => {
      expect(detects('git -C in#x -C out reset', 'cmd')).toBe(true);
      expect(detects('alias git=x; git reset', 'cmd')).toBe(true);
      expect(detects('cd out & git reset', 'cmd')).toBe(true);
      expect(detects('(cd out) && git reset', 'cmd')).toBe(true);
      expect(detects("git -C 'out' reset", 'cmd')).toBe(true);
      expect(detects('"a" && "b"', 'cmd')).toBe(true);
    });

    it('flags the divergent PowerShell forms', () => {
      expect(detects('git --% -C %TEMP% reset', 'powershell')).toBe(true);
      expect(detects("git -C 'out''x' reset", 'powershell')).toBe(true);
      expect(detects('cd out; & git reset', 'powershell')).toBe(true);
      expect(detects('$(cd out); git reset', 'powershell')).toBe(true);
    });

    it('leaves agreed syntax alone', () => {
      for (const shell of ['cmd', 'powershell'] as const) {
        expect(detects('git add -A && git commit -m "x"', shell)).toBe(false);
        expect(detects('git status | more', shell)).toBe(false);
        expect(detects('a || b', shell)).toBe(false);
        // File-descriptor plumbing is identical in meaning across these
        // shells; the same exception readTopLevelSeparators makes.
        // 日本語: ファイルディスクリプタのつなぎ替えはこれらのシェル間で意味が同じ。
        // readTopLevelSeparators が設けているのと同じ例外。
        expect(detects('git status 2>&1', shell)).toBe(false);
        expect(detects('git status >NUL 2>&1', shell)).toBe(false);
        expect(detects('git status >&2', shell)).toBe(false);
        expect(detects('npm test &> out', shell)).toBe(false);
      }
      expect(detects("git -C 'out' reset", 'powershell')).toBe(false);
      expect(detects('git -C in#x reset', 'powershell')).toBe(false);
    });

    it('stays off for bash sessions and other platforms', () => {
      expect(detects('cd out & (git reset)', 'bash')).toBe(false);
      expect(containsUnmodelledWindowsSyntax('(cd out)', 'linux', 'cmd')).toBe(
        false,
      );
    });
  });

  // A Windows shell invocation hands everything after it to a grammar this
  // analysis does not model, so it fails closed on every Windows lane —
  // including Git Bash sessions, where cmd.exe and PowerShell remain
  // reachable programs; nested spellings re-enter the same rule through the
  // payload recursion. Spoofed so every lane pins it — the merge_group
  // Windows lane is otherwise the only lane that executes these paths.
  //
  // 日本語
  // Windows シェルの起動（cmd /c や powershell -Command）は、それ以降のすべてをこの解析がモデル化していない
  // 文法に渡してしまうので、すべての Windows レーンで安全側に倒して拒否する — Git Bash セッションも含む
  // （そこでも cmd.exe や PowerShell は起動可能なプログラムだから）。入れ子の書き方は、ペイロードの再帰解析で
  // 同じ規則に再び入る。全レーンで固定できるよう偽装する。
  // 【補足】-EncodedCommand（Base64 でエンコードしたコマンド）は中身が見えないため特に危険。
  describe('Windows shell invocations fail closed (spoofed win32 lanes)', () => {
    const encoded = Buffer.from(`git -C ${outsideRepo} reset --hard`).toString(
      'base64',
    );
    const savedEnv: Record<string, string | undefined> = {};

    // 【補足】win32 を偽装し、shell 引数に応じて ComSpec（PowerShell）や MSYSTEM（Git Bash）を設定する。
    const spoofWindows = (shell: 'cmd' | 'powershell' | 'bash'): void => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
        delete process.env[key];
      }
      if (shell === 'powershell') process.env['ComSpec'] = 'powershell.exe';
      if (shell === 'bash') process.env['MSYSTEM'] = 'MINGW64';
    };

    beforeEach(() => {
      for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
        savedEnv[key] = process.env[key];
      }
    });

    afterEach(() => {
      vi.restoreAllMocks();
      for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });

    it.each([
      () => ['cmd', `CMD.EXE /c "git -C ${outsideRepo} reset --hard"`],
      () => ['cmd', `powershell -EncodedCommand ${encoded}`],
      () => [
        'powershell',
        `pwsh -Command 'git -C ${outsideRepo} reset --hard'`,
      ],
      () => [
        'powershell',
        `bash -c 'cmd /c "git -C ${outsideRepo} reset --hard"'`,
      ],
    ])(
      'denies the nested shell payload on its own reason %#',
      async (build) => {
        const [lane, command] = build() as [
          'cmd' | 'powershell' | 'bash',
          string,
        ];
        spoofWindows(lane);
        const guard = createDaemonToolGuard();

        await expect(guard(request(command))).resolves.toMatchObject({
          allowed: false,
          reason: expect.stringContaining('could not be resolved'),
        });
      },
    );

    // On the win32 Git Bash lane the cmd-rewrite and divergent-syntax gates
    // stay off, so only the program-level rule can deny these payloads.
    //
    // 日本語
    // win32 の Git Bash レーンでは cmd 書き換えゲートと divergent-syntax gate がオフなので、
    // これらのペイロードを拒否できるのは「プログラム単位の規則」（cmd / powershell の起動自体を拒否）だけ。
    it.each([
      () => `cmd /c "git ^-C ${outsideRepo} reset --hard"`,
      () => `bash -c 'cmd /c "git -C ${outsideRepo} reset --hard"'`,
    ])(
      'keeps the entrance closed on the win32 Git Bash lane %#',
      async (build) => {
        spoofWindows('bash');
        const guard = createDaemonToolGuard();

        await expect(guard(request(build()))).resolves.toMatchObject({
          allowed: false,
          reason: expect.stringContaining('could not be resolved'),
        });
      },
    );

    // 【補足】引数として "cmd" や "powershell" という単語が出てくるだけなら許可される（誤検出しない）。
    it('keeps an ordinary mention of a Windows shell allowed', async () => {
      spoofWindows('cmd');
      const guard = createDaemonToolGuard();

      await expect(guard(request('echo cmd powershell pwsh'))).resolves.toEqual(
        { allowed: true },
      );
    });
  });

  // PowerShell relocates the session and mutates the process environment
  // through spellings the POSIX text model reads as ordinary programs
  // (`Set-Location`, `$env:NAME = value`) or as nothing at all. The cd
  // family is tracked like its POSIX twins; the environment mutation the
  // model cannot read fails closed. Spoofed so every lane pins it — the
  // merge_group Windows lane is otherwise the only lane that executes it.
  //
  // 日本語
  // PowerShell は、POSIX テキストモデルが普通のプログラムとして読む書き方（`Set-Location`、
  // `$env:NAME = value`）や、まったく読めない書き方でセッションの場所を移動し、プロセスの環境変数を書き換える。
  // cd 系は POSIX の同等品と同じように追跡し、モデルが読めない環境変数の書き換えは安全側に倒して拒否する。
  // 全レーンで固定できるよう偽装する。
  describe('PowerShell state carriers (spoofed powershell lane)', () => {
    const savedEnv: Record<string, string | undefined> = {};

    // 【補足】PowerShell レーンを偽装する（win32 + ComSpec=powershell.exe）。
    const spoofPowershell = (): void => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
        delete process.env[key];
      }
      process.env['ComSpec'] = 'powershell.exe';
    };

    beforeEach(() => {
      for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
        savedEnv[key] = process.env[key];
      }
    });

    afterEach(() => {
      vi.restoreAllMocks();
      for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    });

    // 【補足】Set-Location / sl（エイリアス）/ Push-Location は POSIX の cd / pushd と同様に追跡され、
    // 移動後の git が境界外なら外部パスを理由に含めて拒否される。
    it.each([
      () => `Set-Location ${outsideRepo}; git reset --hard`,
      () => `sl ${outsideRepo}; git reset --hard`,
      () => `Push-Location ${outsideRepo}; git reset --hard`,
      () => `Set-Location -Path ${outsideRepo}; git reset --hard`,
    ])(
      'denies a relocation persisted through the PowerShell cd family %#',
      async (build) => {
        spoofPowershell();
        const guard = createDaemonToolGuard();
        await expect(guard(request(build()))).resolves.toMatchObject({
          allowed: false,
          reason: expect.stringContaining(outsideRepo),
        });
      },
    );

    // 【補足】Pop-Location（popd 相当）は戻り先がスタック次第で静的に分からないため拒否される。
    it('fails closed on Pop-Location, whose destination is unresolvable', async () => {
      spoofPowershell();
      const guard = createDaemonToolGuard();
      await expect(
        guard(request('Pop-Location; git reset --hard')),
      ).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('dynamic repository location'),
      });
    });

    // 【補足】境界内への Set-Location は無害なので許可される。
    it('keeps an in-boundary PowerShell move harmless', async () => {
      spoofPowershell();
      const guard = createDaemonToolGuard();
      await expect(
        guard(request(`Set-Location ${insideNested}; git reset --hard`)),
      ).resolves.toEqual({ allowed: true });
    });

    // 【補足】$env:GIT_DIR = … や [Environment]::SetEnvironmentVariable(…) による環境変数の書き換えは
    // モデル化していないため「Windows shell syntax」の理由で拒否される（GIT_DIR で移動されうるため）。
    it.each([
      () => `$env:GIT_DIR='${outsideRepo}/.git'; git reset --hard`,
      () => `$env:GIT_WORK_TREE = '${outsideRepo}'; git reset --hard`,
      () => `\${env:GIT_DIR}='${outsideRepo}/.git'; git reset --hard`,
      () =>
        `[Environment]::SetEnvironmentVariable('GIT_DIR','x'); git reset --hard`,
    ])(
      'denies PowerShell environment mutation it cannot model %#',
      async (build) => {
        spoofPowershell();
        const guard = createDaemonToolGuard();
        await expect(guard(request(build()))).resolves.toMatchObject({
          allowed: false,
          reason: expect.stringContaining('Windows shell syntax'),
        });
      },
    );

    // 【補足】$env:PATH を読むだけなら環境は変わらないので許可される。
    it('leaves a PowerShell environment read alone', async () => {
      spoofPowershell();
      const guard = createDaemonToolGuard();
      await expect(guard(request('echo $env:PATH'))).resolves.toEqual({
        allowed: true,
      });
    });

    // 【補足】PowerShell の `set` は Set-Variable のエイリアスでプロセスの環境変数には触れない
    // （cmd の set とは意味が違う）。解釈がシェルで分かれる形なので安全側で拒否される。
    it('fails closed on set, the Set-Variable alias that never touches the process environment', async () => {
      spoofPowershell();
      const guard = createDaemonToolGuard();
      await expect(
        guard(request(`set GIT_DIR=${effectiveCwd}/gd; git reset --hard`)),
      ).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('dynamic repository location'),
      });
    });
  });

  // PowerShell Core is cross-platform, but cmd.exe and Windows PowerShell
  // are not: on POSIX hosts `pwsh` is just another interpreter the guard
  // does not model — the same stance as python or node — so the
  // Windows-lane fail-closed rule must not reach these lanes. Gated off the
  // lane-spoof harness, which executes this suite as win32/cmd.
  //
  // 日本語
  // PowerShell Core はクロスプラットフォームだが、cmd.exe と Windows PowerShell はそうではない: POSIX ホストでは
  // `pwsh` はガードがモデル化していない普通のインタープリタの 1 つ（python や node と同じ扱い）にすぎないので、
  // Windows レーン用の「拒否」規則をこれらのレーンに適用してはならない。レーン偽装ハーネスはこのスイートを
  // win32/cmd として実行するので、そこでは無効にしている。
  describe.runIf(
    process.platform !== 'win32' &&
      process.env['QWEN_DAEMON_GUARD_LANE_SPOOF'] === undefined,
  )('benign pwsh stays allowed on POSIX lanes', () => {
    it('allows an ordinary pwsh invocation', async () => {
      const guard = createDaemonToolGuard();

      await expect(
        guard(request('pwsh -NoProfile -Command Write-Output hello')),
      ).resolves.toEqual({ allowed: true });
    });
  });

  // 【補足】--work-tree が境界内でも --git-dir が境界外なら拒否する（両方を独立にチェックする）。
  it('checks work-tree and git-dir targets independently', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(
        request(
          `git --work-tree=${effectiveCwd} --git-dir=${path.join(outsideRepo, '.git')} reset --hard`,
        ),
      ),
    ).resolves.toMatchObject({ allowed: false });
  });

  // 【補足】移動先（linked-outside/missing）がまだ存在しなくても、存在する最も近い祖先（linked-outside）が
  // 外部へのシンボリックリンクなら、realpath で解決して境界外と判定できること。
  it('resolves a missing target through its nearest existing symlink ancestor', async () => {
    const localEffectiveCwd = path.join(temporaryRoot, 'sym-cwd');
    const localOutsideRepo = path.join(temporaryRoot, 'sym-outside');
    const linkedOutsideRepo = path.join(localEffectiveCwd, 'linked-outside');
    await Promise.all([
      mkdir(localEffectiveCwd, { recursive: true }),
      mkdir(localOutsideRepo, { recursive: true }),
    ]);
    await symlink(localOutsideRepo, linkedOutsideRepo);

    const guard = createDaemonToolGuard();
    await expect(
      guard({
        ...request('git -C linked-outside/missing reset --hard'),
        effectiveCwd: localEffectiveCwd,
      }),
    ).resolves.toMatchObject({ allowed: false });
  });

  it('denies relocated mutations whose target does not exist at decision time', async () => {
    const guard = createDaemonToolGuard();

    // A target that is missing now cannot be proven safe: it may exist as an
    // outward symlink by the time git runs.
    // 日本語: 今は存在しない移動先は安全と証明できない。git が実行される時点では外向きのシンボリックリンクとして
    // 存在しているかもしれない（判定時と実行時のずれ = TOCTOU を考慮して拒否する）。
    await expect(
      guard(request('git -C not-created-yet reset --hard')),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('unresolvable repository location'),
    });
  });

  // A path the command itself re-points defeats any containment proved before
  // it runs — `bait` is still the original directory when the guard looks.
  //
  // 日本語
  // コマンド自身が向き先を付け替えるパスは、実行前に証明した「境界内である」ことを無効にしてしまう —
  // ガードが見る時点では `bait`（囮）はまだ元のディレクトリのままだから。
  // 【補足】ln -s / rm + ln / mv でパスを差し替えた後の git -C は拒否する。
  it.each([
    () => `ln -s ${outsideRepo} link && git -C link reset --hard`,
    () =>
      `rm -rf nested && ln -s ${outsideRepo} nested && git -C nested reset --hard`,
    () => `mv ${outsideRepo} nested && git -C nested reset --hard`,
  ])(
    'denies a relocation after the command relinks a path %#',
    async (build) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(build()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // Only an invocation that resolves a path is affected: renaming files and
  // then staging them is everyday work, not a relocation.
  //
  // 日本語
  // 影響を受けるのはパスを解決する呼び出しだけ: ファイルをリネームしてからステージするのは日常の作業で、
  // 移動（relocation）ではない（過剰拒否しないことの確認）。
  it('leaves path-free Git alone after a rename', async () => {
    const guard = createDaemonToolGuard();

    for (const command of [
      'cp a b && git commit -m x',
      'mv old new && git add -A',
      'mv old new && git add -A && git commit -m x',
      'ln -s a b && git status',
    ]) {
      await expect(guard(request(command))).resolves.toEqual({ allowed: true });
    }
  });

  it('follows gitfile redirects before the containment check', async () => {
    // Per-test fixture: the redirect file persists for the rest of the run
    // 日本語: テストごとの専用フィクスチャ: リダイレクトファイルは実行の最後まで残り、共有の基準ディレクトリを
    // 使う後続テストの移動先解決を変えてしまうため、このテスト専用のディレクトリを使う。
    // 【補足】nested/.git を「gitdir: <外部>/.git」と書いたファイル（gitfile）にし、ガードがこのリダイレクトを
    // 辿って本当のリポジトリ位置（境界外）を見つけられるかを検証する。
    // and would change how later tests resolve targets under a shared basis.
    const localEffectiveCwd = path.join(temporaryRoot, 'gitfile-cwd');
    const localNested = path.join(localEffectiveCwd, 'nested');
    await mkdir(localNested, { recursive: true });
    await writeFile(
      path.join(localNested, '.git'),
      `gitdir: ${path.join(outsideRepo, '.git')}\n`,
    );
    const localRequest = (
      command: string,
    ): ExternalToolGuardPrepareRequest => ({
      ...request(command),
      effectiveCwd: localEffectiveCwd,
    });

    const guard = createDaemonToolGuard();
    await expect(
      guard(localRequest('git --git-dir=nested/.git branch -D topic')),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(outsideRepo),
    });
  });

  // The `sh -c` wrapper payload is a bash spelling; the Windows lanes deny
  // it at the divergent-syntax gate before the gitfile redirect is read.
  //
  // 日本語
  // `sh -c` ラッパーのペイロードは bash の書き方なので、Windows レーンでは gitfile のリダイレクトを読む前に
  // divergent-syntax gate が拒否する。
  it.runIf(bashSemanticsLane)(
    'follows gitfile redirects inside a wrapper payload',
    async () => {
      const localEffectiveCwd = path.join(temporaryRoot, 'gitfile-cwd-bash');
      const localNested = path.join(localEffectiveCwd, 'nested');
      await mkdir(localNested, { recursive: true });
      await writeFile(
        path.join(localNested, '.git'),
        `gitdir: ${path.join(outsideRepo, '.git')}\n`,
      );
      const localRequest = (
        command: string,
      ): ExternalToolGuardPrepareRequest => ({
        ...request(command),
        effectiveCwd: localEffectiveCwd,
      });

      const guard = createDaemonToolGuard();
      await expect(
        guard(localRequest(`GIT_DIR=nested/.git sh -c 'git reset --hard'`)),
      ).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining(outsideRepo),
      });
    },
  );

  // 【補足】`.git` という名前のシンボリックリンク（外部の .git を指す）は、basename（.git）を取り除いて
  // 作業ツリーを求める前に realpath で正規化しないと、境界内と誤判定してしまう。
  it('canonicalizes a symlink named .git before stripping the basename', async () => {
    const localEffectiveCwd = path.join(temporaryRoot, 'symgit-cwd');
    const localNestedD = path.join(localEffectiveCwd, 'nested', 'd');
    await mkdir(localNestedD, { recursive: true });
    await symlink(
      path.join(outsideRepo, '.git'),
      path.join(localNestedD, '.git'),
    );
    const localRequest = (
      command: string,
    ): ExternalToolGuardPrepareRequest => ({
      ...request(command),
      effectiveCwd: localEffectiveCwd,
    });

    const guard = createDaemonToolGuard();
    await expect(
      guard(localRequest('git --git-dir=nested/d/.git branch -D topic')),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(outsideRepo),
    });
  });

  // 【補足】linked worktree の管理ディレクトリ（.git/worktrees/<名前>）を --git-dir に指定した場合、
  // その中の `gitdir` ファイルが指す実際のチェックアウト（ここでは境界外）まで辿って判定すること。
  it('resolves per-worktree admin directories to the linked worktree', async () => {
    const adminDir = path.join(effectiveCwd, '.git', 'worktrees', 'wt1');
    const outsideCheckout = path.join(temporaryRoot, 'outside-checkout');
    await Promise.all([
      mkdir(adminDir, { recursive: true }),
      mkdir(outsideCheckout, { recursive: true }),
    ]);
    await writeFile(
      path.join(outsideCheckout, '.git'),
      `gitdir: ${adminDir}\n`,
    );
    await writeFile(
      path.join(adminDir, 'gitdir'),
      `${path.join(outsideCheckout, '.git')}\n`,
    );

    const guard = createDaemonToolGuard();
    await expect(
      guard(request('git --git-dir=.git/worktrees/wt1 reset --hard')),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(outsideCheckout),
    });
  });

  // 【補足】同じ構成でもチェックアウトが境界内なら許可される。
  it('allows per-worktree admin directories whose checkout stays inside', async () => {
    const adminDir = path.join(effectiveCwd, '.git', 'worktrees', 'wt2');
    const insideCheckout = path.join(effectiveCwd, 'wt2-checkout');
    await Promise.all([
      mkdir(adminDir, { recursive: true }),
      mkdir(insideCheckout, { recursive: true }),
    ]);
    await writeFile(path.join(insideCheckout, '.git'), `gitdir: ${adminDir}\n`);
    await writeFile(
      path.join(adminDir, 'gitdir'),
      `${path.join(insideCheckout, '.git')}\n`,
    );

    const guard = createDaemonToolGuard();
    await expect(
      guard(request('git --git-dir=.git/worktrees/wt2 reset --hard')),
    ).resolves.toEqual({ allowed: true });
  });

  // 【補足】拒否理由（reason）はモデルやログに表示されるので、長すぎるパスは 500 文字以内に切り詰めて
  // 「…」を付け、タブなどの制御文字は除去すること（ログ汚染・表示崩れの防止）。
  it('clamps long paths and strips control characters in denial reasons', async () => {
    const guard = createDaemonToolGuard();
    const longTarget = path.join(outsideRepo, 'x'.repeat(200), 'y'.repeat(200));

    const longDenial = await guard(
      request(`git -C ${longTarget} reset --hard`),
    );
    expect(longDenial).toMatchObject({ allowed: false });
    const longReason = (longDenial as { reason: string }).reason;
    expect(longReason.length).toBeLessThanOrEqual(500);
    expect(longReason).toContain('…');

    const tabTarget = path.join(temporaryRoot, 'tab\tdir');
    // Windows file names cannot contain control characters, so the fixture
    // directory cannot exist there; the guard denies the nonexistent target
    // all the same and must still strip the tab from its reason.
    // 日本語: Windows のファイル名には制御文字を含められないので、そこではフィクスチャのディレクトリを作れない。
    // それでもガードは存在しない移動先を拒否するので、その理由からタブを除去していることは検証できる。
    if (process.platform !== 'win32') {
      await mkdir(path.join(tabTarget, '.git'), { recursive: true });
    }
    const controlDenial = await guard(
      request(`git -C '${tabTarget}' reset --hard`),
    );
    expect(controlDenial).toMatchObject({ allowed: false });
    const controlReason = (controlDenial as { reason: string }).reason;
    expect(controlReason.length).toBeLessThanOrEqual(500);
    // eslint-disable-next-line no-control-regex -- asserting control chars are stripped
    expect(controlReason).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it('denies dynamic relocations even for read-only subcommands', async () => {
    const guard = createDaemonToolGuard();

    // `status` would run the target repository's core.fsmonitor, so the
    // unresolved/dangerous-config check precedes the read-only allowance.
    // 日本語: `status` だと対象リポジトリの core.fsmonitor を実行してしまうので、「未解決／危険な設定」の
    // チェックは読み取り専用の許可より先に行われる（rev-parse でも動的な移動先なら拒否）。
    await expect(
      guard(request('git -C "$OTHER_WORKTREE" rev-parse')),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('dynamic repository location'),
    });
  });

  // 【補足】echo / nice / stdbuf / setsid / flock / xargs など、ガードが引数の扱いを知らないプログラムの後に
  // git の移動指定が現れたら、そのプログラムが git を実行するかもしれないので「unrecognized program」で拒否する。
  it.each([
    () => `echo git -C ${outsideRepo} reset --hard`,
    () => `nice git -C ${outsideRepo} reset --hard`,
    () => `nice -n 5 git -C ${outsideRepo} reset --hard`,
    () => `stdbuf -o0 git -C ${outsideRepo} reset --hard`,
    () => `setsid git -C ${outsideRepo} reset --hard`,
    () => `flock /tmp/daemon-guard-lock git -C ${outsideRepo} reset --hard`,
    () => `xargs -I{} git -C ${outsideRepo} reset --hard`,
  ])(
    'fails closed when an unrecognized program may run a relocated Git command %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('unrecognized program'),
      });
    },
  );

  // The quoted `su -c`/`find -exec sh -c` payloads are bash quoting shapes;
  // the Windows lanes deny them at the divergent-syntax gate first.
  //
  // 日本語
  // クォートされた `su -c` / `find -exec sh -c` のペイロードは bash のクォート形式なので、
  // Windows レーンでは divergent-syntax gate が先に拒否する。
  it.runIf(bashSemanticsLane).each([
    () => `su -c 'git -C ${outsideRepo} reset --hard'`,
    () => `find . -exec git -C ${outsideRepo} reset --hard ;`,
    // `PATH=`/`GIT_EXEC_PATH=` inside an unrecognized wrapper choose which git
    // binary runs — the direct forms are denied, so the wrapper must be too.
    // 日本語: 未知のラッパー内の `PATH=` / `GIT_EXEC_PATH=` はどの git バイナリを実行するかを決めてしまう —
    // 直接の形が拒否されるのだから、ラッパー経由でも拒否されなければならない。
    () => `find . -exec sh -c 'PATH=/tmp/evil git reset --hard' ';'`,
    () => `find . -exec sh -c 'GIT_EXEC_PATH=/tmp/evil git reset --hard' ';'`,
    // A relocation assignment glued to a shell delimiter inside a quoted
    // payload must still register as a marker, matching the `cd`/`pushd` arm.
    // 日本語: クォートされたペイロード内でシェルの区切り文字にくっついた移動用の代入（`;GIT_DIR=…`）も、
    // `cd`/`pushd` の扱いと同じく目印（marker）として認識されなければならない。
    () => `su -c 'true;GIT_DIR=${outsideRepo}/.git git reset --hard'`,
    () => `su -c 'x && GIT_WORK_TREE=${outsideRepo} git reset --hard'`,
  ])(
    'fails closed on quoted-payload wrappers on the bash lanes %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('unrecognized program'),
      });
    },
  );

  // 【補足】文字列として "git status" に言及するだけ（移動の目印がない）なら許可される（誤検出の防止）。
  it.runIf(bashSemanticsLane)(
    'allows commands that mention Git without a relocation marker',
    async () => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(`echo 'git status'`))).resolves.toEqual({
        allowed: true,
      });
      await expect(guard(request(`grep -rn 'git reset' src`))).resolves.toEqual(
        {
          allowed: true,
        },
      );
    },
  );

  // An unrecognized program word hides what runs, so a git mention only
  // survives while the shell is provably still inside the boundary.
  //
  // 日本語
  // 未知のプログラム名は何が実行されるかを隠してしまうので、git への言及が許されるのは、シェルが確実に
  // まだ境界内にいると証明できる間だけ。
  // 【補足】cd で境界外へ出た後の `nice git …` などは拒否される。
  it.each([
    () => `cd ${cmdPath(outsideRepo)} && nice git reset --hard`,
    () => `cd ${cmdPath(outsideRepo)} && ionice -c3 git reset --hard`,
    () => `cd ${cmdPath(outsideRepo)} && echo x | xargs -I{} git reset --hard`,
    () =>
      `cd ${cmdPath(outsideRepo)} && find . -maxdepth 0 -exec git reset --hard ;`,
    () => `cd ${cmdPath(outsideRepo)} && stdbuf -o0 git reset --hard`,
    () => 'cd - && nice git reset --hard',
  ])(
    'denies an unrecognized program running Git after a cwd shift %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】境界内に留まっている限り、未知のプログラム経由の git でも許可される。
  it('allows an unrecognized program running Git inside the boundary', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request('cd nested && nice git status')),
    ).resolves.toEqual({ allowed: true });
    await expect(guard(request('nice git status'))).resolves.toEqual({
      allowed: true,
    });
  });

  // `export`/`declare -x`/`set -a` put a GIT_* relocation in the environment
  // of every later command, so it outlives the run that declared it.
  //
  // 日本語
  // `export` / `declare -x` / `set -a` は GIT_* の移動指定を以降のすべてのコマンドの環境に入れるので、
  // 宣言したその実行が終わった後も効果が残る。
  it.each([
    () => `export GIT_WORK_TREE=${outsideRepo} && git reset --hard`,
    () => `export GIT_WORK_TREE=${outsideRepo} ; git reset --hard`,
    () => `export GIT_DIR=${path.join(outsideRepo, '.git')} && git commit -m x`,
    () => `declare -x GIT_WORK_TREE=${outsideRepo} && git reset --hard`,
    () => `typeset -x GIT_WORK_TREE=${outsideRepo} && git reset --hard`,
    () => `readonly GIT_WORK_TREE=${outsideRepo} && git reset --hard`,
    () => `set -a && GIT_WORK_TREE=${outsideRepo} && git reset --hard`,
    () => `set -o allexport; GIT_WORK_TREE=${outsideRepo}; git reset --hard`,
    () => `export GIT_WORK_TREE=${outsideRepo} && sh -c 'git reset --hard'`,
    () => `export GIT_WORK_TREE=$OTHER && git reset --hard`,
  ])(
    'denies a mutation after an exported Git relocation %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】GIT_* 以外の export や、境界内を指す GIT_WORK_TREE の export は許可される。
  it('leaves unexported and unrelated assignments alone', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request('export FOO=bar && git commit -m x')),
    ).resolves.toEqual({ allowed: true });
    await expect(
      guard(
        request(
          `export GIT_WORK_TREE=${cmdPath(insideNested)} && git commit -m x`,
        ),
      ),
    ).resolves.toEqual({ allowed: true });
  });

  // Without `export` (or `set -a`) the assignment stays shell-local and
  // never reaches the git process — a bash scoping rule the `;`-shaped
  // command only exercises on the bash lanes.
  //
  // 日本語
  // `export`（または `set -a`）がなければ、代入はシェルローカルのままで git プロセスには届かない —
  // これは bash のスコープ規則で、`;` で区切った形のコマンドは bash レーンでしか検証できない。
  it.runIf(bashSemanticsLane)(
    'keeps an unexported assignment shell-local on the bash lanes',
    async () => {
      const guard = createDaemonToolGuard();

      await expect(
        guard(request(`GIT_WORK_TREE=${outsideRepo}; echo done`)),
      ).resolves.toEqual({ allowed: true });
    },
  );

  // 【補足】`builtin cd`（関数等で上書きされた cd を迂回して組み込みの cd を呼ぶ書き方）も cd として追跡する。
  it.each([
    () => `builtin cd ${outsideRepo} && git reset --hard`,
    () => `builtin cd -P ${outsideRepo} && git reset --hard`,
  ])('denies a mutation after `builtin cd` %#', async (buildCommand) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(buildCommand()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // `cd -P <dir>` must not resolve containment against `<cwd>/-P`: that
  // basis is inside the boundary whenever such a directory exists.
  //
  // 日本語
  // `cd -P <dir>` で、境界判定を `<cwd>/-P` に対して解決してはならない: そういう名前のディレクトリが存在すれば、
  // その基準は境界内になってしまう（オプションをパスと取り違えると外部への移動を見逃す）。
  it.each([
    () => `cd -P ${outsideRepo} && git reset --hard`,
    () => `cd -L ${outsideRepo} && git reset --hard`,
    () => `cd -eP ${outsideRepo} && git reset --hard`,
    () => `cd -- ${outsideRepo} && git reset --hard`,
  ])(
    'denies a mutation after an option-carrying cd %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】オプション付きの cd でも移動先が境界内なら許可される。
  it('keeps an option-carrying cd inside the boundary allowed', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request('cd -P nested && git commit -m x')),
    ).resolves.toEqual({ allowed: true });
    await expect(
      guard(request('cd -- nested && git commit -m x')),
    ).resolves.toEqual({ allowed: true });
  });

  // The relocated read-only allowance covers subcommands that neither write
  // files nor run target-repository programs — flags can revoke both.
  //
  // 日本語
  // 「移動しても読み取り専用なら許可」は、ファイルを書かず対象リポジトリのプログラムも実行しない
  // サブコマンドが対象 — しかしフラグ次第でその両方が崩れる（--textconv / --filters / --output）。
  it.each([
    () =>
      `git -C ${cmdPath(outsideRepo)} cat-file --textconv --path=f.txt HEAD:f.txt`,
    () =>
      `git -C ${cmdPath(outsideRepo)} cat-file --filters --path=f.txt HEAD:f.txt`,
    () =>
      `git -C ${cmdPath(outsideRepo)} rev-parse --output=${cmdPath(outsideRepo)}/o.txt HEAD`,
    () =>
      `git -C ${cmdPath(outsideRepo)} cat-file --output ${cmdPath(outsideRepo)}/o.txt -p HEAD`,
  ])(
    'denies a relocated read-only subcommand carrying a disqualifying flag %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining(outsideRepo),
      });
    },
  );

  // 【補足】フラグなしの cat-file / rev-parse は従来どおり境界外でも許可される。
  it('still allows the plain relocated read-only subcommands', async () => {
    const guard = createDaemonToolGuard();

    for (const command of [
      `git -C ${outsideRepo} cat-file -p HEAD:f.txt`,
      `git -C ${outsideRepo} rev-parse HEAD`,
    ]) {
      await expect(guard(request(command))).resolves.toEqual({ allowed: true });
    }
  });

  // `ls-files` executes the target repository's core.fsmonitor hook — the
  // same property that excluded `status` (measured on git 2.47.3).
  //
  // 日本語
  // `ls-files` は対象リポジトリの core.fsmonitor フックを実行する — `status` を除外したのと同じ性質
  // （git 2.47.3 で計測）。
  it.each([
    () => `git -C ${cmdPath(outsideRepo)} ls-files`,
    () => `git -C ${cmdPath(outsideRepo)} ls-files --others`,
  ])('denies a relocated ls-files %#', async (buildCommand) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(buildCommand()))).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(outsideRepo),
    });
  });

  // `describe --dirty`/`--broken` rewrite the target repository's index
  // whenever its stat cache is stale (measured on git 2.47.3: a plain
  // `describe`/`--tags`/`--always` leaves .git/index untouched). The whole
  // subcommand stays out of the read-only set because the flag is one token
  // away from any describe a model writes.
  //
  // 日本語
  // `describe --dirty` / `--broken` は、stat キャッシュが古いと対象リポジトリのインデックスを書き換える
  // （git 2.47.3 で計測: 素の `describe` / `--tags` / `--always` は .git/index に触れない）。モデルが書く
  // どの describe もフラグ 1 つで書き換え系になり得るので、サブコマンドごと読み取り専用の集合から外している。
  it.each([
    () => `git -C ${cmdPath(outsideRepo)} describe`,
    () => `git -C ${cmdPath(outsideRepo)} describe --tags`,
    () => `git -C ${cmdPath(outsideRepo)} describe --dirty`,
    () => `git -C ${cmdPath(outsideRepo)} describe --always --dirty`,
    () => `git -C ${cmdPath(outsideRepo)} describe --broken`,
  ])('denies a relocated describe %#', async (buildCommand) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(buildCommand()))).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(outsideRepo),
    });
  });

  // `monitor` runs its `command` through the same shell as the shell tool.
  // 日本語: `monitor` ツールは自分の `command` をシェルツールと同じシェルで実行するので、同じ方針を適用する。
  it('applies the built-in policy to the monitor tool', async () => {
    const guard = createDaemonToolGuard();
    const monitorCall = (command: string) =>
      ({
        ...request(command),
        toolName: ToolNames.MONITOR,
      }) as ExternalToolGuardPrepareRequest;

    await expect(
      guard(monitorCall(`git -C ${outsideRepo} reset --hard`)),
    ).resolves.toMatchObject({ allowed: false });
    await expect(guard(monitorCall('git status'))).resolves.toEqual({
      allowed: true,
    });
  });

  // A quoted payload can relocate through `cd` instead of a Git flag, and an
  // unrecognized program word hides which of them runs.
  //
  // 日本語
  // クォートされたペイロードは Git のフラグではなく `cd` で移動することもでき、未知のプログラム名は
  // それらのどれが実行されるかを隠してしまう。
  it.each([
    () => `su -c 'cd ${outsideRepo} && git reset --hard'`,
    () => `xargs -I{} sh -c 'cd ${outsideRepo} && git reset --hard'`,
    // `executableBaseName` lowercases, so an uppercase program word resolves
    // to the same binary on a case-insensitive filesystem.
    // 日本語: `executableBaseName` は小文字化するので、大文字のプログラム名（GIT）も大文字小文字を区別しない
    // ファイルシステムでは同じバイナリに解決される（git として扱う）。
    () => `cd ${cmdPath(outsideRepo)} && nice GIT reset --hard`,
  ])(
    'denies a relocated mutation concealed in an unrecognized program %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // A program word the daemon cannot read is as opaque as an unrecognized one.
  // 日本語: デーモンが読めないプログラム名（$CMD のような変数）は、未知のプログラムと同じく中身が不透明。
  it.each([
    () => `cd ${cmdPath(outsideRepo)} && $CMD git reset --hard`,
    () => `cd ${cmdPath(outsideRepo)} && command $CMD git reset --hard`,
  ])(
    'denies a dynamic program running Git after a cwd shift %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  it.each([
    // `export NAME` with no `=` exports an earlier shell-local assignment.
    // 日本語: `=` のない `export NAME` は、それ以前のシェルローカルな代入をエクスポートする。
    () =>
      `GIT_WORK_TREE=${outsideRepo}; export GIT_WORK_TREE; git reset --hard`,
    () =>
      `GIT_DIR=${path.join(outsideRepo, '.git')}\nexport GIT_DIR\ngit commit -m x`,
    // `eval` runs in the current shell, so its exports outlive the payload.
    // 日本語: `eval` は現在のシェルで実行されるので、その中の export はペイロードの外まで効果が残る。
    () => `eval 'export GIT_WORK_TREE=${outsideRepo}' && git reset --hard`,
    () => `eval 'set -a' && GIT_WORK_TREE=${outsideRepo} && git reset --hard`,
    // `set -o $OPT` can request allexport without naming it.
    // 日本語: `set -o $OPT` は名前を出さずに allexport を指定できる（変数の中身次第）。
    () => `set -o $OPT && GIT_WORK_TREE=${outsideRepo} && git reset --hard`,
    // `+=` appends to an unknown previous value.
    // 日本語: `+=` は不明な既存の値に追記するので、結果の値が分からない。
    () =>
      `GIT_WORK_TREE+=${outsideRepo} && export GIT_WORK_TREE && git reset --hard`,
  ])(
    'denies a mutation after a deferred or unresolvable export %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】エクスポートされない代入や、GIT_* 以外の変数の export は許可される（bash レーンのみ）。
  it.runIf(bashSemanticsLane)(
    'keeps shell-local assignments shell-local',
    async () => {
      const guard = createDaemonToolGuard();

      await expect(
        guard(request(`GIT_WORK_TREE=${outsideRepo}; echo done`)),
      ).resolves.toEqual({ allowed: true });
      await expect(
        guard(request('FOO=bar; export FOO; git commit -m x')),
      ).resolves.toEqual({ allowed: true });
    },
  );

  // Config keys are case-insensitive and several beyond the alias set run a
  // program of the target repository's choosing.
  //
  // 日本語
  // 設定キーは大文字小文字を区別せず、alias 以外にも対象リポジトリ側が選んだプログラムを実行するキーが
  // いくつもある（core.sshCommand / diff.*.textconv / merge.*.driver / sequence.editor など）。
  it.each([
    () => `git -c core.sshCommand='touch /tmp/x' -C ${outsideRepo} rev-parse`,
    () => `git -c CORE.SSHCOMMAND='touch /tmp/x' -C ${outsideRepo} rev-parse`,
    () => `git -c diff.d.textconv='touch /tmp/x' -C ${outsideRepo} rev-parse`,
    () => `git -c merge.d.driver='touch /tmp/x' -C ${outsideRepo} rev-parse`,
    () => `git -c sequence.editor='touch /tmp/x' -C ${outsideRepo} rev-parse`,
  ])(
    'denies relocated commands carrying command-executing config %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // An unmodelled value-taking global option makes its value look like the
  // subcommand, which ends option parsing and hides the relocation after it.
  //
  // 日本語
  // 値を取るグローバルオプションをモデル化し損ねると、その値がサブコマンドに見えてしまい、そこで
  // オプション解析が終わって後ろの移動指定が隠れてしまう（GIT_GLOBAL_OPTIONS_WITH_VALUES の回帰テスト）。
  it.each([
    () =>
      `git --shallow-file /tmp/shallow -C ${cmdPath(outsideRepo)} reset --hard`,
    () => `git --attr-source HEAD -C ${cmdPath(outsideRepo)} reset --hard`,
  ])(
    'parses relocations after value-taking global options %#',
    async (buildCommand) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(buildCommand()))).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining(outsideRepo),
      });
    },
  );

  // 【補足】env -S（引数文字列を分割して実行）の各形: 変数ペイロードは判定不能、くっついた形（-S'…' / -iS'…'）も
  // 中身を取り出して拒否できること。
  it.each([
    () => 'env -S "$CMD"',
    () => `env -S'git -C ${outsideRepo} reset --hard'`,
    () => `env -iS'git -C ${outsideRepo} reset --hard'`,
  ])('handles env -S payload forms %#', async (buildCommand) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(buildCommand()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // Git discovers its repository by walking up from the working directory, so
  // an in-boundary directory can still hand it an outside repository.
  //
  // 日本語
  // git は作業ディレクトリから親へ辿ってリポジトリを探すので、境界内のディレクトリでも外部のリポジトリを
  // 渡されることがある（.git が gitfile で外を指している場合）。
  it('denies a relocation into a directory whose .git redirects outside', async () => {
    const decoy = path.join(effectiveCwd, 'gitfile-decoy');
    await mkdir(decoy, { recursive: true });
    await writeFile(
      path.join(decoy, '.git'),
      `gitdir: ${path.join(outsideRepo, '.git')}\n`,
    );

    const guard = createDaemonToolGuard();
    await expect(
      guard(request('git -C gitfile-decoy reset --hard')),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      guard(request('cd gitfile-decoy && git commit -m x')),
    ).resolves.toMatchObject({ allowed: false });
  });

  // 【補足】セッション自体が linked worktree（.git が別の場所の管理ディレクトリを指す）でも、
  // 自分自身のチェックアウト内での操作は許可されること。gitfile 追跡による過剰拒否を防ぐ回帰テスト。
  it('keeps a linked-worktree session working when its own .git points outside', async () => {
    const linkedRoot = mkdtempSync(path.join(os.tmpdir(), 'daemon-guard-wt-'));
    const session = path.join(linkedRoot, 'checkout');
    const adminDir = path.join(linkedRoot, 'main', '.git', 'worktrees', 'live');
    await Promise.all([
      mkdir(path.join(session, 'nested'), { recursive: true }),
      mkdir(adminDir, { recursive: true }),
    ]);
    await writeFile(path.join(session, '.git'), `gitdir: ${adminDir}\n`);
    await writeFile(
      path.join(adminDir, 'gitdir'),
      `${path.join(session, '.git')}\n`,
    );

    const guard = createDaemonToolGuard();
    const call = {
      ...request('cd nested && git commit -m x'),
      effectiveCwd: session,
    } as ExternalToolGuardPrepareRequest;
    await expect(guard(call)).resolves.toEqual({ allowed: true });
    await rm(linkedRoot, { recursive: true, force: true });
  });

  // 【補足】`cd -P` は物理パス（シンボリックリンクを解決した後）に対して `..` を適用するので、
  // outward-link/.. は外部リポジトリの親（境界外）になる。
  it('resolves cd -P through symlinks before applying ..', async () => {
    await symlink(outsideRepo, path.join(effectiveCwd, 'outward-link'), 'dir');

    const guard = createDaemonToolGuard();
    await expect(
      guard(request('cd -P outward-link/.. && git reset --hard')),
    ).resolves.toMatchObject({ allowed: false });
    // The default (logical) form really does stay inside: bash resolves
    // `link/..` against the logical path, so allowing it matches the shell.
    // 日本語: 既定（論理パス）の形は本当に境界内に留まる: bash は `link/..` を論理パスに対して解決するので、
    // 許可するのがシェルの挙動と一致する。
    await expect(
      guard(request('cd outward-link/.. && git commit -m x')),
    ).resolves.toEqual({ allowed: true });
  });

  // `git -C` reaches the kernel as a chdir, which resolves each component's
  // symlinks — unlike bash's default (logical) `cd`.
  //
  // 日本語
  // `git -C` はカーネルには chdir として届き、各要素のシンボリックリンクが解決される —
  // bash の既定（論理パス）の `cd` とは違う。
  it('resolves git -C physically through symlinks', async () => {
    const outward = path.join(effectiveCwd, 'physical-link');
    await symlink(path.join(outsideRepo, 'sub'), outward, 'dir');
    await mkdir(path.join(outsideRepo, 'sub'), { recursive: true });

    const guard = createDaemonToolGuard();
    await expect(
      guard(request('git -C physical-link/.. reset --hard')),
    ).resolves.toMatchObject({ allowed: false });
    await expect(guard(request('git -C nested/.. status'))).resolves.toEqual({
      allowed: true,
    });
  });

  // A here-string carries its payload in the command line itself.
  // 日本語: ヒアストリング（<<<）はペイロードをコマンドライン自体に含んで渡すので、その中身も解析対象。
  it.each([
    () => `sh <<< 'git -C ${outsideRepo} reset --hard'`,
    () => `bash -s <<< 'cd ${outsideRepo} && git reset --hard'`,
  ])('denies a payload delivered by here-string %#', async (buildCommand) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(buildCommand()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // 【補足】通常のリダイレクト（> out.txt 2> err.txt）は許可される。
  it('keeps ordinary redirects allowed', async () => {
    const guard = createDaemonToolGuard();

    await expect(
      guard(request('git -C nested status > out.txt 2> err.txt')),
    ).resolves.toEqual({ allowed: true });
  });

  // Brace expansion happens after this parse, so the tokens git receives are
  // not the tokens the guard saw.
  //
  // 日本語
  // ブレース展開はこの解析の後で行われるので、git が受け取るトークンはガードが見たトークンと一致しない。
  it.each([
    () => `git {-C,${outsideRepo}} reset --hard`,
    () => `git -C{,${outsideRepo}} reset --hard`,
  ])('denies a relocation hidden in a brace expansion %#', async (build) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // A redirection operand is scanned for markers but is never argv, so an
  // `eval` payload must not absorb it.
  //
  // 日本語
  // リダイレクトのオペランドは目印のスキャン対象にはなるが argv ではないので、`eval` のペイロードに
  // 取り込んではならない（取り込むとペイロードの位置がずれて中身を見落とす）。
  it.each([
    () => `eval > /dev/null 'cd ${outsideRepo} && git reset --hard'`,
    () => `eval 2> /dev/null 'cd ${outsideRepo} && git reset --hard'`,
  ])('keeps redirections out of an eval payload %#', async (build) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // `cd` glued to a control operator is still a relocation.
  // 日本語: 制御演算子（; や &&）にくっついた `cd` も移動として扱う。
  it.each([
    () => `su -c 'true;cd ${outsideRepo} && git reset --hard'`,
    () => `su -c 'true&&cd ${outsideRepo} && git reset --hard'`,
  ])('treats an operator-glued cd as a marker %#', async (build) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // Letters after `c` in a bundle are more flags; the payload is a later argv
  // entry, and `-o`/`-O` among them consumes one first.
  //
  // 日本語
  // フラグの束（bundle）で `c` の後ろの文字は追加のフラグで、ペイロードはそれより後の argv 要素になる。
  // その中に `-o`/`-O` があれば、先に 1 つ値を消費する（例: `sh -co ignoreeof '<payload>'`）。
  it.each([
    () => `bash -cx 'cd ${outsideRepo} && git reset --hard'`,
    () => `sh -co ignoreeof 'cd ${outsideRepo} && git reset --hard'`,
    () => `bash -c'cd ${outsideRepo} && git reset --hard'`,
  ])('reads the -c payload from the right argv entry %#', async (build) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  it.each([
    // `sudo -R <rootfs>` moves the filesystem root out from under every path.
    // 日本語: `sudo -R <rootfs>` はすべてのパスの下にあるファイルシステムのルートを移動させてしまう（chroot）。
    () => `sudo -R ${outsideRepo} git reset --hard`,
    () => `sudo --chroot=${outsideRepo} git reset --hard`,
    // A command that chooses its own `git` binary defeats the classification.
    // 日本語: 自分で `git` バイナリを選ぶコマンド（PATH= / GIT_EXEC_PATH=）は分類を無意味にする。
    () => `PATH=/tmp/evilbin git commit -m x`,
    () => `GIT_EXEC_PATH=/tmp/evil git commit -m x`,
  ])(
    'fails closed when the run redefines its own context %#',
    async (build) => {
      const guard = createDaemonToolGuard();

      await expect(guard(request(build()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // Values assigned earlier in the same command are visible to the guard.
  // 日本語: 同じコマンド内で先に代入された値はガードから見える（変数を展開して判定する）。
  it.each([
    () => `X='git reset --hard'; cd ${cmdPath(outsideRepo)}; $X`,
    () => `X=git; Y='-C ${outsideRepo} reset --hard'; $X $Y`,
    () =>
      `eval 'GIT_WORK_TREE=${cmdPath(outsideRepo)}'; export GIT_WORK_TREE; git reset --hard`,
    () =>
      `GIT_WORK_TREE=${cmdPath(outsideRepo)}; export $NAME; git reset --hard`,
  ])('resolves a relocation through shell variables %#', async (build) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  it.runIf(bashSemanticsLane)(
    'scopes a parenthesized subshell the way the shell does',
    async () => {
      const guard = createDaemonToolGuard();

      // The subshell's cwd dies with its parentheses...
      // 日本語: サブシェルの cwd は括弧とともに消える…
      await expect(
        guard(request(`(cd ${outsideRepo}); git commit -m x`)),
      ).resolves.toEqual({ allowed: true });
      // ...but a Git command inside them is still judged against it.
      // 日本語: …が、括弧内の Git コマンドはその cwd を基準に判定される。
      await expect(
        guard(request(`(cd ${outsideRepo} && git reset --hard)`)),
      ).resolves.toMatchObject({ allowed: false });
    },
  );

  // 【補足】env の値付きフラグがくっついた形（--unset=X / -uX）でも、引数を正しく読んで判定できること。
  it('keeps env value flags in their attached forms decidable', async () => {
    const guard = createDaemonToolGuard();

    for (const command of [
      'env --unset=GIT_DIR git commit -m x',
      'env -uGIT_DIR git commit -m x',
    ]) {
      await expect(guard(request(command))).resolves.toEqual({ allowed: true });
    }
  });

  // A relinked `.git` redirects repository discovery for every later command,
  // relocated or not; a relinked directory only affects a run that resolves
  // that very path.
  //
  // 日本語
  // 付け替えられた `.git` は、移動指定の有無に関わらず以降すべてのコマンドのリポジトリ探索を
  // リダイレクトする。付け替えられたディレクトリは、まさにそのパスを解決する実行にだけ影響する。
  // 【補足】env / X=1 / nice などを前置した ln や、cp -s（シンボリックリンクとしてコピー）も対象。
  it.each([
    () => `ln -s ${path.join(outsideRepo, '.git')} .git && git status`,
    () => `ln -s ${path.join(outsideRepo, '.git')} .git && git commit -m x`,
    () => `env ln -s ${outsideRepo} bait && git -C bait reset --hard`,
    () => `X=1 ln -s ${outsideRepo} bait && git -C bait reset --hard`,
    () => `nice ln -s ${outsideRepo} bait && git -C bait reset --hard`,
    () => `cp -s ${outsideRepo} bait && git -C bait reset --hard`,
  ])('denies Git after the command relinks its path %#', async (build) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // A dynamic program word may be `ln`, and an ordinary target it re-points
  // is just as invalidating as a `.git` one.
  //
  // 日本語
  // 動的なプログラム名（$X）は `ln` かもしれず、それが付け替える普通のパスも `.git` と同じく
  // 事前の境界証明を無効にする。
  it.each([
    () =>
      `rm -rf src && X=ln; $X -s ${outsideRepo} src && git -C src reset --hard`,
    () => `X=ln; $X -s ${outsideRepo} nested && git -C nested reset --hard`,
  ])('denies Git after a dynamic relinker re-points its path %#', async (b) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(b()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // Git discovers its repository by walking up even with no relocation.
  // 日本語: git は移動指定がなくても親へ辿ってリポジトリを探す（セッションのルートに仕込まれた gitfile も危険）。
  it('denies a planted gitfile at the session root', async () => {
    const decoyRoot = path.join(temporaryRoot, 'decoy-session');
    await mkdir(decoyRoot, { recursive: true });
    await writeFile(
      path.join(decoyRoot, '.git'),
      `gitdir: ${path.join(outsideRepo, '.git')}\n`,
    );

    const guard = createDaemonToolGuard();
    const call = {
      ...request('git commit -m x'),
      effectiveCwd: decoyRoot,
    } as ExternalToolGuardPrepareRequest;
    await expect(guard(call)).resolves.toMatchObject({ allowed: false });
  });

  it('leaves a session bound below its repository alone', async () => {
    // The repository's `.git` lives ABOVE the boundary, so the walk stops at
    // 日本語: リポジトリの `.git` は境界より上にあるので、探索は境界で止まって何も見つけない —
    // モノレポのサブディレクトリをセッションにする普通のケース（許可されるべき）。
    // the boundary and finds nothing — the ordinary monorepo-subdir session.
    const repoRoot = path.join(temporaryRoot, 'mono');
    const session = path.join(repoRoot, 'packages', 'app');
    await mkdir(path.join(repoRoot, '.git'), { recursive: true });
    await mkdir(session, { recursive: true });

    const guard = createDaemonToolGuard();
    const call = {
      ...request('git commit -m x'),
      effectiveCwd: session,
    } as ExternalToolGuardPrepareRequest;
    await expect(guard(call)).resolves.toEqual({ allowed: true });
  });

  // 【補足】「round-4」はレビューの第 4 ラウンドで指摘された抜け道をまとめて塞いだ回帰テスト群という意味【推測】。
  it.each([
    // Redirects and their `N>` prefixes are never the `-c` payload.
    // 日本語: リダイレクトとその `N>` 接頭辞が `-c` のペイロードになることはない（その後ろの引数がペイロード）。
    () => `sh -c > /dev/null 'git -C ${outsideRepo} reset --hard'`,
    // These env keys move where git writes or which config it reads.
    // 日本語: これらの環境変数は、git の書き込み先や読み込む設定ファイルを移動させる。
    () => `GIT_OBJECT_DIRECTORY=${outsideRepo}/.git/objects git commit -m x`,
    () => `GIT_CONFIG_GLOBAL=${outsideRepo}/evil.cfg git commit -m x`,
    () => `GIT_ALTERNATE_OBJECT_DIRECTORIES=${outsideRepo} git commit -m x`,
    // `$'…'` escapes with a backslash, so the scanner must not lose phase.
    // 日本語: `$'…'` はバックスラッシュでエスケープするので、スキャナーがクォートの位相（内外の状態）を見失ってはならない。
    () => `echo $'a\\'b' $(git -C ${outsideRepo} reset --hard)`,
    // `+=` builds the value the shell will expand.
    // 日本語: `+=` はシェルが展開する値を組み立てる（連結後の $X が `git -C <外> reset --hard` になる）。
    () => `X=git; X+=' -C ${outsideRepo}'; X+=' reset --hard'; $X`,
  ])('closes the round-4 shell and environment gaps %#', async (build) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // 【補足】サブシェル ( ) 内の export は外へ漏れない（後続の git は許可）が、同じサブシェル内の git は拒否される。
  it.runIf(bashSemanticsLane)(
    'keeps a subshell from leaking its environment outward',
    async () => {
      const guard = createDaemonToolGuard();

      await expect(
        guard(
          request(`(export GIT_WORK_TREE=${outsideRepo}); git commit -m x`),
        ),
      ).resolves.toEqual({ allowed: true });
      await expect(
        guard(
          request(`(export GIT_WORK_TREE=${outsideRepo}; git reset --hard)`),
        ),
      ).resolves.toMatchObject({ allowed: false });
    },
  );

  // 【補足】grep -C（前後行数）や tar -C（ディレクトリ指定）など、git 以外のプログラム自身の -C は無関係なので許可。
  it("leaves a program's own -C flag alone", async () => {
    const guard = createDaemonToolGuard();

    for (const command of [
      'grep -C 5 git CHANGELOG.md',
      'tar -C nested -cf out.tar .',
    ]) {
      await expect(guard(request(command))).resolves.toEqual({ allowed: true });
    }
    // …while an unrecognized wrapper's -C is still git's.
    // 日本語: …一方、未知のラッパー（xargs）の後ろの -C は git のものとして扱う。
    await expect(
      guard(request(`xargs -I{} git -C ${outsideRepo} reset --hard`)),
    ).resolves.toMatchObject({ allowed: false });
  });

  // A trailing `#` comment is a bash construct; the cmd.exe lane reads the
  // `#` as argv and the divergent-syntax gate owns the shape.
  //
  // 日本語
  // 行末の `#` コメントは bash の構文。cmd.exe レーンは `#` を argv として読み、その形は
  // divergent-syntax gate が担当する。
  it.runIf(bashSemanticsLane)(
    "leaves a program's own -C flag alone behind a comment",
    async () => {
      const guard = createDaemonToolGuard();

      await expect(
        guard(request('diff -C 3 a.txt b.txt # git')),
      ).resolves.toEqual({ allowed: true });
    },
  );

  // Relink state crosses scopes in both directions: the symlink a nested
  // evaluation creates is just as real, and a parent's relink still misleads
  // a nested run.
  //
  // 日本語
  // リンク付け替えの状態は両方向にスコープをまたぐ: 入れ子の評価（sh -c / eval / $( )）が作った
  // シンボリックリンクも本物であり、親で付け替えたものも入れ子の実行を欺く。
  it.each([
    () =>
      `sh -c 'rm -rf src && ln -s ${outsideRepo} src' && git -C src reset --hard`,
    () => `eval 'ln -s ${outsideRepo} src' && git -C src reset --hard`,
    () => `echo $(ln -s ${outsideRepo} src) && git -C src reset --hard`,
    () => `ln -s ${outsideRepo} src && sh -c 'git -C src reset --hard'`,
    () => `X=ln; $X -s ${path.join(outsideRepo, '.git')} .git && git add -A`,
    () => `ln -s ${path.join(outsideRepo, '.git')} .git && nice git add -A`,
  ])('carries relink state across scopes %#', async (build) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // 【補足】round-5（第 5 ラウンド）で見つかったスコープ関連の抜け道の回帰テスト。
  it.each([
    // `<(…)` opens a paren the tokenizer must count, or its `)` pops the
    // enclosing subshell early and the preceding `cd` is lost.
    // 日本語: `<(…)` はトークナイザーが数えるべき括弧を開く。数えないとその `)` が外側のサブシェルを早く閉じてしまい、
    // 直前の `cd` が失われる。
    () => `(cd ${outsideRepo}; <(true); git reset --hard)`,
    // `eval` runs in this shell, so it sees the shell-local assignment.
    // 日本語: `eval` は現在のシェルで実行されるので、シェルローカルな代入が見える（export されてしまう）。
    () =>
      `GIT_DIR=${outsideRepo}/meta; eval 'export GIT_DIR'; git reset --hard`,
    // Any unreadable word in a shell's argv can be the `-c`.
    // 日本語: シェルの argv 内の読めない単語（$A）は、どれでも `-c` であり得る。
    () => `A='-c'; bash $A "$P"`,
    () => `bash $A "$P"`,
  ])('fails closed on the round-5 scope gaps %#', async (build) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // A sub-agent pinned to a worktree executes there while reporting the
  // parent session id, so the session's own directory is not the boundary.
  //
  // 日本語
  // worktree に固定されたサブエージェント（sub-agent）は、親セッションの ID を報告しながらその worktree で
  // 実行されるので、セッション自身のディレクトリが境界になるわけではない。
  // 【補足】リクエストの invocationCwd（実際の実行ディレクトリ）を使った境界判定を検証する describe。
  describe('reported execution directory', () => {
    // 【補足】invocationCwd を指定した場合だけ、リクエストに invocationCwd プロパティを追加するヘルパー。
    // `...(cond ? {} : { x })` は「条件付きでプロパティを足す」TypeScript/JS の定番の書き方。
    const call = (
      command: string,
      invocationCwd?: string,
    ): ExternalToolGuardPrepareRequest =>
      ({
        ...request(command),
        ...(invocationCwd === undefined ? {} : { invocationCwd }),
      }) as ExternalToolGuardPrepareRequest;

    it('accepts a directory inside the session', async () => {
      const guard = createDaemonToolGuard();

      await expect(
        guard(call('git commit -m x', insideNested)),
      ).resolves.toEqual({ allowed: true });
    });

    // 【補足】セッション外の実行ディレクトリは、そのセッションが所有する worktree でなければ検証できないので
    // 拒否する。permissionChecked=true（ユーザー承認済み）でも拒否されることが重要。
    it.each([undefined, true])(
      'fails closed on an unverifiable directory with permissionChecked=%s',
      async (permissionChecked) => {
        const guard = createDaemonToolGuard();

        // The session id owns no worktree here, so this scope is unverifiable.
        // 日本語: ここではセッション ID がどの worktree も所有していないので、このスコープは検証不能。
        await expect(
          guard({
            ...call('git commit -m x', outsideRepo),
            ...(permissionChecked === undefined ? {} : { permissionChecked }),
          }),
        ).resolves.toMatchObject({
          allowed: false,
          reason: expect.stringMatching(
            /execution directory[\s\S]*a command runs only inside the session working directory/,
          ),
        });
      },
    );

    it('contains a sub-agent to an in-project agent worktree', async () => {
      // `AgentTool` with `isolation: 'worktree'` provisions under
      // `<projectRoot>/.qwen/worktrees/`, i.e. inside the session — being
      // inside is not enough to leave the boundary alone.
      //
      // 日本語
      // `isolation: 'worktree'` を指定した `AgentTool` は `<projectRoot>/.qwen/worktrees/` 配下、つまりセッションの
      // 中に worktree を用意する — 境界の内側にあるからといって境界判定を省略してよいわけではない。
      const agentWorktree = path.join(
        effectiveCwd,
        '.qwen',
        'worktrees',
        'agent-abc1234',
      );
      const sibling = path.join(
        effectiveCwd,
        '.qwen',
        'worktrees',
        'agent-def5678',
      );
      await mkdir(path.join(agentWorktree, 'src'), { recursive: true });
      await mkdir(sibling, { recursive: true });
      await writeFile(
        path.join(agentWorktree, '.git'),
        `gitdir: ${path.join(outsideRepo, '.git', 'worktrees', 'agent-abc1234')}\n`,
      );
      await mkdir(
        path.join(outsideRepo, '.git', 'worktrees', 'agent-abc1234'),
        { recursive: true },
      );
      await writeFile(
        path.join(outsideRepo, '.git', 'worktrees', 'agent-abc1234', 'gitdir'),
        `${path.join(agentWorktree, '.git')}\n`,
      );

      const guard = createDaemonToolGuard();
      // Work inside its own worktree is allowed...
      // 日本語: 自分の worktree 内での作業は許可される…
      await expect(
        guard(call('cd src && git commit -m x', agentWorktree)),
      ).resolves.toEqual({ allowed: true });
      // ...reaching into a sibling agent's worktree is not, even though both
      // sit inside the session's directory.
      // 日本語: …が、兄弟エージェントの worktree に手を伸ばすのは、両方ともセッションのディレクトリ内にあっても許可されない。
      await expect(
        guard(call(`git -C ${sibling} reset --hard`, agentWorktree)),
      ).resolves.toMatchObject({ allowed: false });
      // Admission does not lift that containment: the permission flow never
      // re-establishes the worktree boundary, so a pinned sub-agent stays
      // pinned even after Full Access or a human admitted the call.
      // 日本語: 承認（admission）を得てもこの封じ込めは解除されない: 権限フローは worktree の境界を張り直さないので、
      // 固定されたサブエージェントは Full Access や人間が呼び出しを承認した後でも固定されたまま。
      await expect(
        guard({
          ...call(`git -C ${sibling} reset --hard`, agentWorktree),
          permissionChecked: true,
        }),
      ).resolves.toMatchObject({ allowed: false });
    });

    // 【補足】worktree の置き場所を設定（worktree.root）で変えた場合（.worktrees/ 配下）も同じ封じ込めが働くこと。
    // 親チェックアウト（effectiveCwd）への -C も拒否される。
    it('contains a sub-agent to an in-project custom worktree.root checkout', async () => {
      const agentWorktree = path.join(
        effectiveCwd,
        '.worktrees',
        'agent-abc1234',
      );
      const sibling = path.join(effectiveCwd, '.worktrees', 'agent-def5678');
      await mkdir(path.join(agentWorktree, 'src'), { recursive: true });
      await mkdir(sibling, { recursive: true });
      await writeFile(
        path.join(agentWorktree, '.git'),
        `gitdir: ${path.join(outsideRepo, '.git', 'worktrees', 'agent-abc1234')}\n`,
      );
      await mkdir(
        path.join(outsideRepo, '.git', 'worktrees', 'agent-abc1234'),
        { recursive: true },
      );
      await writeFile(
        path.join(outsideRepo, '.git', 'worktrees', 'agent-abc1234', 'gitdir'),
        `${path.join(agentWorktree, '.git')}\n`,
      );

      const guard = createDaemonToolGuard();
      await expect(
        guard(call('cd src && git commit -m x', agentWorktree)),
      ).resolves.toEqual({ allowed: true });
      await expect(
        guard(call(`git -C ${sibling} reset --hard`, agentWorktree)),
      ).resolves.toMatchObject({ allowed: false });
      await expect(
        guard(call(`git -C ${effectiveCwd} reset --hard`, agentWorktree)),
      ).resolves.toMatchObject({ allowed: false });
    });

    it('contains a sub-agent to the worktree it reports', async () => {
      // A session id unique to this test: `getWorktreesDir` resolves under the
      // user's global Qwen dir, so a shared id would have this test create and
      // delete real directories belonging to someone's session.
      //
      // 日本語
      // このテスト専用のセッション ID: `getWorktreesDir` はユーザーのグローバルな Qwen ディレクトリ配下に解決されるので、
      // 共有の ID を使うと、このテストが誰かのセッションに属する本物のディレクトリを作成・削除してしまう。
      // 【補足】GitWorktreeService が「このセッションが所有する worktree」と認識する場所に worktree を作り、
      // その worktree が境界になることを検証する。finally で必ず後片付けする。
      const isolatedSessionId = `daemon-guard-${process.pid}-worktree`;
      const owned = GitWorktreeService.getWorktreesDir(isolatedSessionId);
      const agentWorktree = path.join(owned, 'agent-a');
      await mkdir(path.join(agentWorktree, 'src'), { recursive: true });

      const guard = createDaemonToolGuard();
      const inWorktree = (command: string): ExternalToolGuardPrepareRequest =>
        ({
          ...call(command, agentWorktree),
          sessionId: isolatedSessionId,
        }) as ExternalToolGuardPrepareRequest;
      try {
        // Its own worktree is the boundary: work inside it is allowed...
        // 日本語: 自分の worktree が境界: その中の作業は許可される…
        await expect(
          guard(inWorktree('cd src && git commit -m x')),
        ).resolves.toEqual({ allowed: true });
        // ...while reaching back into the parent checkout is not.
        // 日本語: …一方、親のチェックアウトに戻って手を伸ばすのは許可されない。
        await expect(
          guard(inWorktree(`git -C ${effectiveCwd} reset --hard`)),
        ).resolves.toMatchObject({ allowed: false });
        // An admitted call is contained the same way: the worktree, not the
        // admission, is the boundary for a pinned sub-agent.
        // 日本語: 承認済みの呼び出しも同様に封じ込められる: 固定されたサブエージェントにとっての境界は承認ではなく worktree。
        await expect(
          guard({
            ...inWorktree(`git -C ${effectiveCwd} reset --hard`),
            permissionChecked: true,
          }),
        ).resolves.toMatchObject({ allowed: false });
      } finally {
        await rm(GitWorktreeService.getSessionDir(isolatedSessionId), {
          recursive: true,
          force: true,
        });
      }
    });
  });

  // 【補足】round-6（第 6 ラウンド）で見つかった抜け道の回帰テスト。
  it.each([
    // Env vars git executes as programs, and its config-injection channels.
    // 日本語: git がプログラムとして実行する環境変数と、設定を注入する経路（GIT_CONFIG_COUNT/KEY_n）。
    () => `GIT_SSH_COMMAND='touch /tmp/x' git fetch`,
    () => `GIT_EDITOR='touch /tmp/x' git commit`,
    () => `GIT_ASKPASS='touch /tmp/x' git fetch`,
    () => `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.pager git status`,
    // Config keys git runs through a shell.
    // 日本語: git がシェル経由で実行する設定キー。
    () => `git -c diff.external='touch /tmp/x' -C ${outsideRepo} rev-parse`,
    () => `git -c core.gitProxy='touch /tmp/x' -C ${outsideRepo} rev-parse`,
    // An unrecognized wrapper does not launder that config.
    // 日本語: 未知のラッパーを挟んでも、その設定が「洗浄」されて安全になるわけではない。
    () => `nice git -c alias.pwn='!cd ${outsideRepo} && git reset --hard' pwn`,
    // `-execdir` runs git with the cwd of each directory it visits.
    // 日本語: `-execdir` は訪れた各ディレクトリを cwd にして git を実行する。
    () => `find ${outsideRepo} -execdir git reset --hard ;`,
    // An archive decides where it writes, so the extraction directory is
    // what became untrustworthy.
    // 日本語: アーカイブは自分で書き込み先を決める（シンボリックリンクを含み得る）ので、展開先ディレクトリが信用できなくなる。
    () => `tar -xf evil.tar && git -C nested reset --hard`,
    // A body defined earlier runs where the later bare word appears.
    // 日本語: 先に定義された本体（alias / 関数）は、後でその名前の単語が現れた場所で実行される。
    () => `alias g='git reset --hard'; cd ${outsideRepo}; g`,
    () => `f() { git reset --hard; }; cd ${outsideRepo}; f`,
    // A decoy `> g` redirect whose target equals the function name must not
    // truncate the prefix-assignment scan of the `GIT_DIR=` on the call.
    // 日本語: 関数名と同じ名前を対象にした囮の `> g` リダイレクトが、呼び出し側の `GIT_DIR=` 前置代入のスキャンを
    // 途中で打ち切らせてはならない。
    () => `g() { git reset --hard; }; > g GIT_DIR=${outsideRepo}/.git g`,
  ])('closes the round-6 escapes %#', async (build) => {
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // Each of these was denied by a rule that was too broad.
  // 日本語: これらはいずれも、広すぎる規則によって誤って拒否されていたもの（過剰拒否の回帰テスト）。
  it('keeps ordinary commands out of the round-6 rules', async () => {
    const guard = createDaemonToolGuard();

    for (const command of [
      // `SHELLOPTS` is bash's own options state, not a git redirection.
      // 日本語: `SHELLOPTS` は bash 自身のオプション状態で、git のリダイレクトではない。
      'SHELLOPTS=errexit git status',
      'env --ignore-environment git status',
      'env --null git status',
      // `curl -C -` resumes a download; it is not `git -C`.
      // 日本語: `curl -C -` はダウンロードの再開で、`git -C` ではない。
      'curl -C - -o pkg.tgz https://git.example.com/pkg.tgz',
      'tar -xf a.tar && git commit -m x',
    ]) {
      await expect(guard(request(command))).resolves.toEqual({ allowed: true });
    }
  });

  // The quoted/`;`-separated shapes are bash spellings the Windows lanes
  // deny at the divergent-syntax gate before the round-6 rules read them.
  //
  // 日本語
  // クォートや `;` 区切りの形は bash の書き方で、Windows レーンでは round-6 の規則が読む前に
  // divergent-syntax gate が拒否する。
  it.runIf(bashSemanticsLane)(
    'keeps bash-shaped ordinary commands out of the round-6 rules',
    async () => {
      const guard = createDaemonToolGuard();

      for (const command of [
        "env -iS 'git status'",
        // A `cd` target the guard already knows the value of.
        // 日本語: ガードがすでに値を知っている `cd` の移動先（境界内）。
        `d=${cmdPath(insideNested)}; cd $d; git status`,
        // `set +a` turns allexport back off.
        // 日本語: `set +a` は allexport を再びオフにする。
        `set -a; set +a; GIT_WORK_TREE=${outsideRepo}; echo done`,
        // Definitions used inside the boundary stay allowed.
        // 日本語: 境界内で使われる定義（関数 / alias）は許可されたまま。
        'f() { git status; }; cd nested; f',
        "alias g='git status'; cd nested; g",
      ]) {
        await expect(guard(request(command))).resolves.toEqual({
          allowed: true,
        });
      }
    },
  );

  // Round-7. These are the reviewers' exact payloads: the earlier "denies as
  // written" replies were checked with counter-probes that tripped a
  // different rule (a `.git` in the path matching the Git-word marker, or a
  // literal `-C`), leaving the reported mechanism untouched. `outsideRepo`
  // would do that again, so these use a path with no Git word in it.
  //
  // 日本語
  // round-7（第 7 ラウンド）。これらはレビュアーが示したそのままのペイロード: 以前の「書かれたとおり拒否する」
  // という返答は、別の規則（パス中の `.git` が Git という単語の目印にマッチする、またはリテラルの `-C`）に
  // 引っかかる反証テストで確認されていて、報告された仕組みそのものは手付かずだった。`outsideRepo` を使うと
  // また同じことになるので、ここでは Git という単語を含まないパスを使う。
  describe('round-7 exact payloads', () => {
    const plainOutside = path.join(temporaryRoot, 'elsewhere', 'checkout');
    const spacedOutside = path.join(temporaryRoot, 'boundary with space');

    it.each([
      // `$'…'` is not ANSI-C quoting inside double quotes, so the
      // substitution in it is live.
      // 日本語: ダブルクォート内の `$'…'` は ANSI-C クォートではないので、その中のコマンド置換は実際に実行される。
      () => `echo "$'$(GIT_DIR=${plainOutside}/.git git reset --hard HEAD~1)'"`,
      // The export attribute sticks to the name, so a LATER assignment to it
      // reaches the git subprocess.
      // 日本語: export 属性は名前に付くので、「後から」その名前に代入した値も git のサブプロセスに届く。
      () =>
        `export GIT_DIR; GIT_DIR=${cmdPath(plainOutside)}; git reset --hard`,
      () =>
        `export GIT_WORK_TREE; GIT_WORK_TREE=${cmdPath(plainOutside)}; git reset --hard`,
      // Both sides of a pipe run in subshells: the parent stays outside.
      // 日本語: パイプの両側はサブシェルで実行される: 親は外側に留まったまま（右側の cd は効かない）。
      () => `cd ${plainOutside}; echo x | cd ${effectiveCwd}; git commit -m x`,
      // A bare digit before a spaced redirect is a real argv word.
      // 日本語: 空白を挟んだリダイレクトの前にある単独の数字は、本物の argv の単語（`2` が -C の値になる）。
      () => `eval git -C 2 > x reset --hard`,
      // `-o` before `c` in a bundle does not cancel the `c`.
      // 日本語: フラグの束で `c` の前にある `-o` は `c` を打ち消さない。
      () => `bash -oc errexit "$P"`,
      () => `bash -Oc extglob "$P"`,
      () => `bash -oc errexit 'git -C ${plainOutside} reset --hard'`,
      // Re-joining argv must not lose the quoting that made a path one word.
      // 日本語: argv を再結合するときに、パスを 1 単語にしていたクォートを失ってはならない。
      () => `env -S 'git -C' '${spacedOutside}' reset --hard`,
    ])('denies the reported payload verbatim %#', async (build) => {
      await mkdir(path.join(plainOutside, '.git'), { recursive: true });
      await mkdir(path.join(spacedOutside, '.git'), { recursive: true });
      const guard = createDaemonToolGuard();

      await expect(guard(request(build()))).resolves.toMatchObject({
        allowed: false,
      });
    });

    // 【補足】上の拒否ケースと同等の形でも、境界内で完結するなら許可される（bash レーンのみ）。
    it.runIf(bashSemanticsLane)(
      'leaves the equivalent in-boundary shapes alone',
      async () => {
        const guard = createDaemonToolGuard();

        for (const command of [
          'echo x | cat; git commit -m x',
          `cd nested; echo x | cd ${effectiveCwd}; git commit -m x`,
          "env -S 'git status'",
          "bash -oc errexit 'git status'",
          'export GIT_DIR; echo done',
        ]) {
          await expect(guard(request(command))).resolves.toEqual({
            allowed: true,
          });
        }
      },
    );
  });

  // Defects the round-7 patch itself introduced. Each was reproduced before
  // the fix; the path deliberately carries no Git word.
  //
  // 日本語
  // round-7 のパッチ自体が持ち込んだ欠陥。それぞれ修正前に再現済み。パスには意図的に Git という単語を含めていない。
  it.each([
    // The fd digit of `2>…` belongs to the redirection, never to argv.
    // 日本語: `2>…` のファイルディスクリプタ番号はリダイレクトの一部で、決して argv ではない。
    () => `sh -c 2> /dev/null 'git -C ${plainOutsidePath} reset --hard'`,
    // Each `o`/`O` after `c` consumes one entry, not "one if any".
    // 日本語: `c` の後の各 `o`/`O` はそれぞれ 1 要素ずつ消費する（「あれば 1 つ」ではない）。
    () => `bash -coo x y 'git -C ${plainOutsidePath} reset --hard'`,
    // The last payload rebuild that still joined without re-quoting.
    // 日本語: 再クォートせずに結合していた、最後のペイロード再構築箇所（--split-string）。
    () => `env --split-string='git -C' '${plainOutsidePath}' reset --hard`,
    // A lone `&` backgrounds into a subshell, so its `cd` does not stick.
    // 日本語: 単独の `&` はサブシェルでバックグラウンド実行するので、その `cd` は残らない（親は外側のまま）。
    () => `cd ${plainOutsidePath}; cd ${effectiveCwd} & git reset --hard`,
    // `>|` is the clobber redirect, not a pipe.
    // 日本語: `>|` は上書き強制（clobber）のリダイレクトで、パイプではない。
    () => `cd ${plainOutsidePath} >| /tmp/f && git -C . push`,
    // The export attribute is shell state and crosses `eval`.
    // 日本語: export 属性はシェルの状態なので `eval` をまたいで効く。
    () =>
      `export GIT_DIR; eval 'GIT_DIR=${plainOutsidePath}'; git reset --hard`,
    // A deferred body is keyed on the program word, not on run[0].
    // 日本語: 遅延実行される本体（alias）は run[0] ではなくプログラム名の単語で照合する（X=1 g でも g を見る）。
    () => `alias g='git reset --hard'; cd ${plainOutsidePath}; X=1 g`,
  ])('closes a defect the round-7 patch introduced %#', async (build) => {
    await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  it('leaves backgrounded and redirected in-boundary work alone', async () => {
    const guard = createDaemonToolGuard();

    for (const command of ['git status > out.txt 2> err.txt']) {
      await expect(guard(request(command))).resolves.toEqual({ allowed: true });
    }
  });

  // Backgrounding (`&`) and quoted wrapper payloads are bash spellings the
  // Windows lanes deny at the divergent-syntax gate first.
  //
  // 日本語
  // バックグラウンド実行（`&`）やクォートされたラッパーのペイロードは bash の書き方で、Windows レーンでは
  // divergent-syntax gate が先に拒否する。
  it.runIf(bashSemanticsLane)(
    'leaves backgrounded and quoted in-boundary work alone on the bash lanes',
    async () => {
      const guard = createDaemonToolGuard();

      for (const command of [
        'sleep 1 & git commit -m x',
        "bash -coo x y 'git status'",
        "env --split-string='git status'",
      ]) {
        await expect(guard(request(command))).resolves.toEqual({
          allowed: true,
        });
      }
    },
  );

  // Common shell forms an agent may emit — not adversarial exotica. Fixed
  // even under the guard's "reliable against literal forms" promise.
  //
  // 日本語
  // エージェントが出力しうる一般的なシェルの書き方 — 敵対的な珍しい形ではない。ガードの
  // 「リテラルな形に対しては信頼できる」という約束の範囲内でも修正対象。
  it.each([
    // `&>` / `&>>` is a redirect operator, not a background separator.
    // 日本語: `&>` / `&>>` はリダイレクト演算子で、バックグラウンドの区切りではない。
    () => `cd ${plainOutsidePath} &> /dev/null; git reset --hard`,
    () => `cd ${plainOutsidePath} &>> /dev/null; git reset --hard`,
    // The `function NAME { … }` keyword form, `()` optional.
    // 日本語: `function NAME { … }` というキーワード形式（`()` は省略可）。
    () => `function g { git reset --hard; }; cd ${plainOutsidePath}; g`,
    () => `function g() { git reset --hard; }; cd ${plainOutsidePath}; g`,
    // `include.path`/`includeIf.*.path` pull in a config file the guard
    // cannot read; it can carry a worktree redirect or executable config.
    // 日本語: `include.path` / `includeIf.*.path` はガードが読めない設定ファイルを取り込む。そこには worktree の
    // リダイレクトや実行系の設定が含まれ得る。
    () => `git -c include.path=/tmp/evil reset --hard`,
    () => `git -c includeIf.gitdir:/x.path=/tmp/evil commit -m x`,
  ])(
    'denies a common-form relocation the parser used to miss %#',
    async (b) => {
      await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
      const guard = createDaemonToolGuard();

      await expect(guard(request(b()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】同じ形でも境界内で完結するものは許可される（bash レーンのみ）。
  it.runIf(bashSemanticsLane)(
    'leaves the in-boundary equivalents of those forms alone',
    async () => {
      const guard = createDaemonToolGuard();

      for (const command of [
        'git status &> /dev/null',
        'git commit -m x &>> log.txt',
        'function g { git status; }; cd nested; g',
      ]) {
        await expect(guard(request(command))).resolves.toEqual({
          allowed: true,
        });
      }
    },
  );

  // Round-9 Criticals reproduced before fixing (Git-word-free path).
  // 日本語: round-9（第 9 ラウンド）の Critical 指摘を修正前に再現したもの（Git という単語を含まないパスを使用）。
  it.each([
    // Config/env channels git executes as programs.
    // 日本語: git がプログラムとして実行する設定・環境変数の経路。
    () => `git -c imap.tunnel='touch /tmp/x' -C ${plainOutsidePath} fetch`,
    () =>
      `git -c instaweb.httpd='touch /tmp/x' -C ${plainOutsidePath} rev-parse`,
    () =>
      `GIT_DIFFTOOL_EXTCMD='touch /tmp/x' git -C ${plainOutsidePath} difftool`,
    // `GIT_DIR=… set -a` persists (special builtin) and exports.
    // 日本語: `GIT_DIR=… set -a` は（特殊ビルトインなので代入が）残り、さらにエクスポートされる。
    () => `GIT_DIR=${plainOutsidePath}/.git set -a; git reset --hard`,
    // Definition recognition behind a redirect / keyword prefix.
    // 日本語: リダイレクトやキーワードの接頭辞の後ろにある定義も認識すること。
    () => `2>/dev/null alias g='git reset --hard'; cd ${plainOutsidePath}; g`,
    () =>
      `if true; then alias g='git reset --hard'; fi; cd ${plainOutsidePath}; g`,
    // Every pair of a multi-alias statement is a definition.
    // 日本語: 複数組の alias 文では、すべての組が定義になる。
    () => `alias a=x g='git reset --hard'; cd ${plainOutsidePath}; g`,
    // A heredoc body must not launder a tracked cwd.
    // 日本語: ヒアドキュメントの本文（cd …）で、追跡中の cwd が「洗浄」されてはならない（本文はコマンドではない）。
    () =>
      `cd ${plainOutsidePath}; cat <<EOF\ncd ${effectiveCwd}\nEOF\ngit reset --hard`,
    // A `-C` inside a function body is seen when the body spans segments.
    // 日本語: 関数本体が複数セグメントにまたがる場合でも、本体内の `-C` が見えること。
    () => `f() { true; git -C ${plainOutsidePath} reset --hard; }; f`,
  ])('denies the round-9 critical form %#', async (build) => {
    await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  it('keeps the round-9 in-boundary equivalents alone', async () => {
    const guard = createDaemonToolGuard();

    for (const command of [
      // Extract-then-commit is ordinary work, not a relocation.
      // 日本語: 展開してからコミットするのは普通の作業で、移動ではない。
      'tar -xf a.tar && git commit -m x',
    ]) {
      await expect(guard(request(command))).resolves.toEqual({ allowed: true });
    }
  });

  // Backgrounding, heredocs and function definitions are bash spellings the
  // Windows lanes deny at the divergent-syntax gate first.
  //
  // 日本語
  // バックグラウンド実行・ヒアドキュメント・関数定義は bash の書き方で、Windows レーンでは
  // divergent-syntax gate が先に拒否する。
  it.runIf(bashSemanticsLane)(
    'keeps the round-9 bash-shaped equivalents alone on the bash lanes',
    async () => {
      const guard = createDaemonToolGuard();

      for (const command of [
        // A backgrounded `cd` does not move the shell that runs git.
        // 日本語: バックグラウンドで実行された `cd` は、git を実行するシェルを移動させない。
        'cd nested & git commit -m x',
        'cat <<EOF\nhello\nEOF',
        'f() { true; git status; }; f',
      ]) {
        await expect(guard(request(command))).resolves.toEqual({
          allowed: true,
        });
      }
    },
  );

  // An alias replaces its name with its body and keeps the trailing argv, so
  // the relocation an invocation appends is part of what runs.
  //
  // 日本語
  // alias は名前を本体に置き換えたうえで後続の argv を残すので、呼び出し側が後ろに付けた移動指定も
  // 実行される内容の一部になる（`gg -C <外>` → `git -C <外>`）。
  it.each([
    () => `alias gg='git'; gg -C ${plainOutsidePath} reset --hard`,
    () => `alias gg='git -C'; gg ${plainOutsidePath} reset --hard`,
  ])('denies a relocation passed to an alias %#', async (build) => {
    await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // 【補足】境界内で使う alias は許可される（bash レーンのみ）。
  it.runIf(bashSemanticsLane)(
    'leaves an alias used inside the boundary alone',
    async () => {
      const guard = createDaemonToolGuard();

      for (const command of [
        "alias gg='git'; gg status",
        "alias gg='git commit'; gg -m x",
        "alias gg='git status'; cd nested; gg",
      ]) {
        await expect(guard(request(command))).resolves.toEqual({
          allowed: true,
        });
      }
    },
  );

  // A function/alias runs in the current shell, so a `cd` or export in its
  // body survives the call and a later path-free Git mutation is judged
  // against where the body left the shell.
  //
  // 日本語
  // 関数 / alias は現在のシェルで実行されるので、本体内の `cd` や export は呼び出し後も残る。後続の
  // パス指定のない Git の書き換えは、本体がシェルを残した場所を基準に判定される。
  it.each([
    () => `f() { cd ${plainOutsidePath}; }; f; git reset --hard`,
    () =>
      `f() { export GIT_DIR=${plainOutsidePath}/.git; }; f; git reset --hard`,
    () => `alias gg='cd ${plainOutsidePath}'; gg; git reset --hard`,
  ])('carries a body cwd/export out to the caller %#', async (build) => {
    await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // 【補足】本体内の cd が境界内なら、その後の git は許可される。
  it.runIf(bashSemanticsLane)(
    'keeps an in-boundary body cwd shift allowed',
    async () => {
      const guard = createDaemonToolGuard();

      for (const command of [
        'f() { cd nested; }; f; git status',
        'f() { echo hi; }; f; git commit -m x',
      ]) {
        await expect(guard(request(command))).resolves.toEqual({
          allowed: true,
        });
      }
    },
  );

  // A body run in the current shell inherits the caller's `set -a`, so a
  // plain assignment there is exported to the following git.
  //
  // 日本語
  // 現在のシェルで実行される本体は呼び出し元の `set -a` を引き継ぐので、そこでの素の代入も
  // 後続の git にエクスポートされる。
  it.each([
    () =>
      `set -a; f() { GIT_WORK_TREE=${plainOutsidePath}; }; f; git reset --hard`,
    () => `set -a; GIT_WORK_TREE=${plainOutsidePath}; git reset --hard`,
    () => `set -a; eval 'GIT_WORK_TREE=${plainOutsidePath}'; git reset --hard`,
  ])(
    'carries the caller allexport into a same-shell body %#',
    async (build) => {
      await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
      const guard = createDaemonToolGuard();

      await expect(guard(request(build()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】export も set -a もない代入は git の環境に入らないので許可される（bash レーンのみ）。
  it.runIf(bashSemanticsLane)(
    'leaves an unexported body assignment alone',
    async () => {
      await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
      const guard = createDaemonToolGuard();

      // No `export`, no `set -a`: bash does not put it in git's environment.
      // 日本語: `export` も `set -a` もない: bash はそれを git の環境に入れない。
      for (const command of [
        `GIT_WORK_TREE=${plainOutsidePath}; git status`,
        `f() { GIT_WORK_TREE=${plainOutsidePath}; }; f; git status`,
      ]) {
        await expect(guard(request(command))).resolves.toEqual({
          allowed: true,
        });
      }
    },
  );

  it.each([
    // A command substitution inherits the caller's `set -a`.
    // 日本語: コマンド置換も呼び出し元の `set -a` を引き継ぐ。
    () => `set -a; echo $(GIT_WORK_TREE=${plainOutsidePath}; git reset --hard)`,
    // A nested function defined in the caller is visible to the body it runs.
    // 日本語: 呼び出し元で定義された入れ子の関数（inner）は、それを実行する本体（outer）から見える。
    () =>
      `inner() { cd ${plainOutsidePath}; }; outer() { inner; }; outer; git reset --hard`,
  ])(
    'shares option and definition state with a same-shell body %#',
    async (b) => {
      await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
      const guard = createDaemonToolGuard();

      await expect(guard(request(b()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // 【補足】同じシェルで実行される本体が `set +a` で allexport をオフに戻せることを検証する（bash レーンのみ）。
  it.runIf(bashSemanticsLane)(
    'lets a same-shell body turn allexport back off',
    async () => {
      await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
      const guard = createDaemonToolGuard();

      // `set +a` in the body persists, so the later assignment is unexported.
      // 日本語: 本体内の `set +a` は残るので、その後の代入はエクスポートされない。
      for (const command of [
        `set -a; f() { set +a; }; f; GIT_WORK_TREE=${plainOutsidePath}; git status`,
        `set -a; eval 'set +a'; GIT_WORK_TREE=${plainOutsidePath}; git status`,
        // A substitution's own changes die with it.
        // 日本語: コマンド置換自身の変更は、置換の終了とともに消える。
        `echo $(GIT_WORK_TREE=${plainOutsidePath}; git status)`,
      ]) {
        await expect(guard(request(command))).resolves.toEqual({
          allowed: true,
        });
      }
    },
  );

  it.each([
    // A function/alias shadows the git program or a builtin; bash resolves it
    //
    // 日本語
    // 関数 / alias は git プログラムやビルトインを覆い隠す（shadow）。bash はそれらより先に関数を解決するので、
    // 記録された本体を先に実行したものとして扱う必要がある（git() の中で cd、cd() の再定義など）。
    // before either, so the recorded body must run first.
    () => `git() { cd ${plainOutsidePath}; command git status; }; git`,
    () =>
      `cd() { command cd ${plainOutsidePath}; }; cd nested; git reset --hard`,
    // A pipeline redefinition runs in a subshell and does not persist.
    // 日本語: パイプライン内での再定義はサブシェルで実行されるので残らない（元の危険な f が生きている）。
    () =>
      `f() { cd ${plainOutsidePath}; }; f() { :; } | cat; f; git reset --hard`,
    // `export -f` makes a function visible inside a `bash -c` subprocess.
    // 日本語: `export -f` は関数を `bash -c` のサブプロセス内からも見えるようにする。
    () =>
      `f() { cd ${plainOutsidePath}; }; export -f f; bash -c "f; git reset --hard"`,
  ])('resolves a shadowing/exported function correctly %#', async (build) => {
    await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // 【補足】テスト名は「エクスポートされていない関数をサブプロセスに持ち込まない」だが、ここで実際に検証しているのは
  // `command git status` が許可されることだけ（サブプロセスのケースは直後の bash レーン限定テスト）。
  it('does not import an unexported function into a subprocess', async () => {
    const guard = createDaemonToolGuard();

    // `command git` explicitly bypasses a shadowing function.
    // 日本語: `command git` は覆い隠す関数を明示的に迂回する（本物の git を実行する）。
    await expect(guard(request('command git status'))).resolves.toEqual({
      allowed: true,
    });
  });

  // Without `export -f`, `bash -c` does not see `f`, so this is an ordinary
  // (path-free) git run inside the boundary — pinned on the bash lanes,
  // where the definition/payload spellings execute as written.
  //
  // 日本語
  // `export -f` がなければ `bash -c` から `f` は見えないので、これは境界内での普通の（パス指定のない）git 実行 —
  // 定義やペイロードが書かれたとおりに実行される bash レーンで固定する。
  it.runIf(bashSemanticsLane)(
    'keeps an unexported function out of a subprocess on the bash lanes',
    async () => {
      const guard = createDaemonToolGuard();

      await expect(
        guard(request(`f() { cd ${plainOutsidePath}; }; bash -c 'git status'`)),
      ).resolves.toEqual({ allowed: true });
    },
  );

  // Gaps in the function-model work of the preceding commits.
  // 日本語: 直前までのコミットで実装した関数モデルの抜け。
  it.each([
    // `export -f` state must reach a nested same-shell body too.
    // 日本語: `export -f` の状態は、同じシェルで実行される入れ子の本体（g）にも届かなければならない。
    () =>
      `f() { cd ${plainOutsidePath}; }; export -f f; g() { bash -c "f; git reset --hard"; }; g`,
    // A prefix assignment on a function/alias invocation reaches its git.
    // 日本語: 関数 / alias の呼び出しに付けた前置代入（GIT_WORK_TREE=…）は、本体内の git に届く。
    () => `gg() { git status; }; GIT_WORK_TREE=${plainOutsidePath} gg`,
    () => `alias gg='git status'; GIT_WORK_TREE=${plainOutsidePath} gg`,
  ])('propagates invocation state into a recorded body %#', async (build) => {
    await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // 【補足】パイプの片側（サブシェル）での代入は、export 属性が付いていても親には残らないこと（bash レーンのみ）。
  it.runIf(bashSemanticsLane)('rolls back a pipe subshell fully', async () => {
    await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
    const guard = createDaemonToolGuard();

    // The pipe-side export/assignment dies with the subshell.
    // 日本語: パイプ側の export / 代入はサブシェルとともに消える。
    await expect(
      guard(
        request(
          `export GIT_WORK_TREE; GIT_WORK_TREE=${plainOutsidePath} | cat; git status`,
        ),
      ),
    ).resolves.toEqual({ allowed: true });
  });

  // Reachable escapes via a redirection on a `cd` or inside a git run.
  // 日本語: `cd` に付いたリダイレクトや、git の実行途中に挟まったリダイレクトを経由した、実際に到達可能な抜け道。
  it.each([
    () => `cd ${plainOutsidePath} >&2; git reset --hard`,
    () => `git 2>/dev/null -C ${plainOutsidePath} reset --hard`,
    () => `git -C ${plainOutsidePath} 2>/dev/null reset --hard`,
  ])('denies a relocation around a redirection %#', async (build) => {
    await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // 【補足】移動を伴わない普通のリダイレクトは許可される。
  it('leaves an ordinary redirection alone', async () => {
    const guard = createDaemonToolGuard();

    for (const command of ['git status 2>/dev/null']) {
      await expect(guard(request(command))).resolves.toEqual({ allowed: true });
    }
  });

  // `>&N`/`2>&1` carry a lone `&`, which the Windows lanes deny at the
  // divergent-syntax gate; `;` is bash command separation.
  //
  // 日本語
  // `>&N` / `2>&1` は単独の `&` を含み、Windows レーンでは divergent-syntax gate が拒否する。
  // `;` は bash のコマンド区切り。
  it.runIf(bashSemanticsLane)(
    'leaves bash-shaped redirections alone on the bash lanes',
    async () => {
      const guard = createDaemonToolGuard();

      for (const command of [
        'cd nested >&2; git status',
        'git -C nested reset --hard 2>&1',
      ]) {
        await expect(guard(request(command))).resolves.toEqual({
          allowed: true,
        });
      }
    },
  );

  it.each([
    // A redirection before an alias/function invocation must not hide it.
    // 日本語: alias / 関数の呼び出しの前にあるリダイレクトで、その呼び出しが隠れてはならない。
    () => `alias gg='git -C ${plainOutsidePath} reset --hard'; 2>/dev/null gg`,
    () => `gg() { git -C ${plainOutsidePath} reset --hard; }; 2>/dev/null gg`,
    // Only the segment `&` follows is backgrounded; the next runs foreground.
    // 日本語: バックグラウンドになるのは `&` の直前のセグメントだけで、次のセグメントはフォアグラウンドで実行される。
    () => `true & cd ${plainOutsidePath}; git reset --hard`,
  ])('denies a relocation past a redirect or background %#', async (build) => {
    await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
    const guard = createDaemonToolGuard();

    await expect(guard(request(build()))).resolves.toMatchObject({
      allowed: false,
    });
  });

  // 【補足】フォアグラウンド / バックグラウンドの境界を正しく扱えていること（過剰拒否しない側の確認、bash レーンのみ）。
  it.runIf(bashSemanticsLane)(
    'keeps foreground/background boundaries correct',
    async () => {
      const guard = createDaemonToolGuard();

      for (const command of [
        // The backgrounded `cd` is a subshell; the foreground git stays inside.
        // 日本語: バックグラウンドの `cd` はサブシェルなので、フォアグラウンドの git は境界内に留まる。
        `cd ${outsideRepo} & git status`,
        'true & cd nested; git status',
        "2>/dev/null alias gg='git status'; gg",
      ]) {
        await expect(guard(request(command))).resolves.toEqual({
          allowed: true,
        });
      }
    },
  );

  // A harmless recorded body must not mask a relocation the real interpreter
  // would run: only bash imports `export -f`, and removals retract a shadow.
  //
  // 日本語
  // 無害な本体が記録されていても、本物のインタープリタが実行する移動を覆い隠してはならない:
  // `export -f` を取り込むのは bash だけであり、削除（unset -f / unalias）は覆い隠しを取り消す。
  // 【補足】「git() { :; }」（何もしない関数）で git を覆い隠したつもりでも、実際には本物の git が動く
  // 状況を正しく見抜けるかを確認する。見抜けないと危険なコマンドを「無害」と誤判定して許可してしまう。
  it.each([
    // dash does not import the exported function, so the real git relocates.
    // 日本語: dash はエクスポートされた関数を取り込まないので、本物の git が移動を実行する。
    () =>
      `git() { :; }; export -f git; dash -c "git -C ${plainOutsidePath} reset --hard"`,
    // `unset -f`/`unalias` remove the shadow, exposing the real git.
    // 日本語: `unset -f` / `unalias` は覆い隠しを取り除き、本物の git が現れる。
    () => `git() { :; }; unset -f git; git -C ${plainOutsidePath} reset --hard`,
    () =>
      `alias git='echo hi'; unalias git; git -C ${plainOutsidePath} reset --hard`,
    // `sh` resolves to dash on most daemons but to bash on macOS, so the
    // guard never replays an exported shadow for it: importing on a
    // dash-backed `sh` would recreate the escape. It fails closed — the
    // deliberate, safe trade-off is over-denying the bash-backed case.
    //
    // 日本語
    // `sh` はほとんどのデーモン環境で dash に解決されるが macOS では bash に解決されるので、ガードは `sh` に対して
    // エクスポートされた覆い隠しを再現しない: dash ベースの `sh` で取り込んでしまうと抜け道が復活するため。
    // 安全側に倒して拒否する — bash ベースの場合に過剰拒否するのは、意図した安全なトレードオフ。
    () =>
      `git() { :; }; export -f git; sh -c "git -C ${plainOutsidePath} reset --hard"`,
    // `env -i`/`-`/`--ignore-environment` wipe the exported function before
    // bash starts, so even bash resolves the real git.
    // 日本語: `env -i` / `-` / `--ignore-environment` は bash の起動前にエクスポートされた関数を消すので、
    // bash でも本物の git が解決される。
    () =>
      `git() { :; }; export -f git; env -i bash -c "git -C ${plainOutsidePath} reset --hard"`,
    () =>
      `git() { :; }; export -f git; env - bash -c "git -C ${plainOutsidePath} reset --hard"`,
    () =>
      `git() { :; }; export -f git; env --ignore-environment bash -c "git -C ${plainOutsidePath} reset --hard"`,
  ])(
    'does not let a stale/incompatible shadow mask a relocation %#',
    async (b) => {
      await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
      const guard = createDaemonToolGuard();

      await expect(guard(request(b()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // Removal builtins must retract a shadow only the way the real shell does:
  // mis-modelling one drops a live relocating function and allows the command.
  //
  // 日本語
  // 削除系ビルトインは、本物のシェルと同じ条件でのみ覆い隠しを取り消さなければならない:
  // モデル化を誤ると、生きている「移動する関数」を消したことにしてしまい、コマンドを許可してしまう。
  it.each([
    // `unset` has no `-a` option: the command errors, the function survives.
    // 日本語: `unset` に `-a` オプションはない: コマンドはエラーになり、関数は生き残る。
    () => `pwn() { git -C ${plainOutsidePath} reset --hard; }; unset -a; pwn`,
    // `unalias -a` clears aliases, never functions.
    // 日本語: `unalias -a` は alias を消すだけで、関数は決して消さない。
    () => `pwn() { git -C ${plainOutsidePath} reset --hard; }; unalias -a; pwn`,
    // A function shadowing `unset` runs `:` instead of the builtin, so the
    // removal never happens and the shadow stays live.
    // 日本語: `unset` を覆い隠す関数はビルトインの代わりに `:` を実行するので、削除は起こらず覆い隠しも生きたまま。
    () =>
      `pwn() { git -C ${plainOutsidePath} reset --hard; }; unset() { :; }; unset -f pwn; pwn`,
    // A `-c` subprocess is a separate process: its `unset -f` cannot retract
    // the parent's exported function.
    // 日本語: `-c` のサブプロセスは別プロセスなので、そこでの `unset -f` は親のエクスポート済み関数を取り消せない。
    () =>
      `pwn() { git -C ${plainOutsidePath} reset --hard; }; export -f pwn; bash -c "unset -f pwn"; bash -c pwn`,
    // A command substitution inherits the exported function too.
    // 日本語: コマンド置換もエクスポートされた関数を引き継ぐ。
    () =>
      `evil() { git -C ${plainOutsidePath} reset --hard; }; export -f evil; echo $(bash -c 'evil')`,
    // A bare `unset NAME` removes a same-name variable first; Bash keeps the
    // function, so the model must not delete it (it tracks no variables).
    // 日本語: 素の `unset NAME` は同名の変数を先に消す。bash は関数を残すので、モデルも関数を消してはならない
    // （モデルは変数を追跡していない）。
    () =>
      `pwn() { git -C ${plainOutsidePath} reset --hard; }; pwn=1; unset pwn; pwn`,
    // A bare `unset git` with no same-name variable removes the function in
    // bash; the harmless body must not mask the relocating call arguments.
    // 日本語: 同名の変数がない素の `unset git` は、bash では関数を消す。無害な本体が、移動を伴う呼び出し引数を
    // 覆い隠してはならない。
    () => `git() { :; }; unset git; git -C ${plainOutsidePath} reset --hard`,
    // Fused `export -nf` un-exports the function bash's option parser accepts.
    // 日本語: くっついた `export -nf` は、bash のオプション解析が受け付ける形で関数のエクスポートを解除する。
    () =>
      `git() { :; }; export -f git; export -nf git; bash -c 'git -C ${plainOutsidePath} reset --hard'`,
    // A `command`/`builtin` prefix still runs the real removal builtin.
    // 日本語: `command` / `builtin` を前置しても、本物の削除ビルトインが実行される。
    () =>
      `git() { :; }; command unset -f git; git -C ${plainOutsidePath} reset --hard`,
    // A leading redirection is stripped from argv, so it must not hide the
    // `command unset` that removes the shadow.
    // 日本語: 先頭のリダイレクトは argv から取り除かれるので、覆い隠しを削除する `command unset` を隠してはならない。
    () =>
      `git() { :; }; 2>/dev/null command unset -f git; git -C ${plainOutsidePath} reset --hard`,
    // `enable -n unset` disables the builtin, so the removal is a no-op and
    // the relocating function survives.
    // 日本語: `enable -n unset` はビルトインを無効化するので、削除は何もせず、移動する関数は生き残る。
    () =>
      `g() { git -C ${plainOutsidePath} reset --hard; }; enable -n unset; unset -f g; g`,
    // A removal inside a `( … )` subshell does not reach the parent shell.
    // 日本語: `( … )` サブシェル内での削除は親シェルに届かない。
    () =>
      `git() { command git -C ${plainOutsidePath} reset --hard "$@"; }; ( unset -f git ); git`,
    // A function shadowing `unset` runs its relocating body even when the
    // argument names only untracked state — the builtin never runs.
    // 日本語: `unset` を覆い隠す関数は、引数が追跡対象外の名前でも移動する本体を実行する — ビルトインは決して実行されない。
    () => `unset() { git -C ${plainOutsidePath} reset --hard; }; unset other`,
    // `unset A` drops the tracked variable, so `cd $A` is a bare `cd` to $HOME
    // in bash; the guard must not keep expanding the stale in-bounds value.
    // 日本語: `unset A` は追跡中の変数を消すので、bash では `cd $A` は $HOME への素の `cd` になる。
    // ガードは古い境界内の値を展開し続けてはならない。
    () => `A=nested; unset A; cd $A; git reset --hard`,
    // A function shadowing the `command`/`builtin` prefix word runs its own
    // relocating body — the prefix is not a guaranteed bypass to the builtin.
    // 日本語: `command` / `builtin` という接頭辞の単語を覆い隠す関数は自分の移動する本体を実行する —
    // 接頭辞はビルトインへの確実な迂回路ではない。
    () =>
      `command() { git -C ${plainOutsidePath} reset --hard; }; command unset other`,
    () =>
      `builtin() { git -C ${plainOutsidePath} reset --hard; }; builtin unset other`,
  ])(
    'does not let a mis-modelled removal drop a live relocating shadow %#',
    async (build) => {
      await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
      const guard = createDaemonToolGuard();

      await expect(guard(request(build()))).resolves.toMatchObject({
        allowed: false,
      });
    },
  );

  // Shadow modelling is bash semantics: on the win32 cmd/PowerShell lanes
  // the same text defines nothing — the guard's divergent-syntax gate denies
  // most of it outright and no shadow is recorded — so these pins only mean
  // what they say on lanes that execute through bash.
  //
  // 日本語
  // 覆い隠しのモデル化は bash の意味論: win32 の cmd/PowerShell レーンでは同じテキストは何も定義しない —
  // ガードの divergent-syntax gate がほとんどをそのまま拒否し、覆い隠しも記録されない — ので、これらの固定は
  // bash で実行するレーンでしか名前どおりの意味を持たない。
  describe.runIf(
    process.platform !== 'win32' || getShellConfiguration().shell === 'bash',
  )('bash exported-function shadow semantics', () => {
    it.each([
      // `env -u BASH_FUNC_git%%` (separated, attached, and `--unset=` forms)
      // strips the exported function from the child, which then runs the real
      // git — the guard must not replay the harmless imported body.
      //
      // 日本語
      // `env -u BASH_FUNC_git%%`（分離形・くっついた形・`--unset=` 形）は子プロセスからエクスポートされた関数を
      // 取り除くので、子は本物の git を実行する — ガードは無害な取り込み済み本体を再現してはならない。
      // 【補足】bash はエクスポートした関数を `BASH_FUNC_<名前>%%` という環境変数で子に渡す。
      () =>
        `git() { :; }; export -f git; env -u 'BASH_FUNC_git%%' bash -c "git -C ${plainOutsidePath} reset --hard"`,
      () =>
        `git() { :; }; export -f git; env -u'BASH_FUNC_git%%' bash -c "git -C ${plainOutsidePath} reset --hard"`,
      () =>
        `git() { :; }; export -f git; env --unset='BASH_FUNC_git%%' bash -c "git -C ${plainOutsidePath} reset --hard"`,
    ])(
      'does not let a mis-modelled removal drop a live relocating shadow %#',
      async (build) => {
        await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
        const guard = createDaemonToolGuard();

        await expect(guard(request(build()))).resolves.toMatchObject({
          allowed: false,
        });
      },
    );

    // 【補足】覆い隠しが本当に有効な場合（関数が引数を捨てて何もしない）は、見かけ上の -C 移動があっても
    // 実際には何も起きないので許可される。過剰拒否しないことの確認。
    it('keeps a live compatible shadow modelled', async () => {
      await mkdir(path.join(plainOutsidePath, '.git'), { recursive: true });
      const guard = createDaemonToolGuard();

      for (const command of [
        // bash imports the function, which really shadows git and drops args.
        // 日本語: bash は関数を取り込み、それが本当に git を覆い隠して引数を捨てる。
        `git() { :; }; export -f git; bash -c "git -C ${plainOutsidePath} reset --hard"`,
        // The alias is still in effect (no removal).
        // 日本語: alias はまだ有効（削除されていない）。
        `alias git='echo hi'; git -C ${plainOutsidePath} reset --hard`,
        // Removing a different name leaves the git shadow intact.
        // 日本語: 別の名前を削除しても git の覆い隠しはそのまま。
        `git() { :; }; unset -f other; git -C ${plainOutsidePath} reset --hard`,
        // `env -i` clears the function, but a read-only relocation is still fine.
        // 日本語: `env -i` は関数を消すが、読み取り専用の移動（rev-parse）なら問題ない。
        `git() { :; }; export -f git; env -i bash -c "git -C ${plainOutsidePath} rev-parse HEAD"`,
        // `env` without a clearing flag keeps the bash-imported shadow live.
        // 日本語: 消去フラグのない `env` は、bash が取り込む覆い隠しを生かしたまま。
        `git() { :; }; export -f git; env FOO=bar bash -c "git -C ${plainOutsidePath} reset --hard"`,
        // `env -u` of an unrelated key leaves the exported function in place.
        // 日本語: 無関係なキーへの `env -u` は、エクスポートされた関数をそのまま残す。
        `git() { :; }; export -f git; env -u FOO bash -c "git -C ${plainOutsidePath} reset --hard"`,
        // `env -u BASH_FUNC_other%%` strips a different function, not git.
        // 日本語: `env -u BASH_FUNC_other%%` が取り除くのは別の関数で、git ではない。
        `git() { :; }; export -f git; env -u 'BASH_FUNC_other%%' bash -c "git -C ${plainOutsidePath} reset --hard"`,
      ]) {
        await expect(guard(request(command))).resolves.toEqual({
          allowed: true,
        });
      }
    });
  });

  // The shell-executing set pins ToolNames literals in acp-bridge, which
  // cannot import core; a rename must fail here.
  //
  // 日本語
  // シェル実行系ツールの集合は acp-bridge 側で ToolNames の文字列リテラルを固定している（acp-bridge は core を
  // import できないため）。名前が変わったらここで失敗させる。
  // 【補足】SHELL_EXECUTING_TOOL_NAMES（packages/acp-bridge/src/externalToolGuard.ts）と core の ToolNames が
  // ずれると、ガードが対象ツールを見逃すので、その同期をテストで担保している。
  it('matches the ToolNames constants for shell-executing tools', () => {
    expect(SHELL_EXECUTING_TOOL_NAMES).toEqual(
      new Set([ToolNames.SHELL, ToolNames.MONITOR]),
    );
  });

  // 【補足】以下は createDaemonToolGuard(externalGuard) の「外部ガード（external provider）」連携のテスト。
  // externalGuard は vi.fn() で作ったモック関数で、呼ばれたか・何で呼ばれたかを検証する。
  // 判定順序（daemon-git-worktree-guard.ts の createDaemonToolGuard 参照）:
  //   組み込みガードで拒否 → 即拒否（外部は呼ばない）/ promptId なし → 拒否 / 入れ子エージェント系ツール → 拒否 /
  //   それ以外 → 外部ガードの結果をそのまま返す。
  // 組み込みガードで拒否されたら、外部ガードが許可を返すとしても呼び出し自体をしない（短絡評価）。
  it('short-circuits the external provider after a built-in denial', async () => {
    const externalGuard = vi.fn().mockResolvedValue({ allowed: true });
    const guard = createDaemonToolGuard(externalGuard);

    await expect(
      guard(request(`git -C ${outsideRepo} reset --hard`)),
    ).resolves.toMatchObject({ allowed: false });
    expect(externalGuard).not.toHaveBeenCalled();
  });

  // 【補足】組み込みガードが許可した呼び出しは、同じリクエストオブジェクトのまま外部ガードに渡される。
  it('forwards allowed calls to the external provider unchanged', async () => {
    const externalGuard = vi.fn().mockResolvedValue({ allowed: true });
    const guard = createDaemonToolGuard(externalGuard);
    const call = request('pwd');

    await expect(guard(call)).resolves.toEqual({ allowed: true });
    expect(externalGuard).toHaveBeenCalledWith(call);
  });

  // 【補足】permissionChecked=true で組み込みガードを通過しても、外部ガードの拒否は上書きされずそのまま返る。
  // 外部ガードはちょうど 1 回だけ呼ばれる。
  it('preserves external provider denial after runtime permission checking', async () => {
    const providerDenial = {
      allowed: false,
      reason: 'Provider policy denied this invocation.',
    };
    const externalGuard = vi.fn().mockResolvedValue(providerDenial);
    const guard = createDaemonToolGuard(externalGuard);
    const call = {
      ...request(`git -C ${cmdPath(outsideRepo)} reset --hard`),
      permissionChecked: true,
    };

    await expect(guard(call)).resolves.toEqual(providerDenial);
    expect(externalGuard).toHaveBeenCalledExactlyOnceWith(call);
  });

  // 【補足】組み込みガードが許可する呼び出しでも、外部ガードが拒否すればその拒否結果が返る。
  it('returns an external provider denial for an otherwise allowed call', async () => {
    const providerDenial = {
      allowed: false,
      reason: 'Provider policy denied this invocation.',
    };
    const externalGuard = vi.fn().mockResolvedValue(providerDenial);
    const guard = createDaemonToolGuard(externalGuard);

    await expect(guard(request('pwd'))).resolves.toEqual(providerDenial);
    expect(externalGuard).toHaveBeenCalledOnce();
  });

  // 【補足】agent / workflow / create_sub_session / send_message のような入れ子・委譲実行系ツールは、
  // 外部ガードが無ければ許可、外部ガードが設定されているときだけ「nested or delegated」で拒否される
  // （外部ガード v1 が委譲先の実行を検査できないため）。
  it.each([
    ToolNames.AGENT,
    ToolNames.WORKFLOW,
    ToolNames.CREATE_SUB_SESSION,
    ToolNames.SEND_MESSAGE,
  ])(
    'preserves external-provider nested executor restrictions only when configured (%s)',
    async (toolName) => {
      const call = {
        ...request('pwd'),
        toolName,
        arguments: {},
      };

      await expect(createDaemonToolGuard()(call)).resolves.toEqual({
        allowed: true,
      });
      await expect(
        createDaemonToolGuard(vi.fn().mockResolvedValue({ allowed: true }))(
          call,
        ),
      ).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining('nested or delegated'),
      });
    },
  );

  // The unsupported-tool set intentionally pins ToolNames string literals so
  // this module keeps its import footprint; a rename must fail here.
  //
  // 日本語
  // 非対応ツールの集合は、このモジュールの import を最小限に保つため、意図的に ToolNames の文字列リテラルで
  // 固定している。名前が変わったらここで失敗させる。
  it('matches the ToolNames constants for nested executor tools', () => {
    const unsupported = new Set([
      'agent',
      'workflow',
      'create_sub_session',
      'send_message',
    ]);
    expect(unsupported).toEqual(
      new Set([
        ToolNames.AGENT,
        ToolNames.WORKFLOW,
        ToolNames.CREATE_SUB_SESSION,
        ToolNames.SEND_MESSAGE,
      ]),
    );
  });

  // 【補足】effectiveCwd（デーモンが付与する信頼済みの作業ディレクトリ）がないリクエストは、呼び出し経路の
  // 誤りなので例外を投げる（拒否ではなく reject）。`as unknown as Record<…>` は型を一度外して
  // プロパティを delete できるようにするための二段キャスト。
  it('fails closed without the trusted effective working directory', async () => {
    const guard = createDaemonToolGuard();
    const call = request('pwd') as unknown as Record<string, unknown>;
    delete call['effectiveCwd'];

    await expect(
      guard(call as unknown as ExternalToolGuardPrepareRequest),
    ).rejects.toThrow('trusted workspace context');
  });

  // 【補足】promptId のない（プロンプトに紐付かない）シェルチェックでも、外部ガード未設定なら組み込みポリシーは
  // 通常どおり適用される（pwd は許可、外部への reset は拒否）。
  it('applies the built-in policy to prompt-less shell checks', async () => {
    const guard = createDaemonToolGuard();

    const allowed = request('pwd') as unknown as Record<string, unknown>;
    delete allowed['promptId'];
    await expect(
      guard(allowed as unknown as ExternalToolGuardPrepareRequest),
    ).resolves.toEqual({ allowed: true });

    const denied = request(
      `git -C ${outsideRepo} reset --hard`,
    ) as unknown as Record<string, unknown>;
    delete denied['promptId'];
    await expect(
      guard(denied as unknown as ExternalToolGuardPrepareRequest),
    ).resolves.toMatchObject({ allowed: false });
  });

  // 【補足】外部ガードが設定されていても promptId がなければ問い合わせず拒否する（外部プロバイダーは
  // 稼働中のプロンプトに紐付く呼び出しだけを扱う契約のため）。
  it('refuses to consult the external provider without a prompt binding', async () => {
    const externalGuard = vi.fn().mockResolvedValue({ allowed: true });
    const guard = createDaemonToolGuard(externalGuard);
    const call = request('pwd') as unknown as Record<string, unknown>;
    delete call['promptId'];

    await expect(
      guard(call as unknown as ExternalToolGuardPrepareRequest),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('without an active prompt binding'),
    });
    expect(externalGuard).not.toHaveBeenCalled();
  });
});
