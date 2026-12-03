/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { isInertLicense, resolveTestScope } from './workspace-scope.js';
import type { WorkspacePackage } from './workspaces.js';

// 【補足】このファイルの役割: workspace-scope.ts の resolveTestScope() と isInertLicense() の単体テスト。
// resolveTestScope() は `qwen review build-test` が「変更ファイル一覧から、どのワークスペースのテストを走らせるか」を
// 決める純粋関数で、戻り値は { workspaces: 実行対象ディレクトリ（ソート済み）, caveat?: 範囲の限界を説明する注意書き }。
// 検証している主な規則:
//   1. 変更されたワークスペースと、その「逆依存（それを使う側）」の推移閉包を実行対象にする（依存先側へは広げない）。
//   2. test スクリプトの無いパッケージは実行対象・分母から除く。
//   3. どのワークスペースにも属さない影響ファイル（scripts/・ルート package.json・README 等）は caveat で開示する。
//      ただし LICENSE 系・docs/ 配下・CI/CHANGELOG/ドットファイルは開示もしない（毎回出る注意は読み飛ばされるため）。
//   4. 実行対象がテスト可能な総数の「半数を厳密に超える」と、絞り込みになっていない旨を caveat に書く。
//   5. ルート package.json のテスト、読めないマニフェスト（skipped）、名前衝突などの特殊ケース。
// ファイルシステムは使わず、WorkspacePackage の配列を直接組み立てて入力する。

// 【補足】ワークスペースの glob（package.json の "workspaces" に相当）。多くのテストで共有する。
const GLOBS = ['packages/*'];

// 【補足】WorkspacePackage を短く作るテスト用ファクトリ。deps は依存するパッケージ名、scripts は定義済みの
// npm スクリプト名（既定は ['test'] = テスト可能）。`({ ... })` は式としてオブジェクトリテラルを返すアロー関数の書き方。
const p = (
  dir: string,
  name: string,
  deps: string[] = [],
  scripts: string[] = ['test'],
): WorkspacePackage => ({ dir, name, scripts, deps });

// Seven packages: core <- mid <- top is the dependency chain, the rest are
// islands — big enough that a three-package closure stays under the half cap.
// 七つのパッケージを用意する。
// core に mid が、mid に top が依存し、残りは独立している。
// 依存関係をたどって得る三つが全体の半数を超えない構成にする。
const PKGS: WorkspacePackage[] = [
  p('packages/core', '@x/core'),
  p('packages/mid', '@x/mid', ['@x/core']),
  p('packages/top', '@x/top', ['@x/mid']),
  p('packages/i1', '@x/i1'),
  p('packages/i2', '@x/i2'),
  p('packages/i3', '@x/i3'),
  p('packages/i4', '@x/i4'),
];

describe('resolveTestScope', () => {
  // 【補足】最も基本的なケース: 依存関係の無いワークスペース 1 つだけの変更なら、そこだけが対象で caveat も無い。
  it('scopes a single-workspace diff to that workspace', () => {
    const scope = resolveTestScope({
      changed: ['packages/i1/src/a.ts'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope).toEqual({ workspaces: ['packages/i1'] });
  });

  it('includes the transitive reverse-dependency closure of the diff', () => {
    // A behaviour change in core can fail top's suite with mid unchanged in
    // between — the compile catches none of that, only top's tests do.
    // core の動作が変わると、途中の mid に変更がなくても top のテストが失敗し得る。
    // コンパイルでは検出できず、top のテストで初めて分かる。
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope).toEqual({
      workspaces: ['packages/core', 'packages/mid', 'packages/top'],
    });
  });

  it('follows a reverse-alphabetical chain — the closure is a fixed point, not one pass', () => {
    // a-app <- m-adapter <- z-core: the outer dependent sorts BEFORE its
    // intermediate, so a single pass over the alphabet ends before reaching
    // it and silently drops the suite most likely to catch the break.
    // a-app、m-adapter、z-core の例では、間接的に依存するパッケージの名前が仲介するパッケージより先に並ぶ。
    // 名前順に1回調べるだけではそこまで到達できず、不具合を見つける可能性の高いテストが黙って外れる。
    const chain: WorkspacePackage[] = [
      p('packages/a-app', '@x/a-app', ['@x/m-adapter']),
      p('packages/m-adapter', '@x/m-adapter', ['@x/z-core']),
      p('packages/z-core', '@x/z-core'),
      p('packages/i1', '@x/i1'),
      p('packages/i2', '@x/i2'),
      p('packages/i3', '@x/i3'),
    ];
    const scope = resolveTestScope({
      changed: ['packages/z-core/src/a.ts'],
      globs: GLOBS,
      packages: chain,
      skipped: [],
    });
    expect(scope).toEqual({
      workspaces: ['packages/a-app', 'packages/m-adapter', 'packages/z-core'],
    });
  });

  it('does not drag in the DEPENDENCIES of a changed leaf', () => {
    // top merely uses mid and core; changing top cannot have broken them, and
    // a closure that walked forward edges would grow into the whole monorepo.
    // top は mid と core を利用しているだけなので、自身の変更でそれらが壊れることはない。
    // 依存先側へたどると、対象はモノレポ全体に広がってしまう。
    const scope = resolveTestScope({
      changed: ['packages/top/src/a.ts'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope).toEqual({ workspaces: ['packages/top'] });
  });

  it('excludes members with no test script — the list is exactly the suites that run', () => {
    // mid depends on core but defines only a build script: naming it would
    // claim coverage nothing can run.
    // mid は core に依存しているが、ビルドスクリプトしかない。
    // テスト対象として挙げると、実行できないテストまでカバーしたことになる。
    const withBuildOnly: WorkspacePackage[] = [
      p('packages/core', '@x/core'),
      p('packages/mid', '@x/mid', ['@x/core'], ['build']),
      p('packages/top', '@x/top', ['@x/mid']),
      p('packages/i1', '@x/i1'),
      p('packages/i2', '@x/i2'),
      p('packages/i3', '@x/i3'),
      p('packages/i4', '@x/i4'),
    ];
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: withBuildOnly,
      skipped: [],
    });
    expect(scope).toEqual({
      workspaces: ['packages/core', 'packages/top'],
    });
  });

  // 【補足】どのワークスペースにも属さない影響ファイル（scripts/prepare.js）が混ざっても、ワークスペース側の
  // 対象は通常どおり計算し、そのファイル名を caveat に挙げることを検証する。
  it('records a caveat for an influential file outside every workspace, and still runs the closure', () => {
    const scope = resolveTestScope({
      changed: ['packages/i1/src/a.ts', 'scripts/prepare.js'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope.workspaces).toEqual(['packages/i1']);
    expect(scope.caveat).toContain('scripts/prepare.js');
    expect(scope.caveat).toContain('outside every workspace');
  });

  // 【補足】ルートの package.json はテストスクリプト自体を定義するので、変更されれば caveat に挙げることを検証する。
  it('treats the root package.json as influential — it defines the test scripts themselves', () => {
    const scope = resolveTestScope({
      changed: ['package.json'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope.workspaces).toEqual([]);
    expect(scope.caveat).toContain('package.json');
  });

  it('discloses — softly, not as incompleteness — a member a negation excludes', () => {
    // !packages/desktop is a separate toolchain with its own lockfile; a diff
    // inside it cannot fail any included workspace's suite, so it earns no
    // incomplete-scope caveat. But its own suite was not run either, and
    // "nothing is silent" covers that: a softer line says what did not run.
    // !packages/desktop は独自のロックファイルとツールチェーンを持つ。
    // その内部の差分で、含まれるワークスペースのテストが失敗することはないので、対象範囲の不完全さとしては挙げない。
    // ただしデスクトップ自身のテストも走らせていないため、その点を軽い注意として明示する。
    const scope = resolveTestScope({
      changed: ['packages/desktop/src/main.rs'],
      globs: ['packages/*', '!packages/desktop'],
      packages: PKGS,
      skipped: [],
    });
    expect(scope.workspaces).toEqual([]);
    expect(scope.caveat).toContain('packages/desktop/src/main.rs');
    expect(scope.caveat).toContain('were not run');
    expect(scope.caveat).not.toContain('outside every workspace');
  });

  it('obliges no test and no caveat for a diff of LICENSE-family files alone', () => {
    // A LICENSE edit cannot fail any suite; it earns neither a run nor a
    // disclosure. The empty scoped set is the honest answer, and the caller
    // reports "nothing to run" as complete.
    // LICENSE の編集ではどのテストも壊れないので、テストも注意書きも足さない。
    // 対象は空が正しく、呼び出し側は「実行対象なし」で完了と報告する。
    const scope = resolveTestScope({
      changed: ['LICENSE', 'legal/LICENSE.txt'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope).toEqual({ workspaces: [] });
  });

  it('treats docs-classified prose as caveat-worthy — in-tree prose can be load-bearing', () => {
    // This repo's own root AGENTS.md is classified docs and is read and
    // asserted on by packages/cli's load-rules.test.ts. When the cost of
    // erring is a sentence of disclosure, err toward disclosing.
    // このリポジトリのルートの AGENTS.md は文書に分類されるが、packages/cli の load-rules.test.ts が読み込んで検査する。
    // 迷ったときのコストが注意書きの1文だけなら、表示する方を選ぶ。
    const scope = resolveTestScope({
      changed: ['README.md', 'AGENTS.md'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope.workspaces).toEqual([]);
    expect(scope.caveat).toContain('README.md');
  });

  // 【補足】LICENSE がコード変更と一緒に含まれていても、LICENSE 分の caveat は付かないことを検証する。
  it('lets a LICENSE ride along without a caveat', () => {
    const scope = resolveTestScope({
      changed: ['LICENSE', 'packages/i1/src/a.ts'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope).toEqual({ workspaces: ['packages/i1'] });
  });

  it('carves out the root docs/ tree — a caveat that fires on most PRs gets ignored', () => {
    // No suite in this repo reads docs/**; root-LEVEL prose (AGENTS.md) keeps
    // its caveat, but the docs tree does not cry wolf on every docs touch.
    // このリポジトリのテストは docs/** を読まない。
    // AGENTS.md のようなルート直下の文章には注意書きを付けるが、docs 配下を変更するたびに誤った注意を出さない。
    const scope = resolveTestScope({
      changed: ['docs/design/review-scoped-tests.md'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope).toEqual({ workspaces: [] });

    const riding = resolveTestScope({
      changed: ['docs/guide.md', 'packages/i1/src/a.ts'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(riding).toEqual({ workspaces: ['packages/i1'] });
  });

  it('carves out CI, changelog, and editor/VCS dotfiles — no workspace suite reads them', () => {
    // Measured at ~38% of recent commits: naming these on every other PR
    // would teach the reader to skim past caveats. The workflow tests that
    // read .github live outside the npm workspaces and are not run either way.
    // 直近のコミットの約38%が該当した。
    // これを頻繁に注意書きへ載せると読み飛ばされる。
    // .github を読むワークフローテストは npm ワークスペースの外にあり、ここではいずれにせよ実行しない。
    const scope = resolveTestScope({
      changed: [
        '.github/workflows/ci.yml',
        'CHANGELOG.md',
        '.gitignore',
        '.vscode/settings.json',
      ],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope).toEqual({ workspaces: [] });
  });

  // 【補足】ルート直下の文章（README.md）がコード変更と一緒にある場合、対象は絞り込んだまま caveat だけ付けることを検証する。
  it('keeps a prose file riding along scoped, but records the caveat', () => {
    const scope = resolveTestScope({
      changed: ['README.md', 'packages/i1/src/a.ts'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope.workspaces).toEqual(['packages/i1']);
    expect(scope.caveat).toContain('README.md');
  });

  it('obliges the workspace suite for prose INSIDE a workspace — the carve-out is location-dependent', () => {
    // isInertLicense is consulted only for files OUTSIDE every workspace:
    // in-tree docs can be executable behaviour, so they keep their suite.
    // isInertLicense はすべてのワークスペースの外にあるファイルだけに適用する。
    // ワークスペース内の文書は実行時の動作に影響する場合があり、そのテストを残す。
    const scope = resolveTestScope({
      changed: ['packages/i1/docs/guide.md'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope).toEqual({ workspaces: ['packages/i1'] });
  });

  // 【補足】半数上限（half cap）の検証: 4 つ中 3 つ（core とその利用側 a, b）が対象になると「半数超」の caveat が付く。
  it('records a caveat when the closure covers more than half the TESTABLE workspaces', () => {
    const hub: WorkspacePackage[] = [
      p('packages/core', '@x/core'),
      p('packages/a', '@x/a', ['@x/core']),
      p('packages/b', '@x/b', ['@x/core']),
      p('packages/island', '@x/island'),
    ];
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: hub,
      skipped: [],
    });
    // Past half, the scoped set still runs — but the report must say it is
    // not a meaningful narrowing.
    // 半数を超えても選んだテストは実行し、十分な絞り込みではなかったことをレポートに明示する。
    expect(scope.workspaces).toEqual([
      'packages/a',
      'packages/b',
      'packages/core',
    ]);
    expect(scope.caveat).toContain('3 of 4 testable workspaces');
    expect(scope.caveat).toContain('more than half');
  });

  it('does not count test-script-less members in the half cap', () => {
    // core plus one dependent is 2 of the 2 TESTABLE suites (the build-only
    // island is not a suite at all) — past half, so caveat.
    // core とその利用側一つで、実行可能なテストは2件中2件。
    // 独立したビルド専用パッケージにはテストがない。
    // 半数を超えるため注意書きが付く。
    const mixed: WorkspacePackage[] = [
      p('packages/core', '@x/core'),
      p('packages/a', '@x/a', ['@x/core']),
      p('packages/island', '@x/island', [], ['build']),
    ];
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: mixed,
      skipped: [],
    });
    expect(scope.caveat).toContain('2 of 2 testable workspaces');
  });

  // 【補足】境界値: 4 つ中 2 つ（ちょうど半数）では caveat を付けない（条件は「>」であって「>=」ではない）ことを検証する。
  it('stays clean at EXACTLY half — the cap is strictly more than half', () => {
    const half: WorkspacePackage[] = [
      p('packages/core', '@x/core'),
      p('packages/a', '@x/a', ['@x/core']),
      p('packages/i1', '@x/i1'),
      p('packages/i2', '@x/i2'),
    ];
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: half,
      skipped: [],
    });
    expect(scope).toEqual({ workspaces: ['packages/a', 'packages/core'] });
  });

  // 【補足】総数が奇数（5）のときの境界: 3/5 は半数超で caveat あり、2/5 は caveat なし。
  // 整数除算や切り捨ての誤り（例: 5/2 を 2 として比較）を検出するための検証。
  // five(depsOfA) は a の依存だけを差し替えて 5 パッケージの構成を作るローカルヘルパー。
  it('pins the cap boundary at ODD counts — 3 of 5 is past half, 2 of 5 is not', () => {
    const five = (depsOfA: string[]): WorkspacePackage[] => [
      p('packages/core', '@x/core'),
      p('packages/a', '@x/a', depsOfA),
      p('packages/i1', '@x/i1'),
      p('packages/i2', '@x/i2'),
      p('packages/i3', '@x/i3'),
    ];
    const past = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      // core <- a and core <- b: closure {a, b, core} = 3 of 5.
      // a と b がそれぞれ core に依存する。
      // core から逆依存をたどると a、b、core の三つで、全5件中3件になる。
      packages: [
        p('packages/core', '@x/core'),
        p('packages/a', '@x/a', ['@x/core']),
        p('packages/b', '@x/b', ['@x/core']),
        p('packages/i1', '@x/i1'),
        p('packages/i2', '@x/i2'),
      ],
      skipped: [],
    });
    expect(past.caveat).toContain('3 of 5 testable workspaces');

    const under = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: five(['@x/core']),
      skipped: [],
    });
    expect(under).toEqual({
      workspaces: ['packages/a', 'packages/core'],
    });
  });

  it('names the broken graph FIRST when caveats compose — nothing is silent', () => {
    // A skipped manifest and an influential outside file both apply; the
    // report carries both, the graph caveat leading — a graph that cannot be
    // computed makes the graph-derived answers the least of its worries.
    // 読み飛ばしたマニフェストと、影響を及ぼし得る外部ファイルが両方あるので、レポートに両方載せる。
    // グラフを計算できなければ、そこから導く結果以前の問題なので、グラフに関する注意を先にする。
    const scope = resolveTestScope({
      changed: ['scripts/x.js', 'packages/i1/src/a.ts'],
      globs: GLOBS,
      packages: PKGS,
      skipped: ['packages/broken'],
    });
    expect(scope.workspaces).toEqual(['packages/i1']);
    expect(scope.caveat).toContain('packages/broken');
    expect(scope.caveat).toContain('does not parse');
    expect(scope.caveat).toContain('scripts/x.js');
    // 【補足】`scope.caveat!` の `!` は非 null アサーション（non-null assertion）。型上 undefined の可能性がある値を
    // 「ここでは必ずある」とコンパイラに伝える（実行時チェックはしない）。indexOf の比較で注意書きの順序を検証している。
    expect(scope.caveat!.indexOf('packages/broken')).toBeLessThan(
      scope.caveat!.indexOf('scripts/x.js'),
    );
  });

  it('treats the root suite as a dependent when it declares a workspace dependency', () => {
    // A root package.json with a test script AND a dependency on the changed
    // workspace is a dependent like any other — its suite must run, or it
    // silently never does while the report claims every dependent was covered.
    // ルートの package.json にテストスクリプトがあり、変更されたワークスペースへの依存もあれば、他の利用側と同様にテストを実行する。
    // 外すと「利用側をすべてカバーした」と報告しながら、ルートのテストがずっと走らない。
    // 【補足】rootPackage はワークスペース glob に含まれないルート package.json を表す任意入力。ディレクトリは '.'。
    const root = p('.', 'root', ['@x/core'], ['test']);
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
      rootPackage: root,
    });
    expect(scope.workspaces).toEqual([
      '.',
      'packages/core',
      'packages/mid',
      'packages/top',
    ]);
    // 4 of the 8 testable suites is exactly half, and the cap is strictly MORE
    // than half — pinning the root-counted arithmetic on the clean side too.
    // 実行可能な8件中4件はちょうど半数。
    // 条件は半数を厳密に超えることなので、ルートを数えても注意が出ない側の境界を確かめる。
    expect(scope.caveat).toBeUndefined();
  });

  it('counts a RUNNING root suite on both sides of the half cap', () => {
    // The root declares a dependency on the changed workspace, so it joins the
    // closure and runs. Workspace-only arithmetic sees 2 of 4 testable (at
    // half, no caveat) while the executed set is really 3 of the 5 testable
    // suites — strictly past half, so the report must say so.
    // ルートは変更ワークスペースに依存するため、集合に加えて実行する。
    // メンバーだけで計算すると4件中2件で半数だが、実際には5件中3件を走らせ、半数を超えるため明示が必要。
    const small: WorkspacePackage[] = [
      p('packages/core', '@x/core'),
      p('packages/a', '@x/a', ['@x/core']),
      p('packages/i1', '@x/i1'),
      p('packages/i2', '@x/i2'),
    ];
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: small,
      skipped: [],
      rootPackage: p('.', 'root', ['@x/core'], ['test']),
    });
    expect(scope.workspaces).toEqual(['.', 'packages/a', 'packages/core']);
    expect(scope.caveat).toContain(
      '3 of 5 testable suites (including the root)',
    );
    expect(scope.caveat).toContain('more than half');
  });

  it('skips a fan-out root suite with a caveat instead of running the whole monorepo as one command', () => {
    // The root's `test` is `npm test --workspaces …`: running it as `npm test`
    // at the root would repeat the ENTIRE suite inside one command deadline —
    // the fallback this module refuses. The root stays in the graph (docs is
    // still reached through it) but leaves the executed set, disclosed.
    // ルートの test は npm test --workspaces 相当なので、ルートで npm test として走らせると単一コマンドの期限内にテスト全体を繰り返す。
    // この方法は採らない。
    // docs をルート経由で拾えるようグラフには残し、実行集合から外したことを知らせる。
    const root = p('.', 'root', ['@x/core'], ['test']);
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
      rootPackage: root,
      rootTestFansOut: true,
    });
    expect(scope.workspaces).toEqual([
      'packages/core',
      'packages/mid',
      'packages/top',
    ]);
    expect(scope.caveat).toContain('fans out');
    expect(scope.caveat).toContain('did not run');
    // `rootTestFansOut` holds for pnpm's `-r` as well, and a caveat naming
    // `--workspaces` would quote a flag such a repo does not contain.
    // rootTestFansOut は pnpm の -r にも該当する。
    // 注意書きに --workspaces を固定すると、そのリポジトリで使っていないフラグを引用してしまう。
    expect(scope.caveat).not.toContain('--workspaces');
  });

  it('does not count a fan-out root in the half-cap denominator', () => {
    // A root suite that cannot run is not a suite the scoped set narrows
    // against: counting it would give 3 of 6 (exactly half, no caveat) while
    // the runnable truth is 3 of 5 — strictly past half, so the cap fires.
    // 実行できないルートテストは絞り込みの分母に含めない。
    // 含めると6件中3件で半数ちょうどとなって注意が出ないが、実際に走らせられる5件のうち3件なので、半数超の注意が必要。
    const five: WorkspacePackage[] = [
      p('packages/core', '@x/core'),
      p('packages/a', '@x/a', ['@x/core']),
      p('packages/b', '@x/b', ['@x/core']),
      p('packages/i1', '@x/i1'),
      p('packages/i2', '@x/i2'),
    ];
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: five,
      skipped: [],
      rootPackage: p('.', 'root', ['@x/core'], ['test']),
      rootTestFansOut: true,
    });
    expect(scope.workspaces).toEqual([
      'packages/a',
      'packages/b',
      'packages/core',
    ]);
    expect(scope.caveat).toContain('3 of 5 testable workspaces');
    expect(scope.caveat).toContain('fans out');
  });

  it('reaches dependents THROUGH a build-only root, without running or counting it', () => {
    // The root has a build script but no test script: it is still a graph
    // node, or every dependent reached through its name is silently dropped.
    // It contributes no suite — not to the run list, not to the half cap.
    // ルートにビルドはあってもテストスクリプトがない。
    // 名前を経由した逆依存を取りこぼさないよう、ルートはグラフのノードに残す。
    // 実行リストにも、半数を計算する際にもテストとしては数えない。
    const root = p('.', 'root', ['@x/core'], ['build']);
    const small: WorkspacePackage[] = [
      p('packages/core', '@x/core'),
      p('packages/docs', '@x/docs', ['root']),
      p('packages/i1', '@x/i1'),
      p('packages/i2', '@x/i2'),
      p('packages/i3', '@x/i3'),
    ];
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: small,
      skipped: [],
      rootPackage: root,
    });
    expect(scope.workspaces).toEqual(['packages/core', 'packages/docs']);
    // 2 of 5 testable — the build-only root must not inflate the denominator.
    // テスト可能な5件中2件。
    // ビルド専用ルートで分母を水増ししない。
    expect(scope.caveat).toBeUndefined();
  });

  // 【補足】skipped（グラフに入れられなかったマニフェスト）が「後の glob に隠された（shadowed）」入れ子の形のとき、
  // caveat がその形を具体的に名指しすることを検証する。
  it('names the glob-shadowed shape in the broken-graph caveat', () => {
    const scope = resolveTestScope({
      changed: ['packages/i1/src/a.ts'],
      globs: GLOBS,
      packages: PKGS,
      skipped: ['packages/foo/nested'],
    });
    expect(scope.caveat).toContain('packages/foo/nested');
    expect(scope.caveat).toContain('shadowed by a later workspace glob');
  });

  it('lets a MEMBER win a name collision with the root', () => {
    // This very repo: the root and packages/cli share the name
    // `@qwen-code/qwen-code`. Last-write-wins on the name map would resolve a
    // dependent of the CLI package to the ROOT, silently dropping the
    // member's own dependents from the closure.
    // このリポジトリでも、ルートと packages/cli は @qwen-code/qwen-code という名前を共有する。
    // 名前マップで後勝ちとしてルートが残ると、CLI パッケージの利用側がルートに結び付き、当のパッケージの逆依存が黙って取りこぼされる。
    const root = p('.', '@x/cli', ['@x/core'], ['test']);
    const colliding: WorkspacePackage[] = [
      p('packages/cli', '@x/cli', ['@x/core']),
      p('packages/core', '@x/core'),
      p('packages/app', '@x/app', ['@x/cli']),
      p('packages/i1', '@x/i1'),
      p('packages/i2', '@x/i2'),
      p('packages/i3', '@x/i3'),
      p('packages/i4', '@x/i4'),
    ];
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: colliding,
      skipped: [],
      rootPackage: root,
    });
    // app depends on the cli NAME — it must resolve to the member, so app's
    // suite is in the closure. (The root is in too: it depends on core.)
    // app は cli の名前を参照している。
    // これがワークスペース内のメンバーに解決して app のテストも集合に加わることを確かめる。
    // ルートも core に依存するので対象となる。
    expect(scope.workspaces).toContain('packages/app');
    expect(scope.workspaces).toContain('packages/cli');
  });

  it('keeps the broken-graph caveat ahead of the half-cap one when both apply', () => {
    // The same input trips the half cap and carries a skipped manifest; both
    // are disclosed — composing, not truncating — with the stronger graph
    // disclosure first.
    // 同じ入力が半数超の条件に該当し、読み飛ばされたマニフェストも含む。
    // 片方で打ち切らず両方を示し、影響の大きいグラフに関する注意を先にする。
    const hub: WorkspacePackage[] = [
      p('packages/core', '@x/core'),
      p('packages/a', '@x/a', ['@x/core']),
      p('packages/b', '@x/b', ['@x/core']),
      p('packages/island', '@x/island'),
    ];
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: hub,
      skipped: ['packages/broken'],
    });
    expect(scope.caveat).toContain('does not parse');
    expect(scope.caveat).toContain('packages/broken');
    expect(scope.caveat).toContain('more than half');
    expect(scope.caveat!.indexOf('does not parse')).toBeLessThan(
      scope.caveat!.indexOf('more than half'),
    );
  });

  it('discloses an affected dir the globs claim but no manifest populates', () => {
    // packages/sdk-python matches packages/* but has no package.json, so it is
    // no graph member; an empty scoped set there must not read as a complete
    // answer (the root can still define a script such a diff can fail).
    // packages/sdk-python は packages/* に一致するが package.json がなく、グラフに入らない。
    // この場所の差分で選ばれたテストがゼロでも、調査が完了したという意味にはならない。
    // ルートが定義するスクリプトが失敗する可能性は残る。
    const scope = resolveTestScope({
      changed: ['packages/sdk-python/src/x.py'],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope.workspaces).toEqual([]);
    expect(scope.caveat).toContain('packages/sdk-python');
    expect(scope.caveat).toContain('no readable');
  });

  it('decides the half cap on the TESTABLE count, not the member count', () => {
    // core plus one dependent is 2 of the 2 testable suites but only 2 of the
    // 5 members (three build-only islands). The cap must fire on the testable
    // denominator — a comparison against packages.length would let a run that
    // narrows nothing pass undisclosed.
    // core と利用側一つは、テスト可能な2件のうち2件だが、全メンバーでは5件中2件となる。
    // 残り三つは独立したビルド専用パッケージ。
    // packages.length を分母にすると実質まったく絞れていない実行に注意が出ないので、実行可能な数との比較を確認する。
    const mixed: WorkspacePackage[] = [
      p('packages/core', '@x/core'),
      p('packages/a', '@x/a', ['@x/core']),
      p('packages/b1', '@x/b1', [], ['build']),
      p('packages/b2', '@x/b2', [], ['build']),
      p('packages/b3', '@x/b3', [], ['build']),
    ];
    const scope = resolveTestScope({
      changed: ['packages/core/src/a.ts'],
      globs: GLOBS,
      packages: mixed,
      skipped: [],
    });
    expect(scope.workspaces).toEqual(['packages/a', 'packages/core']);
    expect(scope.caveat).toContain('2 of 2 testable workspaces');
  });

  // 【補足】変更ファイルが 0 件なら、対象は空で caveat も無いことを検証する。
  it('returns an empty scoped set for an empty diff', () => {
    const scope = resolveTestScope({
      changed: [],
      globs: GLOBS,
      packages: PKGS,
      skipped: [],
    });
    expect(scope).toEqual({ workspaces: [] });
  });
});

// 【補足】isInertLicense(path) は「どのテストにも影響しえないライセンス系ファイルか」を判定する。true のファイルは
// ワークスペース外にあっても caveat を出さない。誤って true にすると影響ファイルの開示漏れになるので、
// true になるべきもの・なってはいけないものの両方を列挙して固定している。
// `filter` の結果を期待配列と比べるのは、失敗時にどのパスが誤判定されたかがメッセージに出るようにするため。
describe('isInertLicense', () => {
  it('is the license family — with and without suffixes or text extensions', () => {
    // Inert: extensionless license files and their suffixed/plural variants.
    // Filtered so a failure names the misclassified path.
    // 影響のない拡張子なしのライセンスファイルと、接尾辞付き・複数形の名前。
    // 判定を誤ったパスが失敗メッセージに出るよう絞り込む。
    const inert = [
      'LICENSE',
      'LICENCE',
      'LICENSES',
      'COPYING',
      'LICENSE-MIT',
      'NOTICES.txt',
      'NOTICE',
      'legal/LICENSE.txt',
      'LICENSES.md',
    ];
    expect(inert.filter((f) => isInertLicense(f))).toEqual(inert);
  });

  it('keeps everything else influential — prose, executables, configs, lockfiles', () => {
    // `LICENSE.js` is code wearing a license name. Docs-classified prose is
    // NOT inert: this repo's own root AGENTS.md is asserted on by
    // packages/cli's load-rules.test.ts. `UNLICENSE` and `vendor/MYLICENSE`
    // pin the regex's path anchor; `LICENSE-MIT.js` pins the dash group's
    // refusal to swallow an extension. `package-lock.json` changes installed
    // versions; integration tests are suites themselves.
    // LICENSE.js はライセンス名を付けたコード。
    // 文書に分類される文章も、このリポジトリのルートの AGENTS.md を packages/cli の load-rules.test.ts が検査するように、動作に影響し得る。
    // UNLICENSE と vendor/MYLICENSE で正規表現のパスの境界を、LICENSE-MIT.js でハイフンから始まる部分が拡張子を飲み込まないことを確かめる。
    // package-lock.json は導入バージョンに影響し、統合テストはそれ自体がテストである。
    const influential = [
      'scripts/build.js',
      '.github/workflows/ci.yml',
      'package.json',
      'package-lock.json',
      'integration-tests/cli.test.ts',
      'README.md',
      'AGENTS.md',
      'docs/guide.md',
      'LICENSE.js',
      'LICENSE-MIT.js',
      'UNLICENSE',
      'vendor/MYLICENSE',
      'scripts/README.md',
      '.eslintrc.json',
    ];
    expect(influential.filter((f) => isInertLicense(f))).toEqual([]);
  });
});
