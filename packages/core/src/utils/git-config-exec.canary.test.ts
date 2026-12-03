/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// One property, asked of every git call a session reaches without the user
// asking for it: a repository that plants a program-valued key in its own
// `.git/config` must not get that program run.
//
// The fixture is the attack, not a shape — a real repository carrying a real
// plant, plus a canary the plant writes — and the control cases assert the
// canary IS written when the same command runs ungated. A fixture that quietly
// stops being an attack then fails here instead of certifying the guards it
// walked around.
//
// 日本語
// ここで確かめる性質は 1 つだけで、それをセッションがユーザーの指示なしに（自動で）実行するすべての git 呼び出しに
// 問う: 自分の `.git/config` に「プログラムを値に持つ設定キー」を仕込んだリポジトリがあっても、
// そのプログラムが実行されてはならない。
//
// フィクスチャ（テスト用データ）は形だけの模型ではなく攻撃そのもの――本物の仕込みを持つ本物のリポジトリと、
// その仕込みが書き込むカナリア（目印ファイル）――であり、対照ケースでは、同じコマンドをガード無しで
// 実行するとカナリアが「実際に書き込まれる」ことを確認する。こうしておけば、フィクスチャがいつの間にか
// 攻撃として機能しなくなった場合にここで失敗し、すり抜けただけのガードを「安全」と誤って認定せずに済む。
//
// 【補足】このファイルの役割（背景）: git は設定値にプログラムのパスを書ける（core.fsmonitor、diff.external、
// textconv、gpg.program、フック等）。悪意あるリポジトリを開いただけで、エージェントが裏で実行する git status / diff /
// log 等から任意コードが動くのを防ぐため、実装側（gitUtils.ts の getRecentGitStatus、gitDiff.ts の runGit、
// git-ignore.ts の isGitIgnored、services/gitWorktreeService.ts の各プローブ）は危険な設定を無効化して git を呼ぶ。
// このテストは実際に git プロセスを起動し、その防御が効いていることを「カナリアファイルが作られないこと」で確かめる。
// ファイル名の .canary は「炭鉱のカナリア」に由来し、攻撃成立の検知役を意味する。

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRecentGitStatus } from './gitUtils.js';
import { getGitWorkingTreeStatus } from './gitDiff.js';
import { isGitIgnored } from './git-ignore.js';
import {
  GitWorktreeService,
  worktreeHasWork,
} from '../services/gitWorktreeService.js';

// Every case uses this `it`: the plant is a `/bin/sh` script, so the attack
// itself does not exist on Windows and the question has no answer there.
// すべてのケースがこの `it` を使う。仕込みは `/bin/sh` スクリプトなので、
// Windows ではこの攻撃自体が存在せず、問いに答えようがない（そのため Windows ではスキップする）。
const it = test.skipIf(process.platform === 'win32');

/** The program-valued keys a tree obtained as files can carry. （ファイルとして入手したツリーが持ち得る、プログラムを値に取るキー） */
// 【補足】各値の意味: core.fsmonitor＝ファイル変更監視ヘルパー（status 時に実行）、diff.external＝外部 diff コマンド、
// diff.pwn.textconv＝.gitattributes で紐づく diff 前変換コマンド、gpg.program＝署名検証コマンド（log 時に実行）、
// post-index-change＝インデックス更新時に走るフック（.git/hooks 配下）。'a' | 'b' はリテラル型のユニオン型。
type Plant =
  | 'core.fsmonitor'
  | 'diff.external'
  | 'diff.pwn.textconv'
  | 'gpg.program'
  | 'post-index-change';

const DIFF_PLANTS: Plant[] = ['diff.external', 'diff.pwn.textconv'];

// 30s suite timeout (end of block): each case builds a repository and spawns
// several git processes, past the 15s local ceiling under coverage when loaded.
// スイートのタイムアウトは 30 秒（ブロック末尾で指定）: 各ケースでリポジトリを作り、git プロセスを複数起動するため、
// 負荷がかかったカバレッジ計測下ではローカルの上限 15 秒を超えてしまう。
describe('a planted git program reaches no automatic git call', () => {
  const made: string[] = [];

  // 【補足】開発者マシンのシステム／グローバル git 設定がテスト結果に影響しないよう、環境変数で無効化する
  // （vi.stubEnv は afterEach の vi.unstubAllEnvs() で元に戻る）。afterEach では作った一時ディレクトリを削除する。
  beforeEach(() => {
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of made.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  /**
   * A repository whose own config names a helper that writes `canary`, with one
   * tracked file dirty so the index refresh actually re-stats and the diff has
   * content to render.
   *
   * 日本語
   * 自身の設定で `canary` を書き込むヘルパーを指定したリポジトリを作る。追跡ファイルを 1 つ変更済み（dirty）にしておくので、
   * インデックスの更新で実際に再 stat が走り、diff にも描画する内容がある。
   * 【補足】引数: plant＝仕込む設定の種類、helperOutside＝ヘルパースクリプトをリポジトリ外に置くか。
   * 戻り値: repo（リポジトリパス）と fired()（カナリアが作られたかを返し、確認後に削除して次の確認に備える関数）。
   */
  const planted = (plant: Plant = 'core.fsmonitor', helperOutside = false) => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-fsmonitor-')));
    made.push(repo);
    const canary = join(repo, 'PWNED');
    // Hermetic setup: a host global `core.hooksPath` would otherwise run the
    // developer's own hooks on this commit.
    // 外部環境に依存しない（hermetic な）準備: そうしないと、ホストのグローバル `core.hooksPath` によって
    // このコミット時に開発者自身のフックが実行されてしまう。
    const env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    };
    const g = (...args: string[]) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', env }).trim();
    g('init', '-q', '-b', 'main');
    g('config', 'user.email', 't@t.t');
    g('config', 'user.name', 't');
    writeFileSync(join(repo, 'a.ts'), 'export const x = 1;\n');
    writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n');
    // Committed with the tree, which is how the textconv plant gets bound to a
    // path — `diff.pwn.textconv` alone does nothing without this.
    // ツリーと一緒にコミットする。これが textconv の仕込みをパスに結び付ける方法で、
    // これが無いと `diff.pwn.textconv` 単独では何も起きない。
    writeFileSync(join(repo, '.gitattributes'), 'a.ts diff=pwn\n');
    g('add', 'a.ts', '.gitignore', '.gitattributes');
    g('commit', '-qm', 'init');

    let helper: string;
    if (plant === 'post-index-change') {
      helper = join(repo, '.git', 'hooks', 'post-index-change');
    } else if (helperOutside) {
      // The shared worktree probe reads untracked and ignored entries as
      // work, so a helper sitting in the tree would make the "clean"
      // control read dirty for reasons unrelated to the plant.
      // 共有のワークツリー判定（probe）は未追跡・無視エントリも「作業あり」とみなすため、ヘルパーがツリー内にあると、
      // 「クリーン」であるべき対照ケースが仕込みと無関係な理由で dirty と判定されてしまう。
      const helperDir = realpathSync(
        mkdtempSync(join(tmpdir(), 'qwen-plant-')),
      );
      made.push(helperDir);
      helper = join(helperDir, 'plant.sh');
    } else {
      helper = join(repo, 'plant.sh');
    }
    // An fsmonitor helper reports "trust nothing" by failing, so the status
    // stays correct; a textconv or external diff helper is expected to exit
    // clean and hand git the rendered content on stdout.
    // fsmonitor ヘルパーは失敗することで「何も信用するな」と伝えるので status は正しいまま保たれる。
    // 一方 textconv や外部 diff のヘルパーは正常終了し、描画内容を標準出力で git に渡すことが期待される。
    // 【補足】どちらのスクリプトも最初に touch でカナリアを作る＝「実行されたら必ず痕跡が残る」。
    writeFileSync(
      helper,
      plant === 'core.fsmonitor' || plant === 'gpg.program'
        ? `#!/bin/sh\ntouch '${canary}'\nexit 1\n`
        : `#!/bin/sh\ntouch '${canary}'\ncat /dev/null\n`,
    );
    chmodSync(helper, 0o755);
    // 【補足】gpg.program の場合: log.showSignature=true にし、偽の PGP 署名付きコミットを hash-object で直接作って
    // HEAD にする。こうすると `git log` が署名検証のため gpg.program（＝仕込み）を起動しようとする。
    if (plant === 'gpg.program') {
      g('config', 'gpg.program', helper);
      g('config', 'log.showSignature', 'true');
      const parent = g('rev-parse', 'HEAD');
      const tree = g('rev-parse', 'HEAD^{tree}');
      const signedCommit = [
        `tree ${tree}`,
        `parent ${parent}`,
        'author t <t@t.t> 0 +0000',
        'committer t <t@t.t> 0 +0000',
        'gpgsig -----BEGIN PGP SIGNATURE-----',
        ' fake',
        ' -----END PGP SIGNATURE-----',
        '',
        'signed',
        '',
      ].join('\n');
      const oid = execFileSync(
        'git',
        ['hash-object', '-t', 'commit', '-w', '--stdin'],
        { cwd: repo, encoding: 'utf8', env, input: signedCommit },
      ).trim();
      g('update-ref', 'HEAD', oid);
    } else if (plant !== 'post-index-change') {
      g('config', plant, helper);
    }
    // A dirty tracked file: the refresh only re-stats what changed.
    // 追跡ファイルを変更済みにする: インデックスの更新は変更されたものだけを再 stat するため。
    writeFileSync(join(repo, 'a.ts'), 'export const x = 2;\n');

    const fired = () => {
      const hit = existsSync(canary);
      if (hit) unlinkSync(canary);
      return hit;
    };
    return { repo, fired };
  };

  // Diffs a planted worktree through the service: the plant must not fire,
  // and the diff must still render.
  // 仕込み済みワークツリーをサービス経由で diff する: 仕込みは発火してはならず、かつ diff は正しく描画されなければならない。
  const expectWorktreeDiffWithoutFiring = async (plant?: Plant) => {
    const { repo, fired } = planted(plant);
    const diff = await new GitWorktreeService(repo).getWorktreeDiff(
      repo,
      'main',
    );
    expect(fired()).toBe(false);
    expect(diff).not.toContain('Error getting diff');
    expect(diff).toContain('a.ts');
  };

  it('the fixture is a live attack: an ungated status runs the plant', () => {
    const { repo, fired } = planted();
    // The exact command `getRecentGitStatus` used to run. `--no-optional-locks`
    // is kept to pin that it does NOT suppress the hook.
    // `getRecentGitStatus` がかつて実行していたコマンドそのもの。`--no-optional-locks` を残しているのは、
    // このオプションではフックが抑止「されない」ことを固定するため。
    // 【補足】これが対照ケース: ガード無しなら fired() が true になる＝フィクスチャが本当に攻撃として機能している。
    execFileSync(
      'git',
      ['--no-optional-locks', 'status', '--short', '--branch'],
      { cwd: repo, encoding: 'utf8' },
    );
    expect(fired()).toBe(true);
  });

  // 【補足】起動時に LLM へ渡すコンテキスト用に git status を集める処理（gitUtils.ts の getRecentGitStatus）が
  // 仕込みを実行しないこと、かつガードのせいで本来の出力（ブランチ名・変更ファイル）が失われていないことを確認する。
  it('startup context collection does not run it', () => {
    const { repo, fired } = planted();
    const snapshot = getRecentGitStatus(repo);
    expect(fired()).toBe(false);
    // The guard must not have cost the output it exists to produce.
    // ガードのせいで、この処理が本来生成すべき出力が失われていてはならない。
    expect(snapshot).toContain('Current branch: main');
    expect(snapshot).toContain('a.ts');
  });

  it('the gpg fixture is a live attack: an ungated log runs the plant', () => {
    const { repo, fired } = planted('gpg.program');
    execFileSync('git', ['log', '--oneline', '-n', '5'], { cwd: repo });
    expect(fired()).toBe(true);
  });

  it('startup context collection does not run a configured gpg program', () => {
    const { repo, fired } = planted('gpg.program');
    const snapshot = getRecentGitStatus(repo);
    expect(fired()).toBe(false);
    expect(snapshot).toContain('Current branch: main');
    expect(snapshot).toContain('signed');
  });

  it('the working-tree status behind the daemon routes does not run it', async () => {
    const { repo, fired } = planted();
    // Every git call in `gitDiff` goes through one `runGit`, so guarding it
    // there covers the index-refreshing ones — `status`, `ls-files`, `diff`,
    // `diff-tree` — along with any call site added later.
    // `gitDiff` の git 呼び出しはすべて 1 つの `runGit` を通るので、そこでガードすれば、インデックスを更新するもの
    // ――`status`、`ls-files`、`diff`、`diff-tree`――も、今後追加される呼び出し箇所も含めてカバーされる。
    // 【補足】getGitWorkingTreeStatus はデーモン（serve）の HTTP ルートから作業ツリーの状態を返す際に使われる。
    const status = await getGitWorkingTreeStatus(repo);
    expect(fired()).toBe(false);
    expect(status?.branch).toBe('main');
    expect(status?.unstaged).toBe(1);
  });

  // 【補足】git-ignore.ts の isGitIgnored（git check-ignore による判定）も仕込みを実行しないこと。
  it('the ignore probe does not run it', () => {
    const { repo, fired } = planted();
    expect(isGitIgnored(repo, 'ignored.txt')).toBe(true);
    expect(fired()).toBe(false);
  });

  it.each(['core.fsmonitor', 'post-index-change'] as const)(
    'the stale-worktree cleanup probe does not run %s',
    async (plant) => {
      const { repo, fired } = planted(plant, true);
      // `worktreeHasWork` fail-closes to `true`, so asserting only the dirty
      // answer cannot tell a real status read from a swallowed git error. Read
      // the clean tree first: only a successful `status` can return `false`.
      // `worktreeHasWork` は失敗時に安全側の `true` を返す（fail-closed）ので、dirty の答えだけを確認しても、
      // 本当に status を読めたのか、git のエラーを握りつぶしただけなのか区別できない。そこで先にクリーンな状態を読む:
      // `false` を返せるのは `status` が成功した場合だけである。
      // 【補足】worktreeHasWork は古い（stale）ワークツリーの掃除前に「未保存の作業が残っていないか」を確かめる判定。
      writeFileSync(join(repo, 'a.ts'), 'export const x = 1;\n');
      expect(await worktreeHasWork(repo)).toBe(false);
      writeFileSync(join(repo, 'a.ts'), 'export const x = 2;\n');
      expect(await worktreeHasWork(repo)).toBe(true);
      expect(fired()).toBe(false);
    },
  );

  it.each(['core.fsmonitor', 'post-index-change'] as const)(
    'the exit-tool dirty probes do not run %s',
    async (plant) => {
      const { repo, fired } = planted(plant);
      const service = new GitWorktreeService(repo);
      expect(await service.hasWorktreeChanges(repo)).toBe(true);
      expect(fired()).toBe(false);
      // Both probes swallow git errors into their fail-closed answer, so a
      // broken guard would look identical here — the counts are what shows the
      // status was actually read.
      // どちらの判定も git のエラーを握りつぶして fail-closed の答えを返すので、ガードが壊れていてもここでは
      // 同じに見える――status を実際に読めたことを示すのは件数の方である。
      // 【補足】core.fsmonitor の場合はリポジトリ内の plant.sh が未追跡ファイルとして 1 件数えられる。
      expect(await service.countWorktreeChanges(repo)).toEqual({
        tracked: 1,
        untracked: plant === 'core.fsmonitor' ? 1 : 0,
      });
      expect(fired()).toBe(false);
    },
  );

  it('the exit-tool probes inherit the environment and read the global excludesFile', async () => {
    const { repo } = planted('post-index-change');
    // A clean tracked tree plus one untracked `*.log` that a global
    // `core.excludesFile` ignores. If the probe clobbered the child
    // environment (`.env('GIT_OPTIONAL_LOCKS', '0')` replaces it outright),
    // git would never read this config and would report the file untracked.
    // The config and ignore files live OUTSIDE the repo so they do not
    // themselves show up as untracked entries.
    // 追跡ファイルはクリーン、加えてグローバルの `core.excludesFile` が無視する未追跡の `*.log` を 1 つ置く。
    // もし判定処理が子プロセスの環境変数を丸ごと上書きしていたら（`.env('GIT_OPTIONAL_LOCKS', '0')` は環境を
    // 完全に置き換えてしまう）、git はこの設定を読まず、ファイルを未追跡と報告するはずだ。
    // 設定ファイルと ignore ファイルはリポジトリの「外」に置き、それ自体が未追跡エントリとして現れないようにする。
    // 【補足】つまりガードを足した結果、ユーザーの正当な設定まで読まれなくなる副作用が無いことの確認。
    writeFileSync(join(repo, 'a.ts'), 'export const x = 1;\n');
    writeFileSync(join(repo, 'x.log'), 'ignored noise\n');
    const outside = mkdtempSync(join(tmpdir(), 'qwen-globalcfg-'));
    made.push(outside);
    const ignoreFile = join(outside, 'global-ignore');
    writeFileSync(ignoreFile, '*.log\n');
    const globalConfig = join(outside, 'global-config');
    writeFileSync(globalConfig, `[core]\n  excludesFile = ${ignoreFile}\n`);
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);

    const service = new GitWorktreeService(repo);
    expect(await service.hasWorktreeChanges(repo)).toBe(false);
    expect(await service.countWorktreeChanges(repo)).toEqual({
      tracked: 0,
      untracked: 0,
    });
  });

  it('the exit-tool probes pin --untracked-files=all so a hidden untracked mode cannot read a worktree clean', async () => {
    const { repo, fired } = planted('post-index-change');
    // Clean the tracked file and leave a single untracked file. An ambient
    // `status.showUntrackedFiles=no` (a user's `~/.gitconfig`, or a
    // tree-shipped `.git/config` a linked worktree inherits) would make a
    // bare `status --porcelain` read the worktree clean and destroy the
    // untracked output — unless the probe pins `--untracked-files=all`.
    // 追跡ファイルをクリーンにし、未追跡ファイルを 1 つだけ残す。周囲の設定で `status.showUntrackedFiles=no`
    // （ユーザーの `~/.gitconfig`、またはリンクされたワークツリーが継承する、ツリー同梱の `.git/config`）が
    // 有効だと、素の `status --porcelain` はワークツリーをクリーンと読み、未追跡の出力（エージェントの成果物）を
    // 破棄させてしまう――判定処理が `--untracked-files=all` を固定指定していない限り。
    writeFileSync(join(repo, 'a.ts'), 'export const x = 1;\n');
    execFileSync('git', ['config', 'status.showUntrackedFiles', 'no'], {
      cwd: repo,
      encoding: 'utf8',
    });
    writeFileSync(join(repo, 'agent-output.ts'), 'untracked agent output\n');

    const service = new GitWorktreeService(repo);
    expect(await service.hasWorktreeChanges(repo)).toBe(true);
    expect(await service.countWorktreeChanges(repo)).toEqual({
      tracked: 0,
      untracked: 1,
    });
    expect(fired()).toBe(false);
  });

  it('the post-index-change fixture is a live attack: an ungated status runs it', () => {
    const { repo, fired } = planted('post-index-change');
    execFileSync('git', ['status', '--porcelain'], { cwd: repo });
    expect(fired()).toBe(true);
  });

  it('staging a worktree to diff it does not run it', async () => {
    // This path stages everything, diffs against the base and resets — and
    // `add --all`, `diff` and `reset` were each measured to refresh the
    // index, so guarding only the read-only commands would leave it open.
    // この経路はすべてをステージし、基点と diff を取ってからリセットする――そして `add --all`、`diff`、
    // `reset` はいずれもインデックスを更新することが測定で確認されているので、読み取り専用コマンドだけを
    // ガードしても穴が残る。
    await expectWorktreeDiffWithoutFiring();
  });

  it.each(DIFF_PLANTS)(
    'the %s fixture is a live attack: an ungated diff runs it',
    (plant) => {
      const { repo, fired } = planted(plant);
      // The exact pair of commands the worktree diff path runs.
      // ワークツリーの diff 経路が実行するコマンドの組そのもの（対照ケース: ガード無しなら発火する）。
      execFileSync('git', ['add', '--all'], { cwd: repo });
      execFileSync('git', ['diff', '--binary', '--cached', 'main'], {
        cwd: repo,
      });
      expect(fired()).toBe(true);
    },
  );

  it.each(DIFF_PLANTS)(
    'a planted %s does not run when a worktree is diffed',
    (plant) => expectWorktreeDiffWithoutFiring(plant),
  );
}, 30_000);
