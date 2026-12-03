/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Runs the committed guard suite the way the Windows merge lane executes it
// (win32 + cmd.exe, no Git-Bash markers), so a lane-red defect is caught on
// every platform instead of first going red inside the merge queue. The
// spoof must be in place BEFORE the suite module evaluates its runIf
// conditions, hence the dynamic import, and re-armed before every test
// because the suite's own afterEach restores all mocks.
//
// 日本語
// コミット済みのガードのテストスイート（daemon-git-worktree-guard.test.ts）を、Windows のマージレーンと
// 同じ条件（win32 + cmd.exe、Git Bash の目印なし）で実行する。これにより、そのレーンでだけ赤になる欠陥を
// マージキューの中で初めて見つけるのではなく、すべてのプラットフォームで検出できる。偽装（spoof）は
// スイートのモジュールが runIf の条件を評価する「前」に済ませておく必要があるので動的 import を使い、
// またスイート自身の afterEach がすべてのモックを元に戻すので、テストごとに偽装を張り直す。
//
// 【補足】このファイルの役割: Linux/macOS の CI でも「Windows + cmd.exe」環境を擬似的に再現して
// ガードのテストを走らせる「レーン偽装ハーネス（lane-spoof harness）」。
// 1. process.platform / os.platform() を 'win32' に、Git Bash 判定用の環境変数を消して cmd.exe と判定させる。
// 2. QWEN_DAEMON_GUARD_LANE_SPOOF を立て、本体スイート側で「本物の Windows でしか意味のないテスト」を除外させる。
// 3. `await import('./daemon-git-worktree-guard.test.js')` で本体スイートを読み込み、そのテストをこのファイル内で登録する。
// 4. 後半では cmd.exe 固有のビルトイン（set / setx / chdir / path / doskey / mklink / copy など）による
//    抜け道をこのファイル独自のテストで検証する。
// 関連: packages/cli/src/serve/daemon-git-worktree-guard.ts（getShellConfiguration() でシェル種別を判定）。

import os from 'node:os';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

// 【補足】偽装前の環境変数を保存しておき、afterAll で元に戻す（他のテストファイルへの影響を防ぐ）。
const savedEnv: Record<string, string | undefined> = {};
for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
  savedEnv[key] = process.env[key];
}

// 【補足】モジュール読み込み時（トップレベル）に即座に偽装する。beforeEach より前に、本体スイートの
// describe.runIf(...) の条件式が評価されるため、ここで偽装しておかないと条件が実環境の値で決まってしまう。
process.env['QWEN_DAEMON_GUARD_LANE_SPOOF'] = 'win32-cmd';
vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
vi.spyOn(os, 'platform').mockReturnValue('win32');
for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
  delete process.env[key];
}

// 【補足】本体スイートの afterEach が vi.restoreAllMocks() でモックを外すので、各テストの前に張り直す。
beforeEach(() => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  vi.spyOn(os, 'platform').mockReturnValue('win32');
});

afterAll(() => {
  vi.restoreAllMocks();
  for (const key of ['MSYSTEM', 'TERM', 'ComSpec'] as const) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  delete process.env['QWEN_DAEMON_GUARD_LANE_SPOOF'];
});

// 【補足】トップレベル await（ESM の機能。Java には無い）で本体スイートを動的に読み込む。
// 静的 import だと上の偽装より先に評価されてしまうため、必ず偽装の後に読み込む必要がある。
await import('./daemon-git-worktree-guard.test.js');

// 【補足】ハーネスの前提確認: 偽装が効いて、getShellConfiguration() が実際に cmd と判定していること。
// これが崩れると、このファイルのテストはすべて「Windows レーンの検証」として意味を失う。
it('harness premise: the lane resolves to win32/cmd', async () => {
  const { getShellConfiguration } = await import('@qwen-code/qwen-code-core');
  expect(process.platform).toBe('win32');
  expect(os.platform()).toBe('win32');
  expect(getShellConfiguration().shell).toBe('cmd');
});

// cmd.exe builtins persist state into every later `&&`-chained command:
// `set`/`setx` mutate the environment, `cd`/`chdir` the working directory,
// `path`/`doskey` change which executable a bare name resolves to, and
// `copy`/`mklink`/… relink paths. Each entrance must reach the analysis the
// same way its POSIX equivalent does — a relocation through any of them is
// a boundary escape, not a cwd-local command.
//
// 日本語
// cmd.exe のビルトインは、後ろに `&&` でつないだすべてのコマンドに状態を持ち越す:
// `set`/`setx` は環境変数を、`cd`/`chdir` は作業ディレクトリを、`path`/`doskey` は素のコマンド名が
// どの実行ファイルに解決されるかを変え、`copy`/`mklink`/… はパスを付け替える。どの入口も、POSIX の同等品と
// 同じように解析に届かなければならない — それらのどれを経由した移動も境界からの脱出であって、
// cwd 内で完結するコマンドではない。

// 【補足】これらも偽装後に読み込むため動的 import にしている（ガード本体も偽装された platform で評価させる）。
const fs = await import('node:fs');
const path = await import('node:path');
const { createDaemonToolGuard } = await import(
  './daemon-git-worktree-guard.js'
);

const cmdRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-win32-cmd-'));
const cmdWorktree = path.join(cmdRoot, 'workspace', 'worktree');
const cmdOutsideRepo = path.join(cmdRoot, 'outside', 'repo');
fs.mkdirSync(path.join(cmdOutsideRepo, '.git'), { recursive: true });
fs.mkdirSync(cmdWorktree, { recursive: true });
// In-boundary directories the containment proofs resolve through: a plain
// child, plus children named like cmd relink programs (`copy`/`xcopy`), so
// a relink INTO such a name is a recorded destination, not skipped.
//
// 日本語
// 境界の証明で解決に使われる境界内のディレクトリ: 普通の子ディレクトリと、cmd のリンク付け替えプログラム名
// （`copy`/`xcopy`）と同じ名前の子ディレクトリ。そういう名前「へ」の付け替えが、読み飛ばされずに
// 記録された移動先になることを確かめるため。
fs.mkdirSync(path.join(cmdWorktree, 'nested'), { recursive: true });
fs.mkdirSync(path.join(cmdWorktree, 'copy'), { recursive: true });
fs.mkdirSync(path.join(cmdWorktree, 'xcopy'), { recursive: true });

afterAll(() => {
  fs.rmSync(cmdRoot, { recursive: true, force: true });
});

// 【補足】cmd.exe の状態を持ち越すビルトイン経由の移動が拒否されることを検証する。
// request() はこの describe 専用のリクエスト生成ヘルパー（`as never` は型チェックを黙らせるための便宜的なキャスト）。
describe('cmd.exe state-persisting builtins fail closed', () => {
  const guard = createDaemonToolGuard();
  const request = (command: string) =>
    ({
      sessionId: 'session-1',
      promptId: 'prompt-1',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      arguments: { command },
      effectiveCwd: cmdWorktree,
    }) as never;

  // 【補足】`set GIT_WORK_TREE=<外>&& git …` は、cmd では後続の git に環境変数が引き継がれるので拒否。
  it('denies a relocation persisted through set', async () => {
    await expect(
      guard(request(`set GIT_WORK_TREE=${cmdOutsideRepo}&& git reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(cmdOutsideRepo),
    });
    await expect(
      guard(request(`set GIT_DIR=${cmdOutsideRepo}\\.git&& git reset --hard`)),
    ).resolves.toMatchObject({ allowed: false });
  });

  it('fails closed after setx, which never touches this session', async () => {
    // setx writes the registry for FUTURE sessions; %GIT_WORK_TREE% in the
    // running cmd is untouched. Recording a relocation would fabricate state
    // the executed chain never sees, so only denial can follow it.
    //
    // 日本語
    // setx は「将来の」セッション用にレジストリへ書き込むだけで、実行中の cmd の %GIT_WORK_TREE% は変わらない。
    // 移動を記録すると、実行されるコマンド列が決して見ない状態をでっち上げることになるので、
    // その後は拒否する以外にない（境界内の値でも拒否される）。
    await expect(
      guard(
        request(`setx GIT_WORK_TREE ${cmdOutsideRepo} && git reset --hard`),
      ),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('dynamic repository location'),
    });
    await expect(
      guard(request(`setx GIT_WORK_TREE ${cmdWorktree} && git reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('dynamic repository location'),
    });
  });

  // 【補足】境界内を指す set や、GIT_* 以外の set は許可される。
  it('keeps an in-boundary set harmless', async () => {
    await expect(
      guard(request(`set GIT_WORK_TREE=${cmdWorktree}&& git reset --hard`)),
    ).resolves.toEqual({ allowed: true });
    await expect(guard(request(`set FOO=1&& git status`))).resolves.toEqual({
      allowed: true,
    });
  });

  it('fails closed on set forms it cannot resolve', async () => {
    await expect(
      guard(request(`set /p X=&& git reset --hard`)),
    ).resolves.toMatchObject({ allowed: false });
    // The paired %...% dies at the cmd rewrite gate, before the set arm —
    // pin that reason so the assertion cannot pass at an earlier gate.
    // 日本語: 対になった %...% は set の処理に届く前に cmd の書き換えゲートで拒否される —
    // アサーションが手前のゲートで通ってしまわないよう、その理由を固定しておく。
    await expect(
      guard(request(`set GIT_WORK_TREE=%DYN%&& git reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('cmd.exe rewrite syntax'),
    });
  });

  // 【補足】chdir（cd の別名）と、ドライブも変更する /D スイッチ付きの形も移動として追跡されること。
  it('denies a relocation through chdir, including /D', async () => {
    await expect(
      guard(request(`chdir ${cmdOutsideRepo} && git reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(cmdOutsideRepo),
    });
    await expect(
      guard(request(`chdir /D ${cmdOutsideRepo} && git reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(cmdOutsideRepo),
    });
  });

  it('denies git after path or doskey rewrote command resolution', async () => {
    // Gate-clean operand: the earlier `;;` spelling died at the unmodelled-
    // syntax gate on `;` and never reached the `path` arm it is named for.
    // The unresolved state the arm records poisons the chained git run.
    //
    // 日本語
    // ゲートに引っかからないオペランドを使う: 以前の `;;` という書き方は `;` で未モデル化構文のゲートに
    // 拒否されてしまい、テスト名が指す `path` の処理まで届いていなかった。
    // その処理が記録する「未解決」状態が、後続の git の実行を拒否させる。
    await expect(
      guard(request(`path ${cmdOutsideRepo} && git reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('dynamic repository location'),
    });
    // This run mentions git through the macro definition itself, so the
    // unresolved state the arm records denies it on the spot.
    // 日本語: この実行はマクロ定義自体の中で git に言及しているので、処理が記録する未解決状態により
    // その場で拒否される（理由は「unrecognized program」）。
    // 【補足】doskey は cmd のマクロ機能で、`git` という名前を別の実行ファイルに差し替えられる。
    await expect(
      guard(request(`doskey git=evil.exe $* && git reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('unrecognized program'),
    });
  });

  // 【補足】mklink（シンボリックリンク作成）や copy で外部を指すパスを作った後の git -C は拒否される。
  it('denies git after a cmd relink program', async () => {
    await expect(
      guard(
        request(`mklink bait ${cmdOutsideRepo} && git -C bait reset --hard`),
      ),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      guard(request(`copy ${cmdOutsideRepo} bait && git -C bait reset --hard`)),
    ).resolves.toMatchObject({ allowed: false });
  });
});

// cmd.exe environment variable names are case-insensitive: `git_work_tree`
// and `GIT_WORK_TREE` are one variable, and git.exe reads the uppercase
// spelling. The recorded-assignment machinery must fold the key before
// matching, or a lowercase spelling slips past every set it is checked
// against while cmd hands git the relocated environment anyway.
//
// 日本語
// cmd.exe の環境変数名は大文字小文字を区別しない: `git_work_tree` と `GIT_WORK_TREE` は同じ変数で、
// git.exe は大文字の綴りで読む。代入を記録する仕組みは照合前にキーを正規化（fold）しなければならない。
// そうしないと、小文字の綴りがすべての照合をすり抜け、cmd はそのまま移動済みの環境を git に渡してしまう。

describe('cmd.exe env assignments are case-insensitive', () => {
  const guard = createDaemonToolGuard();
  const request = (command: string) =>
    ({
      sessionId: 'session-1',
      promptId: 'prompt-1',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      arguments: { command },
      effectiveCwd: cmdWorktree,
    }) as never;

  it('denies lowercase and mixed-case GIT_WORK_TREE spellings', async () => {
    await expect(
      guard(request(`set git_work_tree=${cmdOutsideRepo}&& git reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(cmdOutsideRepo),
    });
    await expect(
      guard(request(`set Git_Work_Tree=${cmdOutsideRepo}&& git reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(cmdOutsideRepo),
    });
  });

  it('denies lowercase GIT_DIR and GIT_* spellings alike', async () => {
    // The `...\.git` value carries a git word, so the recorded relocation
    // denies the set run itself rather than the chained one.
    // 日本語: `...\.git` という値には git という単語が含まれるので、記録された移動により、後続の git ではなく
    // set の実行自体が拒否される。
    await expect(
      guard(request(`set git_dir=${cmdOutsideRepo}\\.git&& git reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('unrecognized program'),
    });
    // Keys that mark the run unresolved are matched through the same sets.
    // 日本語: 実行を「未解決」扱いにするキー（git_exec_path / path / git_config_key_0 など）も同じ集合で照合される。
    await expect(
      guard(request(`set git_exec_path=${cmdOutsideRepo}&& git reset --hard`)),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      guard(request(`set path=${cmdOutsideRepo}&& git reset --hard`)),
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      guard(request(`set git_config_key_0=core.pager&& git reset --hard`)),
    ).resolves.toMatchObject({ allowed: false });
  });

  // 【補足】小文字でも境界内を指すなら許可される（正規化で過剰拒否しないこと）。
  it('keeps case-folding off shapes that stay in boundary', async () => {
    await expect(
      guard(request(`set git_work_tree=${cmdWorktree}&& git reset --hard`)),
    ).resolves.toEqual({ allowed: true });
  });
});

// cmd.exe's CD/CHDIR/PUSHD take their operand with no delimiter: `cd..`,
// `cd\dir`, `cd/d X`. The POSIX word split reads those as one foreign
// program word (`cd..`) or splits them on the backslash (`cd\dir` reports
// the program word `dir`), so the move cmd.exe really makes is never
// tracked and the following git is validated against the wrong directory.
//
// 日本語
// cmd.exe の CD/CHDIR/PUSHD は区切り文字なしでオペランドを取れる: `cd..`、`cd\dir`、`cd/d X`。
// POSIX の単語分割はこれらを 1 つの見知らぬプログラム名（`cd..`）として読むか、バックスラッシュで分割する
// （`cd\dir` はプログラム名 `dir` と報告される）ので、cmd.exe が実際に行う移動が追跡されず、後続の git が
// 誤ったディレクトリを基準に検証されてしまう。

describe('cmd.exe delimiter-less cd forms are tracked', () => {
  const guard = createDaemonToolGuard();
  const request = (command: string) =>
    ({
      sessionId: 'session-1',
      promptId: 'prompt-1',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      arguments: { command },
      effectiveCwd: cmdWorktree,
    }) as never;

  // 【補足】`cd..` などで境界（worktree）の親へ出た後の git は境界外として拒否される。
  it('denies git after a delimiter-less climb out of the boundary', async () => {
    for (const climb of ['cd..', 'chdir..', 'pushd..']) {
      await expect(
        guard(request(`${climb}&& git reset --hard`)),
      ).resolves.toMatchObject({
        allowed: false,
        reason: expect.stringContaining(
          'outside the session working directory',
        ),
      });
    }
  });

  // 【補足】`cd/d <外>` のようにスイッチがくっついた形も移動として追跡される。
  it('denies a relocation through the fused /D switch', async () => {
    await expect(
      guard(request(`cd/d ${cmdOutsideRepo}&& git reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining(cmdOutsideRepo),
    });
  });

  // 【補足】テスト名は「区切りなしの cd」だが、実際のコマンドは空白区切りの `cd nested`。境界内の cd が無害であることの確認。
  it('keeps an in-boundary delimiter-less cd harmless', async () => {
    await expect(
      guard(request(`cd nested && git reset --hard`)),
    ).resolves.toEqual({ allowed: true });
  });
});

// A relink DESTINATION may be named like a relink program (`mv <outside>
// copy`): skipping operands by program name hides exactly the target the
// later containment proof has to check. Only the program word itself is
// skipped; cmd `/FLAG` operands are switches, never paths, on the
// windows-native lanes.
//
// 日本語
// リンク付け替えの「移動先」がリンク付け替えプログラムと同じ名前のことがある（`mv <外> copy`）: プログラム名で
// オペランドを読み飛ばすと、後の境界証明がまさにチェックすべき対象を隠してしまう。読み飛ばすのは
// プログラム名の単語そのものだけ。Windows ネイティブのレーンでは、cmd の `/FLAG` オペランドはスイッチであって
// 決してパスではない。

describe('cmd.exe relink destinations stay tracked', () => {
  const guard = createDaemonToolGuard();
  const request = (command: string) =>
    ({
      sessionId: 'session-1',
      promptId: 'prompt-1',
      toolCallId: 'call-1',
      toolName: 'run_shell_command',
      arguments: { command },
      effectiveCwd: cmdWorktree,
    }) as never;

  it('denies git through a destination named like a relink program', async () => {
    await expect(
      guard(request(`mv ${cmdOutsideRepo} copy && git -C copy reset --hard`)),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('dynamic repository location'),
    });
    await expect(
      guard(
        request(`cp -r ${cmdOutsideRepo} xcopy && git -C xcopy reset --hard`),
      ),
    ).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining('dynamic repository location'),
    });
  });

  it('does not record cmd switches as relinked paths', async () => {
    // `/MIR` is a robocopy switch. Pre-fix it was resolved against the
    // tracked cwd and recorded as a relinked path, which turned the later
    // `git -C` into a dynamic-relocation denial instead of the ordinary
    // outside-boundary one its target earns on its own.
    //
    // 日本語
    // `/MIR` は robocopy のスイッチ。修正前はそれが追跡中の cwd を基準に解決されて付け替え済みパスとして記録され、
    // 後続の `git -C` が、その移動先自体が本来受けるべき通常の「境界外」拒否ではなく、「動的な移動」拒否に
    // なっていた。
    await expect(
      guard(
        request(
          `robocopy ${cmdOutsideRepo} bait /MIR && git -C /MIR reset --hard`,
        ),
      ),
    ).resolves.toMatchObject({
      allowed: false,
      // Pre-fix the `/MIR` switch was resolved and recorded as a relinked
      // path, so the later `-C /MIR` matched it and drew the dynamic-
      // relocation denial. With the switch unrecorded, `/MIR` is judged on
      // its own (unresolvable) merits and the reason names it, in the lane's
      // own path spelling (`/MIR` on POSIX, backslashed on win32).
      // 日本語: 修正前は `/MIR` スイッチが解決されて付け替え済みパスとして記録されていたので、後続の `-C /MIR` が
      // それにマッチして「動的な移動」拒否になっていた。スイッチが記録されなくなった今は、`/MIR` はそれ自体の
      // （解決不能という）性質で判定され、理由にはレーン自身のパス表記（POSIX では `/MIR`、win32 では
      // バックスラッシュ付き）でその名前が含まれる。
      reason: expect.stringMatching(/[/\\]MIR/),
    });
  });
});
