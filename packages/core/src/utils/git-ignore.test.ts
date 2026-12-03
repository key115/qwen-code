/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { isGitIgnored } from './git-ignore.js';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';

// 【補足】このファイルの役割: git-ignore.ts の isGitIgnored(worktree, path, timeoutMs?) の単体テスト。
// isGitIgnored は `git -C <worktree> check-ignore -- <path>` を実行し、「このパスはコミット対象外か」を
// git 自身に判定させる（呼び出し元: packages/cli/src/commands/review/test-plan.ts、
// packages/core/src/memory/team-memory-git-status.ts）。テストでは本物の git リポジトリを一時ディレクトリに作り、
// 次の点を検証する:
// 1. 基本動作: .gitignore の変更が即座に反映される（キャッシュしない）、リポジトリ外では「無視されない」
// 2. 周囲の環境変数（GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_CONFIG_* など）が別リポジトリや別設定を指していても、
//    実装がそれらを除去（scrub）して、-C で指定したワークツリー自身の判定を返すこと
// 3. '-' や ':' で始まる特殊なパス名を正しく扱うこと
// 4. git がハングしたときに期限（タイムアウト）で打ち切り、「無視されない」と答えること
// 多くのケースは「除去処理の 1 行を消したら必ず失敗する」ように、フィクスチャの置き場所と期待値を工夫している。

// git-init honors GIT_DIR/GIT_WORK_TREE/GIT_OBJECT_DIRECTORY as
// repo-placement selectors (ambient GIT_WORK_TREE without GIT_DIR is a hard
// fatal; ambient GIT_DIR re-homes the fixture repository — mutating a
// foreign repo when it points at one). Every init the suite spawns scrubs
// the selectors, the foreign inits included: an ambient value would re-home
// a foreign fixture too, letting its arm pass for the wrong reason — or, on
// a host exporting GIT_WORK_TREE alone, fail every foreign-init arm red for
// environmental reasons (measured: 5 failed of 9).
//
// 日本語
// git-init は GIT_DIR / GIT_WORK_TREE / GIT_OBJECT_DIRECTORY をリポジトリの配置先を選ぶ変数として尊重する
// （GIT_DIR 無しで周囲に GIT_WORK_TREE だけがあると致命的エラー。周囲の GIT_DIR はフィクスチャのリポジトリを
// 別の場所に作り直してしまう――それが別のリポジトリを指していれば、そのリポジトリを書き換えてしまう）。
// このスイートが起動するすべての init はこれらの選択変数を除去する。「別リポジトリ（foreign）」用の init も同様:
// 周囲の値があると foreign のフィクスチャまで別の場所に作られ、そのケースが誤った理由で通ってしまう――
// あるいは GIT_WORK_TREE だけを export しているホストでは、foreign を init するケースがすべて環境要因で
// 失敗する（実測: 9 件中 5 件失敗）。
// 【補足】NodeJS.ProcessEnv は process.env の型。{ ...process.env } で浅いコピーを作り、コピーからだけ削除する
// （本物の process.env は変更しない）。
function scrubbedInitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env['GIT_DIR'];
  delete env['GIT_WORK_TREE'];
  delete env['GIT_OBJECT_DIRECTORY'];
  delete env['GIT_INDEX_FILE'];
  delete env['GIT_COMMON_DIR'];
  return env;
}

describe('isGitIgnored', () => {
  let dir: string;
  let outside: string;
  let originalConfigNosystem: string | undefined;
  let originalConfigGlobal: string | undefined;
  let originalXdgConfigHome: string | undefined;
  let originalHome: string | undefined;

  beforeEach(() => {
    originalConfigNosystem = process.env['GIT_CONFIG_NOSYSTEM'];
    originalConfigGlobal = process.env['GIT_CONFIG_GLOBAL'];
    originalXdgConfigHome = process.env['XDG_CONFIG_HOME'];
    originalHome = process.env['HOME'];
    dir = join(
      tmpdir(),
      `git-ignore-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(dir, { recursive: true });
    // Process-level git-config hermeticity: the probe spawns git with the
    // ambient process.env, so a host global exclude (e.g. one ignoring
    // .qwen/) would leak into the verdicts. The config pins block the
    // gitconfig channel but NOT git's XDG default excludes file
    // ($XDG_CONFIG_HOME/git/ignore), which git consults without any
    // config — pin XDG_CONFIG_HOME away from the host's too. HOME as well:
    // the probe scrubs GIT_CONFIG_GLOBAL, so the empty-gitconfig pin never
    // reaches it, and git's default global config resolves under $HOME.
    //
    // 日本語
    // プロセス単位での git 設定の隔離（hermeticity）: 判定処理は周囲の process.env のまま git を起動するので、
    // ホストのグローバルな除外設定（例: .qwen/ を無視するもの）が判定結果に漏れ込んでしまう。
    // 設定ファイル系の固定（GIT_CONFIG_*）は gitconfig 経由の経路は塞ぐが、git が設定なしでも参照する
    // XDG 既定の除外ファイル（$XDG_CONFIG_HOME/git/ignore）は塞げない――そのため XDG_CONFIG_HOME もホストのものから
    // 切り離す。HOME も同様: 判定処理は GIT_CONFIG_GLOBAL を除去するので空の gitconfig への固定は届かず、
    // git の既定のグローバル設定は $HOME 配下で解決されるため。
    // 【補足】afterEach で、ここで書き換えた 4 つの環境変数を元の値（未設定なら delete）に戻す。
    writeFileSync(join(dir, 'empty-gitconfig'), '');
    process.env['GIT_CONFIG_NOSYSTEM'] = '1';
    process.env['GIT_CONFIG_GLOBAL'] = join(dir, 'empty-gitconfig');
    process.env['XDG_CONFIG_HOME'] = join(dir, 'xdg');
    process.env['HOME'] = dir;
    execFileSync('git', ['init', '-q'], { cwd: dir, env: scrubbedInitEnv() });
    // A genuinely repo-less location: a sibling temp dir the repo walk
    // cannot reach. (A subdirectory of the repo would let git walk up and
    // resolve the enclosing worktree, passing for the wrong reason.)
    // 本当にリポジトリが無い場所: リポジトリを上方向に探しても届かない、兄弟関係の一時ディレクトリ。
    // （リポジトリのサブディレクトリだと git が上に辿って外側のワークツリーを見つけてしまい、誤った理由で通る。）
    outside = mkdtempSync(join(tmpdir(), 'git-ignore-plain-'));
  });

  afterEach(() => {
    if (originalConfigNosystem === undefined)
      delete process.env['GIT_CONFIG_NOSYSTEM'];
    else process.env['GIT_CONFIG_NOSYSTEM'] = originalConfigNosystem;
    if (originalConfigGlobal === undefined)
      delete process.env['GIT_CONFIG_GLOBAL'];
    else process.env['GIT_CONFIG_GLOBAL'] = originalConfigGlobal;
    if (originalXdgConfigHome === undefined)
      delete process.env['XDG_CONFIG_HOME'];
    else process.env['XDG_CONFIG_HOME'] = originalXdgConfigHome;
    if (originalHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = originalHome;
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('answers git’s own verdict for a representative file path', () => {
    expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(false);
    writeFileSync(join(dir, '.gitignore'), '.qwen/\n');
    expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(true);
  });

  // 【補足】結果をメモ化（キャッシュ）しないことの確認。ルール変更直後の呼び出しで答えが変わる必要がある。
  // '.qwen/*' + '!.qwen/audits/' は「.qwen 配下を除外しつつ audits だけ再包含する」否定パターン。
  it('is fresh by default: a rule edit flips the next answer', () => {
    writeFileSync(join(dir, '.gitignore'), '.qwen/\n');
    expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(true);
    writeFileSync(
      join(dir, '.gitignore'),
      '.qwen/*\n!.qwen/audits/\n!.qwen/audits/**\n',
    );
    expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(false);
  });

  it('treats a non-worktree as not-ignored', () => {
    expect(isGitIgnored(outside, 'anything.md')).toBe(false);
  });

  // Every repository-selecting variable the probe scrubs needs its own
  // pinned arm: deleting any one scrub line ships green unless the fixture
  // proves the -C worktree's verdict still wins under it. Each arm places
  // the foreign state where THAT variable's resolution channel actually
  // reads it, in whichever expectation shape discriminates — a mis-placed
  // rule or a wrong shape passes with or without the scrub line (measured
  // for the gitdir-shaped GIT_INDEX_FILE and worktree-shaped GIT_DIR
  // fixtures: both mutants shipped 9/9 green).
  //
  // 日本語
  // 判定処理が除去するリポジトリ選択用の変数には、それぞれ専用の固定テスト（pinned arm）が必要: 除去処理の
  // どれか 1 行を消しても、その変数の下でも -C のワークツリーの判定が勝つことをフィクスチャが証明しない限り、
  // テストは緑のまま出荷されてしまう。各ケースは、その変数の解決経路が「実際に読む場所」に foreign の状態を置き、
  // 判別可能な期待値の形を選んでいる――置き場所を誤ったルールや誤った期待値の形では、除去の行があっても無くても
  // 通ってしまう（gitdir 形の GIT_INDEX_FILE と worktree 形の GIT_DIR のフィクスチャで実測: どちらの
  // ミュータント（わざと壊した版）も 9/9 緑で通った）。

  it('answers for the -C worktree even when GIT_WORK_TREE points elsewhere', () => {
    const foreign = mkdtempSync(join(tmpdir(), 'git-ignore-foreign-'));
    execFileSync('git', ['init', '-q'], {
      cwd: foreign,
      env: scrubbedInitEnv(),
    });
    writeFileSync(join(foreign, '.gitignore'), '.qwen/\n');
    const saved = process.env['GIT_WORK_TREE'];
    const savedGitDir = process.env['GIT_DIR'];
    // GIT_WORK_TREE needs a paired GIT_DIR to be legal; point both at the
    // foreign repo.
    // GIT_WORK_TREE が有効になるには対の GIT_DIR が必要なので、両方を foreign のリポジトリに向ける。
    process.env['GIT_WORK_TREE'] = foreign;
    process.env['GIT_DIR'] = join(foreign, '.git');
    try {
      // dir itself has no ignore rules: the foreign tree's .qwen/ rule
      // must not answer for it.
      // dir 自身には ignore ルールが無い: foreign ツリーの .qwen/ ルールが dir の答えになってはならない。
      expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(false);
    } finally {
      if (saved === undefined) delete process.env['GIT_WORK_TREE'];
      else process.env['GIT_WORK_TREE'] = saved;
      if (savedGitDir === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = savedGitDir;
      rmSync(foreign, { recursive: true, force: true });
    }
  });

  it('answers for the -C worktree even when GIT_DIR points elsewhere', () => {
    // With GIT_WORK_TREE unset, check-ignore never consults the foreign
    // worktree's .gitignore — the rule must sit in the foreign gitdir's
    // info/exclude (the GIT_COMMON_DIR arm's shape) or the arm passes with
    // or without its scrub line.
    // GIT_WORK_TREE が未設定だと check-ignore は foreign ワークツリーの .gitignore を一切参照しない――
    // そのためルールは foreign の gitdir の info/exclude に置く必要がある（GIT_COMMON_DIR のケースと同じ形）。
    // そうしないと、除去の行があっても無くてもこのケースは通ってしまう。
    const foreign = mkdtempSync(join(tmpdir(), 'git-ignore-foreign-'));
    execFileSync('git', ['init', '-q'], {
      cwd: foreign,
      env: scrubbedInitEnv(),
    });
    mkdirSync(join(foreign, '.git', 'info'), { recursive: true });
    writeFileSync(join(foreign, '.git', 'info', 'exclude'), '.qwen/\n');
    const saved = process.env['GIT_DIR'];
    process.env['GIT_DIR'] = join(foreign, '.git');
    try {
      expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(false);
    } finally {
      if (saved === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = saved;
      rmSync(foreign, { recursive: true, force: true });
    }
  });

  it('answers for the -C worktree even when GIT_INDEX_FILE points elsewhere', () => {
    // check-ignore answers "not ignored" for a path tracked in the index it
    // reads, so this arm inverts: the probe path is tracked in the FOREIGN
    // index and ignored by dir's own rules. While the probe scrubs
    // GIT_INDEX_FILE the -C repo's empty index answers and the path stays
    // ignored; deleting the scrub lets the foreign index report it as
    // tracked and flips the verdict. (A foreign gitdir — not an index file
    // — fataled check-ignore either way, so that shape could not pin.)
    //
    // 日本語
    // check-ignore は、読み込んだインデックスで追跡されているパスについては「無視されない」と答えるので、
    // このケースは逆向きにする: 調べるパスは foreign のインデックスでは追跡済みで、dir 自身のルールでは無視対象。
    // 判定処理が GIT_INDEX_FILE を除去している間は -C リポジトリの空のインデックスが答えるのでパスは無視されたまま。
    // 除去を消すと foreign のインデックスが「追跡済み」と報告し、判定が反転する。
    // （インデックスファイルではなく foreign の gitdir を指す形では、どちらにしても check-ignore が致命的エラーになり、
    // 固定テストにならなかった。）
    const foreign = mkdtempSync(join(tmpdir(), 'git-ignore-foreign-'));
    execFileSync('git', ['init', '-q'], {
      cwd: foreign,
      env: scrubbedInitEnv(),
    });
    mkdirSync(join(foreign, '.qwen', 'audits'), { recursive: true });
    writeFileSync(join(foreign, '.qwen', 'audits', 'x.md'), 'tracked\n');
    execFileSync('git', ['-C', foreign, 'add', '.qwen/audits/x.md'], {
      env: scrubbedInitEnv(),
    });
    writeFileSync(join(dir, '.gitignore'), '.qwen/\n');
    const saved = process.env['GIT_INDEX_FILE'];
    process.env['GIT_INDEX_FILE'] = join(foreign, '.git', 'index');
    try {
      expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(true);
    } finally {
      if (saved === undefined) delete process.env['GIT_INDEX_FILE'];
      else process.env['GIT_INDEX_FILE'] = saved;
      rmSync(foreign, { recursive: true, force: true });
    }
  });

  it('answers for the -C worktree even when GIT_OBJECT_DIRECTORY points elsewhere', () => {
    // check-ignore never consults the object store for RULES, but a
    // nonexistent object directory kills repository setup outright (fatal,
    // exit 128) — an ambient stale value flips an ignored path to
    // not-ignored through the catch unless the probe scrubs it. The ambient
    // value is a path that does not exist; dir's own rule keeps the
    // expected verdict true.
    //
    // 日本語
    // check-ignore はルールを調べるためにオブジェクトストアを参照することはないが、存在しないオブジェクト
    // ディレクトリがあるとリポジトリの初期化処理自体が失敗する（致命的エラー、終了コード 128）――周囲に古い値が
    // 残っていると、判定処理がそれを除去しない限り、catch 経由で「無視される」パスが「無視されない」に反転する。
    // 周囲の値は存在しないパスにしてあり、dir 自身のルールによって期待値は true のままになる。
    writeFileSync(join(dir, '.gitignore'), '.qwen/\n');
    const saved = process.env['GIT_OBJECT_DIRECTORY'];
    process.env['GIT_OBJECT_DIRECTORY'] = join(dir, 'no-such-object-store');
    try {
      expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(true);
    } finally {
      if (saved === undefined) delete process.env['GIT_OBJECT_DIRECTORY'];
      else process.env['GIT_OBJECT_DIRECTORY'] = saved;
    }
  });

  it('answers for the -C worktree even when GIT_COMMON_DIR points elsewhere', () => {
    // GIT_COMMON_DIR selects where check-ignore resolves info/exclude and
    // config, so the foreign rule must sit in the foreign COMMON DIR's
    // info/exclude (a worktree .gitignore would not reach through it).
    // GIT_COMMON_DIR は check-ignore が info/exclude と config を解決する場所を選ぶので、foreign のルールは
    // foreign の共通ディレクトリ（COMMON DIR）の info/exclude に置く必要がある（ワークツリーの .gitignore では届かない）。
    const foreign = mkdtempSync(join(tmpdir(), 'git-ignore-common-'));
    execFileSync('git', ['init', '-q'], {
      cwd: foreign,
      env: scrubbedInitEnv(),
    });
    mkdirSync(join(foreign, '.git', 'info'), { recursive: true });
    writeFileSync(join(foreign, '.git', 'info', 'exclude'), '.qwen/\n');
    const saved = process.env['GIT_COMMON_DIR'];
    process.env['GIT_COMMON_DIR'] = join(foreign, '.git');
    try {
      expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(false);
    } finally {
      if (saved === undefined) delete process.env['GIT_COMMON_DIR'];
      else process.env['GIT_COMMON_DIR'] = saved;
      rmSync(foreign, { recursive: true, force: true });
    }
  });

  it('answers for the -C worktree even when GIT_CONFIG_COUNT injects config', () => {
    // COUNT activates the inline KEY_<n>/VALUE_<n> channel; aim it at a
    // foreign excludesFile. Without the COUNT scrub the injected rule
    // answers for the -C worktree (measured: the verdict flips to true).
    // COUNT はインライン設定の経路（KEY_<n>/VALUE_<n>）を有効にする。それを foreign の excludesFile に向ける。
    // COUNT を除去しないと、注入されたルールが -C ワークツリーの答えになってしまう（実測: 判定が true に反転する）。
    // 【補足】GIT_CONFIG_COUNT=1 + KEY_0/VALUE_0 は「git -c core.excludesFile=... と同じ設定を環境変数で渡す」仕組み。
    const excludes = join(outside, 'foreign-excludes');
    writeFileSync(excludes, '.qwen/\n');
    const savedCount = process.env['GIT_CONFIG_COUNT'];
    const savedKey = process.env['GIT_CONFIG_KEY_0'];
    const savedValue = process.env['GIT_CONFIG_VALUE_0'];
    process.env['GIT_CONFIG_COUNT'] = '1';
    process.env['GIT_CONFIG_KEY_0'] = 'core.excludesFile';
    process.env['GIT_CONFIG_VALUE_0'] = excludes;
    try {
      expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(false);
    } finally {
      if (savedCount === undefined) delete process.env['GIT_CONFIG_COUNT'];
      else process.env['GIT_CONFIG_COUNT'] = savedCount;
      if (savedKey === undefined) delete process.env['GIT_CONFIG_KEY_0'];
      else process.env['GIT_CONFIG_KEY_0'] = savedKey;
      if (savedValue === undefined) delete process.env['GIT_CONFIG_VALUE_0'];
      else process.env['GIT_CONFIG_VALUE_0'] = savedValue;
    }
  });

  it('answers for the -C worktree even when GIT_CONFIG_PARAMETERS injects config', () => {
    // PARAMETERS is the sibling inline-config channel git itself uses to
    // propagate -c options to child processes; aim it at a foreign
    // excludesFile. Without the scrub the injected rule answers for the
    // -C worktree (measured: the verdict flips to true). Forward slashes
    // keep the fixture parseable on Windows, as in the redirect arm.
    // PARAMETERS は、git 自身が -c オプションを子プロセスに伝えるのに使う、もう一つのインライン設定経路。
    // それを foreign の excludesFile に向ける。除去しないと注入されたルールが -C ワークツリーの答えになる
    // （実測: 判定が true に反転する）。スラッシュ区切りにしているのは、リダイレクトのケースと同様、
    // Windows でもフィクスチャが解析可能であるようにするため。
    const excludes = join(outside, 'foreign-excludes');
    writeFileSync(excludes, '.qwen/\n');
    const saved = process.env['GIT_CONFIG_PARAMETERS'];
    process.env['GIT_CONFIG_PARAMETERS'] = `'core.excludesfile'='${excludes
      .split('\\')
      .join('/')}'`;
    try {
      expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(false);
    } finally {
      if (saved === undefined) delete process.env['GIT_CONFIG_PARAMETERS'];
      else process.env['GIT_CONFIG_PARAMETERS'] = saved;
    }
  });

  it('answers for the -C worktree even when the config files redirect elsewhere', () => {
    // GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM redirect the config files;
    // point both at a foreign gitconfig whose core.excludesFile carries the
    // rule. beforeEach's GIT_CONFIG_NOSYSTEM stays in place: the probe
    // closes the system tier itself, and unsetting the pin here would let
    // the host's real /etc/gitconfig answer for the fixture — a red suite
    // on any host whose system config matches the probe path.
    // GIT_CONFIG_GLOBAL と GIT_CONFIG_SYSTEM は設定ファイルの場所を差し替える。両方を、core.excludesFile にルールを
    // 持つ foreign の gitconfig に向ける。beforeEach の GIT_CONFIG_NOSYSTEM はそのまま残す: 判定処理は
    // システム階層を自分で閉じており、ここで固定を外すとホストの本物の /etc/gitconfig がフィクスチャに答えてしまう――
    // システム設定が調べるパスに一致するホストではスイートが赤（失敗）になる。
    const excludes = join(outside, 'foreign-excludes');
    writeFileSync(excludes, '.qwen/\n');
    // Git config treats backslashes as escapes, so a platform-native
    // Windows path would leave the fixture unparseable there; git accepts
    // forward slashes on every platform.
    // git の設定ファイルではバックスラッシュがエスケープ文字として扱われるため、Windows ネイティブのパスのままだと
    // フィクスチャが解析できなくなる。git はどのプラットフォームでもスラッシュ区切りを受け付ける。
    const foreignConfig = join(outside, 'foreign-gitconfig');
    writeFileSync(
      foreignConfig,
      `[core]\n\texcludesFile = ${excludes.split('\\').join('/')}\n`,
    );
    const savedGlobal = process.env['GIT_CONFIG_GLOBAL'];
    const savedSystem = process.env['GIT_CONFIG_SYSTEM'];
    process.env['GIT_CONFIG_GLOBAL'] = foreignConfig;
    process.env['GIT_CONFIG_SYSTEM'] = foreignConfig;
    try {
      expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(false);
    } finally {
      if (savedGlobal === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
      else process.env['GIT_CONFIG_GLOBAL'] = savedGlobal;
      if (savedSystem === undefined) delete process.env['GIT_CONFIG_SYSTEM'];
      else process.env['GIT_CONFIG_SYSTEM'] = savedSystem;
    }
  });

  // The pathspec-magic family is the same fatal-128 → catch →
  // false-not-ignored class as GIT_OBJECT_DIRECTORY: any one of them makes
  // check-ignore reject every pathspec outright (exit 128), so each member
  // of the family needs a pin — set the variable, dir's own rule keeps the
  // expected verdict true.
  //
  // 日本語
  // pathspec マジック系の変数群は、GIT_OBJECT_DIRECTORY と同じ「致命的エラー 128 → catch → 誤って『無視されない』」
  // という類型: どれか 1 つでも設定されていると check-ignore はすべての pathspec を拒否する（終了コード 128）ので、
  // 変数ごとに固定テストが必要――変数を設定しても、dir 自身のルールにより期待値は true のまま、という形で確かめる。
  it.each([
    'GIT_LITERAL_PATHSPECS',
    'GIT_GLOB_PATHSPECS',
    'GIT_NOGLOB_PATHSPECS',
    'GIT_ICASE_PATHSPECS',
  ])('answers for the -C worktree even when %s is set', (variable) => {
    writeFileSync(join(dir, '.gitignore'), '.qwen/\n');
    const saved = process.env[variable];
    process.env[variable] = '1';
    try {
      expect(isGitIgnored(dir, '.qwen/audits/x.md')).toBe(true);
    } finally {
      if (saved === undefined) delete process.env[variable];
      else process.env[variable] = saved;
    }
  });

  it('answers for a dash-leading path thanks to the -- separator', () => {
    // Without '--' a dash-leading path reaches check-ignore in option
    // position (unknown switch, exit 129) and the catch reads it as
    // not-ignored — a flipped verdict for exactly the paths the separator
    // exists for.
    // '--' が無いと、'-' で始まるパスは check-ignore のオプション位置に渡ってしまい（未知のスイッチ、終了コード 129）、
    // catch が「無視されない」と読む――区切りが存在する理由そのものであるパスで、判定が反転してしまう。
    writeFileSync(join(dir, '.gitignore'), '-weird.md\n');
    expect(isGitIgnored(dir, '-weird.md')).toBe(true);
  });

  // ':' is a reserved Win32 filename character, so the fixture directory
  // cannot be created on Windows.
  // ':' は Win32 のファイル名で予約された文字なので、Windows ではフィクスチャのディレクトリを作れない。
  it.skipIf(process.platform === 'win32')(
    'probes a colon-leading path literally, not as pathspec magic',
    () => {
      mkdirSync(join(dir, ':weird', '.qwen'), { recursive: true });
      // Without the './' disambiguation git parses ':weird/...' as a
      // pathspec magic and answers the wrong pathname (ignored here while
      // the literal directory is not).
      // './' による曖昧さ回避が無いと、git は ':weird/...' を pathspec マジックとして解釈し、別のパス名について答えてしまう
      // （文字どおりのディレクトリは無視されていないのに、ここでは「無視される」と答える）。
      expect(isGitIgnored(dir, ':weird/.qwen/x.md')).toBe(false);
      writeFileSync(join(dir, '.gitignore'), ':weird/.qwen/\n');
      expect(isGitIgnored(dir, ':weird/.qwen/x.md')).toBe(true);
    },
  );

  // The shim is a shebang script named `git` fronting PATH — a shape
  // Windows cannot execute, so the arm skips there (as the colon arm does
  // for its own platform reason).
  // シム（shim）は PATH の先頭に置いた `git` という名前の shebang スクリプト――Windows では実行できない形なので、
  // このケースは Windows でスキップする（コロンのケースが自分のプラットフォーム上の理由でスキップするのと同様）。
  // 【補足】シムの中身は `exec sleep 30` で、「固まって応答しない git」を模擬する。
  it.skipIf(process.platform === 'win32')(
    'kills a wedged probe at the caller’s deadline and reads it as not-ignored',
    () => {
      // This pins the caller-supplied timeoutMs wiring; the default
      // deadline has its own arm below. The blocking shim stands in for a
      // wedged check-ignore on a worktree the caller does not control.
      // これは呼び出し側が指定する timeoutMs の配線を固定するテスト。既定の期限は下に専用のケースがある。
      // 固まるシムは、呼び出し側が制御できないワークツリー上で固まった check-ignore の代役。
      const shimDir = mkdtempSync(join(tmpdir(), 'git-ignore-shim-'));
      writeFileSync(join(shimDir, 'git'), '#!/bin/sh\nexec sleep 30\n', {
        mode: 0o755,
      });
      const savedPath = process.env['PATH'];
      process.env['PATH'] = `${shimDir}${delimiter}${savedPath ?? ''}`;
      try {
        // A 500 ms kill and a 5 s kill both yield false; only the elapsed
        // time distinguishes the caller deadline from the 5 s default.
        // 500 ms で強制終了しても 5 秒で強制終了しても結果は false。呼び出し側の期限と既定の 5 秒を区別できるのは経過時間だけ。
        const start = Date.now();
        expect(isGitIgnored(dir, 'anything.md', 500)).toBe(false);
        // A lower bound too: without it the arm passes vacuously (~0 ms)
        // wherever the shim cannot run (a noexec tmpdir, a PATH walk that
        // skips it), so the wiring would ship green unpinned.
        // 下限も確認する: これが無いと、シムが実行できない環境（noexec の tmpdir、シムを飛ばす PATH 探索）では
        // このケースが空振りで（約 0 ms で）通ってしまい、配線が固定されないまま緑で出荷されてしまう。
        // 【補足】expectWithinLatencyBudget は CI 負荷を考慮した上限時間のアサーション（test-utils/latency-budget.ts）。
        expect(Date.now() - start).toBeGreaterThanOrEqual(400);
        expectWithinLatencyBudget(Date.now() - start, 2500);
      } finally {
        if (savedPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = savedPath;
        rmSync(shimDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'kills a wedged probe at the default deadline',
    () => {
      // Same blocking shim, no explicit deadline: every no-arg caller
      // (e.g. team-memory-git-status.ts) rides GIT_TIMEOUT_MS, and no
      // other arm pins its value.
      // 同じ固まるシムで、期限を明示しない: 引数なしで呼ぶすべての呼び出し側（例: team-memory-git-status.ts）は
      // GIT_TIMEOUT_MS（既定 5 秒）に頼っており、その値を固定する他のケースは無い。
      // 【補足】末尾の 15000 はこのテスト自体のタイムアウト（ミリ秒）。
      const shimDir = mkdtempSync(join(tmpdir(), 'git-ignore-shim-'));
      writeFileSync(join(shimDir, 'git'), '#!/bin/sh\nexec sleep 30\n', {
        mode: 0o755,
      });
      const savedPath = process.env['PATH'];
      process.env['PATH'] = `${shimDir}${delimiter}${savedPath ?? ''}`;
      try {
        const start = Date.now();
        expect(isGitIgnored(dir, 'anything.md')).toBe(false);
        const elapsed = Date.now() - start;
        expect(elapsed).toBeGreaterThanOrEqual(4000);
        expectWithinLatencyBudget(elapsed, 8000);
      } finally {
        if (savedPath === undefined) delete process.env['PATH'];
        else process.env['PATH'] = savedPath;
        rmSync(shimDir, { recursive: true, force: true });
      }
    },
    15000,
  );
});
