/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  workspaceDirFor,
  isWorkspaceMember,
  isNegationExcluded,
  affectedWorkspaces,
  buildSetFor,
  dependencyClosure,
  chainsCommands,
  declaredBuildHeapMb,
  hasUnmodeledWorkspaceGlob,
  readWorkspaceGlobs,
  readRootPackage,
  readWorkspacePackages,
  reverseDependencyClosure,
  rootBuildFanOutScript,
  scriptFansOut,
  type WorkspacePackage,
} from './workspaces.js';

// 【補足】このファイルの役割: workspaces.ts（npm/pnpm ワークスペースの解析と依存グラフ計算）の単体テスト。
// workspaces.ts は `qwen review build-test`（packages/cli/src/commands/review/build-test.ts、lib/npm-toolchain.ts）が
// 「差分が触れたパッケージだけを、依存順に、利用側も含めてビルド・テストする」ための土台で、全パッケージのビルドが
// レビューの期限内に終わらない問題を避ける目的で作られた。主な検証対象:
//   - ファイル → 所属ワークスペースの判定（workspaceDirFor / isWorkspaceMember / isNegationExcluded）。
//     npm と同じ「glob は記載順に評価し、最後に一致したものが勝つ」規則に従うか。
//   - ルート package.json とメンバーの package.json の読み取り（readWorkspaceGlobs / readRootPackage /
//     readWorkspacePackages）。壊れたマニフェストは例外にせず skipped として報告する。
//   - スクリプト文字列の解析（scriptFansOut / chainsCommands / rootBuildFanOutScript / declaredBuildHeapMb）。
//   - 依存グラフ（affectedWorkspaces / dependencyClosure / reverseDependencyClosure / buildSetFor）。
// 純粋関数は文字列・配列で、ファイルを読む関数は mkdtempSync で作った一時ディレクトリで検証する。

// This repo's own globs, in this repo's own order. The order is the point: npm
// evaluates them in sequence and the last match wins.
// このリポジトリで実際に使う glob とその順序。
// npm は記載順に評価し、最後に一致したものが優先されるため、順番が重要。
const GLOBS = [
  'packages/*',
  'packages/channels/base',
  'packages/channels/telegram',
  'packages/channels/qqbot',
  '!packages/desktop',
];

// 【補足】workspaceDirFor(file, globs) は、変更ファイルが属するワークスペースのディレクトリ（無ければ null）を返す。
describe('workspaceDirFor', () => {
  // 【補足】`packages/*` は 1 階層分だけに一致する（packages/cli/src/... は packages/cli に属する）ことを検証する。
  it('gives `packages/*` one path segment, not the whole subtree', () => {
    expect(
      workspaceDirFor('packages/cli/src/commands/review/submit.ts', GLOBS),
    ).toBe('packages/cli');
  });

  it('lets an explicitly-listed nested workspace win over the star that also matches it', () => {
    // `packages/*` matches this too, and would claim `packages/channels`, which is
    // not a package at all. The explicit glob is listed after it, so it wins — and
    // the build/test commands are scoped to a directory that has a package.json.
    // packages/* にも一致するが、そのままではパッケージでない packages/channels に割り当てられる。
    // より具体的な glob が後にあるためそちらが優先され、package.json があるディレクトリを対象にビルドとテストを実行する。
    expect(workspaceDirFor('packages/channels/qqbot/src/x.ts', GLOBS)).toBe(
      'packages/channels/qqbot',
    );
  });

  it('honours a negation, so a separate toolchain is not a member', () => {
    // packages/desktop has its own lockfile and is not part of this npm workspace.
    // Building it from the root fails.
    // packages/desktop は独自のロックファイルを持ち、この npm ワークスペースに属さない。
    // ルートからビルドすると失敗する。
    expect(
      workspaceDirFor('packages/desktop/apps/electron/src/main.ts', GLOBS),
    ).toBeNull();
    expect(isWorkspaceMember('packages/desktop/src/a.test.ts', GLOBS)).toBe(
      false,
    );
  });

  it('re-includes what a negation excluded when a later glob matches again', () => {
    // npm's own rule: last match wins, whichever direction it points.
    // npm と同じ規則で、含める指定でも除外する指定でも、最後の一致が優先される。
    const globs = ['packages/*', '!packages/desktop', 'packages/desktop'];
    expect(workspaceDirFor('packages/desktop/src/a.ts', globs)).toBe(
      'packages/desktop',
    );
  });

  it('falls back to the surviving OUTER member when a negation excludes a nested one', () => {
    // npm keeps packages/desktop in the graph — only src is excluded — and
    // desktop's test runner collects src/**, so the file is felt by the outer
    // member's suite. Declaring it felt by NOTHING would certify "a complete
    // answer" over a suite that can fail.
    // npm が除外するのは src だけで packages/desktop はグラフに残り、そのテストランナーは src/** を収集する。
    // 外側のメンバーのスイートは変更の影響を受けるので、対象なしと判定すれば、失敗しうるスイートを省いたまま結果を完全だと認めてしまう。
    const globs = ['packages/*', 'packages/desktop/*', '!packages/desktop/src'];
    expect(workspaceDirFor('packages/desktop/src/x.test.ts', globs)).toBe(
      'packages/desktop',
    );
    expect(isNegationExcluded('packages/desktop/src/x.test.ts', globs)).toBe(
      false,
    );
  });

  it('treats a ./-prefixed glob like its bare form', () => {
    // npm accepts `./packages/*`; the walker stripped `./` from FILE paths
    // only, so the glob form matched nothing and every member was dropped.
    // npm は ./packages/* も受理する。
    // 従来はファイルのパスからしか ./ を外さず、この形式の glob は何にも一致しないため、全メンバーが抜けていた。
    expect(workspaceDirFor('packages/cli/src/a.ts', ['./packages/*'])).toBe(
      'packages/cli',
    );
    expect(hasUnmodeledWorkspaceGlob(['./packages/*'])).toBe(false);
  });

  // 【補足】README.md、integration-tests/、.github/ のようなどのワークスペースにも属さないファイルは null になる。
  it('returns null for a file inside no workspace', () => {
    expect(workspaceDirFor('README.md', GLOBS)).toBeNull();
    expect(workspaceDirFor('integration-tests/foo.test.ts', GLOBS)).toBeNull();
    expect(workspaceDirFor('.github/workflows/ci.yml', GLOBS)).toBeNull();
  });

  // 【補足】ファイルパス側に `./` が付いていても同じ結果になることを検証する（上のテストは glob 側の `./`）。
  it('tolerates a `./` prefix', () => {
    expect(workspaceDirFor('./packages/cli/src/a.ts', GLOBS)).toBe(
      'packages/cli',
    );
  });
});

// 【補足】readWorkspaceGlobs(root) はルート package.json の "workspaces" を読む。npm が受け付ける配列形式と
// オブジェクト形式（{ packages: [...] }）の両方に対応し、無い・読めない場合は例外ではなく空配列を返すことを検証する。
describe('readWorkspaceGlobs', () => {
  it('reads the array form', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: ['packages/*', 'apps/web'] }),
    );
    expect(readWorkspaceGlobs(root)).toEqual(['packages/*', 'apps/web']);
    rmSync(root, { recursive: true, force: true });
  });

  it('reads the object form `{ workspaces: { packages: [...] } }` npm also accepts', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: { packages: ['packages/*'] } }),
    );
    expect(readWorkspaceGlobs(root)).toEqual(['packages/*']);
    rmSync(root, { recursive: true, force: true });
  });

  it('is empty for a package.json with no workspaces (and never throws)', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'r' }));
    expect(readWorkspaceGlobs(root)).toEqual([]);
    expect(readWorkspaceGlobs(join(root, 'nope'))).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });
});

// 【補足】readRootPackage(root) はルート package.json を dir '.' のパッケージとして返す。build か test スクリプトが
// 無ければ（ビルド・テスト対象にならないので）null。読めない・中身が `null` の場合も例外にせず null を返す。
// 戻り値の scriptsText はスクリプト本文で、後述の rootBuildFanOutScript / declaredBuildHeapMb が解析に使う。
describe('readRootPackage', () => {
  it('returns the root as a single `.` package when it has a build/test script', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'solo',
        scripts: { build: 'tsc', lint: 'eslint' },
      }),
    );
    const p = readRootPackage(root);
    expect(p).toEqual({
      dir: '.',
      name: 'solo',
      scripts: ['build', 'lint'],
      deps: [],
      scriptsText: { build: 'tsc', lint: 'eslint' },
    });
    rmSync(root, { recursive: true, force: true });
  });

  it('returns null when the root has no build or test script', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'solo', scripts: { lint: 'eslint' } }),
    );
    expect(readRootPackage(root)).toBeNull();
    rmSync(root, { recursive: true, force: true });
  });

  it('returns null (never throws) when there is no readable package.json', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-'));
    expect(readRootPackage(root)).toBeNull();
    rmSync(root, { recursive: true, force: true });
  });

  it('returns null (never throws) when the root manifest body is `null`', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-'));
    writeFileSync(join(root, 'package.json'), 'null');
    expect(readRootPackage(root)).toBeNull();
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】dependencies と devDependencies の両方を deps に集めることを検証する。`?.deps` はオプショナルチェーンで、
  // 戻り値が null なら例外にせず undefined になる（Java の Optional.map に近い）。
  it('reads the declared dependencies — a root suite can depend on a workspace', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'r',
        scripts: { test: 'vitest' },
        dependencies: { '@x/core': '*' },
        devDependencies: { '@x/tool': '*' },
      }),
    );
    expect(readRootPackage(root)?.deps).toEqual(['@x/core', '@x/tool']);
    rmSync(root, { recursive: true, force: true });
  });
});

// 【補足】isNegationExcluded(file, globs) は「肯定の glob が一度は対象にしたが、否定 glob（`!...`）で除外された」
// ファイルかを判定する。true なら resolveTestScope（workspace-scope.ts）は「実行しなかった」旨の軽い注意を出す。
// 最初から対象外のファイルや、後の glob で再び含められたファイルは false になることも検証する。
describe('isNegationExcluded', () => {
  it('is true when a positive glob claims the file but a negation excludes it', () => {
    expect(isNegationExcluded('packages/desktop/src/main.rs', GLOBS)).toBe(
      true,
    );
  });

  it('is false for a file inside an included workspace', () => {
    expect(isNegationExcluded('packages/cli/src/a.ts', GLOBS)).toBe(false);
  });

  it('is false for a file no positive glob claims — genuinely outside', () => {
    expect(isNegationExcluded('scripts/build.js', GLOBS)).toBe(false);
    expect(isNegationExcluded('README.md', GLOBS)).toBe(false);
  });

  it('is false when a later glob re-includes what the negation excluded', () => {
    const globs = ['packages/*', '!packages/desktop', 'packages/desktop'];
    expect(isNegationExcluded('packages/desktop/src/a.ts', globs)).toBe(false);
  });

  it('keeps a member owned under a partial negation (`!packages/desktop/*`)', () => {
    // npm keeps packages/desktop itself a member — a glob with a subpath
    // cannot match the dir itself — so a file under it is still owned and its
    // suite can feel a change there; it is NOT negation-excluded.
    // サブパス付きの glob はディレクトリ自体には一致しないので、packages/desktop は npm のメンバーに残る。
    // その配下のファイルには引き続き所有パッケージがあり、変更がそのスイートに影響しうる。
    // 否定指定で除外されたファイルには当たらない。
    const globs = ['packages/*', '!packages/desktop/*'];
    expect(workspaceDirFor('packages/desktop/src/main.ts', globs)).toBe(
      'packages/desktop',
    );
    expect(isNegationExcluded('packages/desktop/src/main.ts', globs)).toBe(
      false,
    );
  });
});

// 【補足】readWorkspacePackages(root) は glob を展開して各メンバーの package.json を読み、
// { packages: 依存グラフに入れたメンバー, skipped: 読めなかった・グラフで表現できないメンバー } を返す。
// skipped は resolveTestScope の caveat（「マニフェストが解析できない」等）として開示される。
// 以下の setup/teardown/write は一時ディレクトリに疑似リポジトリを組み立てるローカルヘルパー。
describe('readWorkspacePackages', () => {
  let root: string;

  const setup = (globs: string[]): void => {
    root = mkdtempSync(join(tmpdir(), 'ws-read-'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', workspaces: globs }),
    );
  };
  const teardown = (): void => {
    rmSync(root, { recursive: true, force: true });
  };
  const write = (dir: string, body: object | string): void => {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(
      join(root, dir, 'package.json'),
      typeof body === 'string' ? body : JSON.stringify(body),
    );
  };

  it('returns the packages and reports a manifest that does not parse as skipped', () => {
    setup(['packages/*']);
    write('packages/good', { name: '@x/good' });
    write('packages/bad', '{ not json');
    const { packages, skipped } = readWorkspacePackages(root);
    expect(packages.map((p) => p.dir)).toEqual(['packages/good']);
    expect(skipped).toEqual(['packages/bad']);
    teardown();
  });

  it('reports a manifest with no usable `name` as skipped — npm links it all the same', () => {
    // A nameless member is invisible to the dependency graph but NOT to npm:
    // its dependencies link, so its reverse edges must not be silently lost.
    // 名前のないメンバーも npm は依存関係をリンクする。
    // 依存グラフから見えない場合、そのメンバーに依存する関係を無言で落としてはならない。
    setup(['packages/*']);
    write('packages/core', { name: '@x/core' });
    write('packages/nameless', { dependencies: { '@x/core': '*' } });
    write('packages/numbered', { name: 42 });
    write('packages/array', '[1, 2]');
    const { packages, skipped } = readWorkspacePackages(root);
    expect(packages.map((p) => p.dir)).toEqual(['packages/core']);
    expect(skipped).toEqual([
      'packages/array',
      'packages/nameless',
      'packages/numbered',
    ]);
    teardown();
  });

  it('reports a manifest whose body is the JSON literal `null` as skipped', () => {
    // `null` parses successfully, so it never reaches the parse-catch; the
    // name check must classify it instead of throwing past the try/catch and
    // crashing the whole build-test run.
    // null は JSON として正常に解析されるため、解析時の catch には入らない。
    // 後の name 検査で適切に分類し、例外が try/catch の外に出て build-test 全体が停止することを防ぐ。
    setup(['packages/*']);
    write('packages/core', { name: '@x/core' });
    write('packages/nullish', 'null');
    const { packages, skipped } = readWorkspacePackages(root);
    expect(packages.map((p) => p.dir)).toEqual(['packages/core']);
    expect(skipped).toEqual(['packages/nullish']);
    teardown();
  });

  // 【補足】次の 2 テストは optionalDependencies / peerDependencies に書かれたメンバーも依存辺として集めることを
  // 検証する。npm はこれらもリンクするので、落とすと逆依存（利用側）のテストが漏れる。
  it('collects optionalDependencies — npm links a workspace member listed there', () => {
    setup(['packages/*']);
    write('packages/core', { name: '@x/core' });
    write('packages/cond', {
      name: '@x/cond',
      optionalDependencies: { '@x/core': '*' },
    });
    const { packages } = readWorkspacePackages(root);
    expect(packages.find((p) => p.dir === 'packages/cond')?.deps).toEqual([
      '@x/core',
    ]);
    teardown();
  });

  it('collects peerDependencies — npm links a workspace member listed there', () => {
    setup(['packages/*']);
    write('packages/core', { name: '@x/core' });
    write('packages/peer', {
      name: '@x/peer',
      peerDependencies: { '@x/core': '*' },
    });
    const { packages } = readWorkspacePackages(root);
    expect(packages.find((p) => p.dir === 'packages/peer')?.deps).toEqual([
      '@x/core',
    ]);
    teardown();
  });

  // 【補足】package.json の無いディレクトリ（assets 等）はメンバーではないので、skipped にも入れないことを検証する。
  it('ignores a dir with no manifest — npm does not treat it as a workspace', () => {
    setup(['packages/*']);
    write('packages/good', { name: '@x/good' });
    mkdirSync(join(root, 'packages', 'assets'), { recursive: true });
    const { skipped } = readWorkspacePackages(root);
    expect(skipped).toEqual([]);
    teardown();
  });

  // 【補足】否定 glob で除外されたディレクトリの壊れたマニフェストは、そもそも対象外なので skipped に入れない。
  it('ignores a broken manifest in a NEGATED dir — not a workspace, not our graph', () => {
    setup(['packages/*', '!packages/desktop']);
    write('packages/good', { name: '@x/good' });
    write('packages/desktop', '{ not json');
    const { packages, skipped } = readWorkspacePackages(root);
    expect(packages.map((p) => p.dir)).toEqual(['packages/good']);
    expect(skipped).toEqual([]);
    teardown();
  });

  // 【補足】`*` を含まない直接指定の glob（integrations/ctx）のマニフェストも検査対象になることを検証する。
  it('checks literally-listed workspace dirs too, not only starred bases', () => {
    setup(['packages/*', 'integrations/ctx']);
    write('integrations/ctx', '{ not json');
    const { skipped } = readWorkspacePackages(root);
    expect(skipped).toEqual(['integrations/ctx']);
    teardown();
  });

  it('reports a literal member shadowed by a LATER star glob as skipped', () => {
    // npm expands both entry orders to the same member set, but this walker's
    // last-match-wins ownership gives the literal member's files to the star —
    // the graph cannot represent it, so it is disclosed, not silently dropped.
    // npm はどちらの記載順でも同じメンバーを見つけるが、この処理では最後の一致が所有者になるため、パスを明記したメンバーのファイルが後の星印側に割り当てられる。
    // グラフに表現できない場合はその旨を知らせる。
    setup(['packages/foo/nested', 'packages/*']);
    write('packages/foo', { name: '@x/foo' });
    write('packages/foo/nested', { name: '@x/nested' });
    const { packages, skipped } = readWorkspacePackages(root);
    expect(packages.map((p) => p.dir)).toEqual(['packages/foo']);
    expect(skipped).toEqual(['packages/foo/nested']);
    teardown();
  });

  // 【補足】上のテストの対照: `*` が先で直接指定が後なら、直接指定が最後の一致として勝つのでメンバーとして残る。
  it('keeps the same literal member when the star comes FIRST', () => {
    setup(['packages/*', 'packages/foo/nested']);
    write('packages/foo', { name: '@x/foo' });
    write('packages/foo/nested', { name: '@x/nested' });
    const { packages, skipped } = readWorkspacePackages(root);
    expect(packages.map((p) => p.dir)).toEqual([
      'packages/foo',
      'packages/foo/nested',
    ]);
    expect(skipped).toEqual([]);
    teardown();
  });

  // 【補足】glob の展開時にも `./packages/*` を `packages/*` と同じに扱うことを検証する。
  it('expands ./-prefixed globs like their bare form', () => {
    setup(['./packages/*']);
    write('packages/good', { name: '@x/good' });
    const { packages } = readWorkspacePackages(root);
    expect(packages.map((p) => p.dir)).toEqual(['packages/good']);
    teardown();
  });

  it('includes a SYMLINKED member — npm links it as a workspace all the same', () => {
    // Dirent.isDirectory() is false for a symlink, but npm records the member
    // ({resolved, link: true}) and links its dependencies — dropping it would
    // be a dependent the graph cannot see.
    // シンボリックリンクに対して Dirent.isDirectory() は false を返すが、npm は {resolved, link: true} としてメンバーを記録し、依存関係をリンクする。
    // ここで除くと、そのメンバーの依存関係がグラフに現れない。
    setup(['packages/*']);
    write('packages/core', { name: '@x/core' });
    mkdirSync(join(root, 'shared', 'linked-pkg'), { recursive: true });
    write('shared/linked-pkg', {
      name: '@x/linked',
      dependencies: { '@x/core': '*' },
    });
    symlinkSync(
      join(root, 'shared', 'linked-pkg'),
      join(root, 'packages', 'linked'),
    );
    const { packages } = readWorkspacePackages(root);
    const linked = packages.find((p) => p.dir === 'packages/linked');
    expect(linked?.name).toBe('@x/linked');
    expect(linked?.deps).toEqual(['@x/core']);
    teardown();
  });
});

// 【補足】scriptFansOut(text) はスクリプト文字列が「全ワークスペースに展開（fan out）して実行する」コマンドか
// （npm の --workspaces / -ws、pnpm の -r / --recursive）を判定する。true のルートテストは全体を 1 コマンドで
// 再実行してしまうので、resolveTestScope では実行対象から外す（rootTestFansOut）。
// 単数形の --workspace=... や --workspaces=false、データとして現れるフラグ、`rm -r` のような無関係な -r は false。
describe('scriptFansOut', () => {
  it('detects --workspaces and the -ws/--ws shorthands', () => {
    for (const script of [
      'npm run test --workspaces --if-present',
      'npm test -ws',
      'npm test --ws',
      'npm run build --workspaces',
    ]) {
      expect(scriptFansOut(script)).toBe(true);
    }
  });

  it('does not fire on -w/--workspace (singular), an explicit opt-out, or a plain suite', () => {
    for (const script of [
      'vitest',
      'npm test --workspace=packages/cli',
      'npm test -w packages/cli',
      'vitest run --workspaces=false',
    ]) {
      expect(scriptFansOut(script)).toBe(false);
    }
  });

  // 【補足】引数の型は unknown（JSON から読んだ値をそのまま渡せるように）なので、文字列以外は false を返すことを検証する。
  it('is false for a non-string script', () => {
    expect(scriptFansOut(undefined)).toBe(false);
    expect(scriptFansOut(42)).toBe(false);
    expect(scriptFansOut(null)).toBe(false);
  });

  it("detects pnpm's -r/--recursive, and flags that end at a quote", () => {
    for (const script of [
      'pnpm -r run build',
      'corepack pnpm -r ${filter} run build',
      'pnpm --recursive test',
      "execSync('npm run build --workspaces')",
    ]) {
      expect(scriptFansOut(script)).toBe(true);
    }
    for (const script of [
      'pnpm run build',
      'pnpm --filter @x/core run build',
      'pnpm exec mocha -r ts-node/register',
      'rm -r dist',
      "execSync('vitest run --workspaces=false')",
      // The flag as data, not as an argument a command is given.
      // コマンドに渡す引数ではなく、データとして現れるフラグ。
      "if (process.argv.includes('--workspaces')) fanOut()",
    ]) {
      expect(scriptFansOut(script)).toBe(false);
    }
  });
});

// 【補足】chainsCommands(text) はスクリプトが 2 つ目のコマンドを続けて実行するか（`&&`、`||`、`;`、`|`、`&`、改行）を
// 判定する。fan-out コマンドの後ろにルート独自の処理が連結されている場合、スクリプト全体を省略できないため【推測】。
describe('chainsCommands', () => {
  it('sees every way a script runs a second command', () => {
    for (const script of [
      'pnpm -r run build && node scripts/gen.js',
      'pnpm -r run build || true',
      'pnpm -r run build; node scripts/gen.js',
      'pnpm -r run build | tee build.log',
      'pnpm -r run build & wait',
      'pnpm -r run build\nnode scripts/gen.js',
    ]) {
      expect(chainsCommands(script)).toBe(true);
    }
    for (const script of ['pnpm -r run build', 'node scripts/build.js ', '']) {
      expect(chainsCommands(script)).toBe(false);
    }
  });
});

// 【補足】rootBuildFanOutScript(root, buildScript) は、ルートの build が `node <file>` で委譲するローカルスクリプトの
// 中身を読み、そこで全ワークスペースのビルド（pnpm -r 等）を実際に起動していればそのファイル名を返す（無ければ undefined）。
// 検証の観点: コメントやログ文字列・条件式の中のフラグは数えない、node のフラグ（--require の値を含む）を読み飛ばす、
// ルート外を指すパスやシンボリックリンク・巨大ファイル・ディレクトリは読まない、TypeScript（tsx）にも対応する。
// withRoot は { 相対パス: 内容 } から一時ディレクトリに疑似リポジトリを作るヘルパー。
// `Record<string, string>` は Java の Map<String, String> に相当するオブジェクト型。
describe('rootBuildFanOutScript', () => {
  const withRoot = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'ws-'));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(root, rel, '..'), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return root;
  };

  it('names the local build script a `node <file>` hands off to when it fans out', () => {
    // This repo's own root build: the fan-out lives in scripts/build.js,
    // between a license header and comments of its own.
    // このリポジトリのルートビルド。
    // 各メンバーを呼び出す処理は scripts/build.js の中にあり、そこにはライセンスヘッダーや通常のコメントも含まれる。
    const root = withRoot({
      'scripts/build.js': [
        '/**',
        ' * @license',
        ' */',
        '// build all workspaces/packages in dependency order',
        "execSync(`corepack pnpm -r ${filter} run build`, { stdio: 'inherit' });",
        "execSync('node scripts/generate-settings-schema.ts'); // root's own",
      ].join('\n'),
    });
    expect(
      rootBuildFanOutScript(
        root,
        'cross-env NODE_OPTIONS="--max-old-space-size=6144" node scripts/build.js',
      ),
    ).toBe('scripts/build.js');
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】委譲先がルート自身のソースをコンパイルするだけ（tsc）なら、fan-out ではないので undefined になる。
  it("is undefined for a build script that compiles the root's own sources", () => {
    const root = withRoot({
      'scripts/build.js': "execSync('tsc -p tsconfig.json');",
    });
    expect(
      rootBuildFanOutScript(root, 'node scripts/build.js'),
    ).toBeUndefined();
    expect(rootBuildFanOutScript(root, 'tsc -p .')).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】行コメント・ブロックコメント・コードに密着したコメントの中の fan-out は数えず、URL の `//` のように
  // コメントでない `//` の後ろにある実際の fan-out は数えることを検証する。
  it('does not count a fan-out that only a comment mentions', () => {
    const root = withRoot({
      'scripts/line.js': [
        '// was: pnpm -r run build — too slow',
        "execSync('tsc -p tsconfig.json');",
      ].join('\n'),
      'scripts/block.js': [
        '/* not `npm run build --workspaces`: one package only */',
        "execSync('tsc -p tsconfig.json');",
      ].join('\n'),
      'scripts/url.js':
        "fetch('https://example.com/x'); execSync('pnpm -r run build');",
      // Flush against the code, with no space before the `//`.
      // コードの直後に空白を置かず // が続く。
      'scripts/flush.js':
        "execSync('tsc -p tsconfig.json');// pnpm -r run build",
    });
    expect(rootBuildFanOutScript(root, 'node scripts/line.js')).toBeUndefined();
    expect(
      rootBuildFanOutScript(root, 'node scripts/flush.js'),
    ).toBeUndefined();
    expect(
      rootBuildFanOutScript(root, 'node scripts/block.js'),
    ).toBeUndefined();
    // A `//` that is not a comment leaves the line alone.
    // コメント以外の // がある行はそのままにする。
    expect(rootBuildFanOutScript(root, 'node scripts/url.js')).toBe(
      'scripts/url.js',
    );
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】`node --max-old-space-size=...` や `--import tsx/esm`、`--require ./hooks.js` のような node のフラグを
  // 読み飛ばして本体のスクリプトを特定すること、`node -e` のインラインコードは対象外であることを検証する。
  it("steps over node's flags, a preload's value included, to the script itself", () => {
    const root = withRoot({
      'scripts/build.js': "execSync('corepack pnpm -r run build');",
      'hooks.js': "execSync('corepack pnpm -r run build');",
    });
    for (const build of [
      'node --max-old-space-size=6144 scripts/build.js',
      'node --import tsx/esm scripts/build.js',
      // The preload fans out too, and is still not the script the build runs.
      // 事前読み込み用のスクリプトも各メンバーを呼ぶが、ビルドが本体として実行するスクリプトではない。
      'node --require ./hooks.js scripts/build.js',
      'node -r ./hooks.js scripts/build.js',
    ]) {
      expect(rootBuildFanOutScript(root, build)).toBe('scripts/build.js');
    }
    expect(
      rootBuildFanOutScript(root, `node -e "require('./hooks.js')"`),
    ).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】文字列中の glob（'packages/*/src' と 'scripts/**/*.js'）の `/*` と `*/` をブロックコメントと誤認し、
  // その間の fan-out を消してしまわないことを検証する。
  it('sees a fan-out between two globs, whose `/*` and `*/` are not a comment', () => {
    const root = withRoot({
      'scripts/build.js': [
        "const dirs = globSync('packages/*/src');",
        "execSync('pnpm -r run build');",
        "const files = globSync('scripts/**/*.js');",
      ].join('\n'),
    });
    expect(rootBuildFanOutScript(root, 'node scripts/build.js')).toBe(
      'scripts/build.js',
    );
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】セキュリティ上の境界の検証: `../`・絶対パス・ルート外を指すシンボリックリンクのスクリプトは読まず、
  // 存在しない・未指定の場合も例外にせず undefined（fan-out なし）とする。
  it('reads nothing outside the root, and treats an unreadable script as no fan-out', () => {
    const parent = mkdtempSync(join(tmpdir(), 'ws-'));
    const root = join(parent, 'repo');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(parent, 'outside.js'), "execSync('pnpm -r run build');");
    expect(rootBuildFanOutScript(root, 'node ../outside.js')).toBeUndefined();
    expect(
      rootBuildFanOutScript(root, `node ${join(parent, 'outside.js')}`),
    ).toBeUndefined();
    // A link whose own path stays inside the root, to a file that does not.
    // リンク自体のパスはルート内にあるが、指しているファイルは外にある。
    symlinkSync(join(parent, 'outside.js'), join(root, 'scripts', 'link.js'));
    expect(rootBuildFanOutScript(root, 'node scripts/link.js')).toBeUndefined();
    expect(
      rootBuildFanOutScript(root, 'node scripts/missing.js'),
    ).toBeUndefined();
    expect(rootBuildFanOutScript(root, undefined)).toBeUndefined();
    rmSync(parent, { recursive: true, force: true });
  });

  // 【補足】ルート内に留まるシンボリックリンクは辿ること、スクリプトとしては大きすぎるファイル（約 1.2MB）は読まないことを検証する。
  it("follows a link that stays inside the root, and reads no file of more than a script's size", () => {
    const root = withRoot({
      'tools/build.js': "execSync('pnpm -r run build');",
      // The fan-out is at the start, so only the size can turn it away.
      // 各メンバーを実行する処理は先頭にあるので、ここではサイズ条件だけが除外理由となる。
      'scripts/big.js':
        "execSync('pnpm -r run build');\n" + '//'.repeat(600 * 1024),
    });
    symlinkSync(join(root, 'tools', 'build.js'), join(root, 'build.js'));
    expect(rootBuildFanOutScript(root, 'node build.js')).toBe('build.js');
    expect(rootBuildFanOutScript(root, 'node scripts/big.js')).toBeUndefined();
    // A directory is not a script.
    // ディレクトリはスクリプトではない。
    mkdirSync(join(root, 'dir.js'));
    expect(rootBuildFanOutScript(root, 'node dir.js')).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】ログ出力の文字列・正規表現の後のコメント・argv の条件判定・配列で渡した argv は数えず、
  // shell: true で実際に起動するコマンド文字列だけを fan-out と数えることを検証する。
  it('counts only a command the script runs, not text it prints or tests for', () => {
    const root = withRoot({
      'scripts/log.js': [
        "console.error('if this fails, run pnpm -r run build by hand');",
        "execSync('tsc -b');",
      ].join('\n'),
      // A quote inside a regex literal throws the comment pass off, so the
      // comment after it survives; it still runs nothing.
      // 正規表現リテラル内の引用符でコメント判定がずれ、その後にあるコメントが残る場合でも、そのコメントから処理が実行されることはない。
      'scripts/regex.js': [
        `const q = src.replace(/'/g, '"'); // old: pnpm -r run build`,
        "execSync('tsc -b');",
      ].join('\n'),
      'scripts/flag.js':
        "if (process.argv.includes('--workspaces')) execSync('tsc -b');",
      // An argv split out of the command is not read: the build runs as
      // written.
      // コマンドと別に渡された argv は解析しない。
      // この場合、記述されたビルドをそのまま実行する。
      'scripts/argv.js': "spawnSync('pnpm', ['-r', 'run', 'build']);",
      'scripts/spawn.js':
        "spawnSync('npm run build --workspaces', { shell: true });",
    });
    for (const file of ['log', 'regex', 'flag', 'argv']) {
      expect(
        rootBuildFanOutScript(root, `node scripts/${file}.js`),
      ).toBeUndefined();
    }
    expect(rootBuildFanOutScript(root, 'node scripts/spawn.js')).toBe(
      'scripts/spawn.js',
    );
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】.ts の委譲先（node / tsx で実行）を読むこと、値にパスを取るフラグ（--redirect-warnings warn.log）を
  // 読み飛ばすこと、複数行のスクリプトでは各行を別コマンドとして調べることを検証する。
  it('reads a TypeScript hand-off, run by node or tsx, past a flag whose value is a path', () => {
    const root = withRoot({
      'scripts/build.ts': "execSync('pnpm -r run build');",
      'scripts/build.js': "execSync('pnpm -r run build');",
    });
    expect(rootBuildFanOutScript(root, 'node scripts/build.ts')).toBe(
      'scripts/build.ts',
    );
    expect(rootBuildFanOutScript(root, 'tsx scripts/build.ts')).toBe(
      'scripts/build.ts',
    );
    expect(
      rootBuildFanOutScript(
        root,
        'node --redirect-warnings warn.log scripts/build.js',
      ),
    ).toBe('scripts/build.js');
    // A second line is a second command, with its own runner.
    // 2 行目は別のコマンドであり、独自の実行プログラムを持つ。
    expect(
      rootBuildFanOutScript(
        root,
        'node scripts/setup.js\nnode scripts/build.js',
      ),
    ).toBe('scripts/build.js');
    rmSync(root, { recursive: true, force: true });
  });
});

// 【補足】declaredBuildHeapMb(root) はルートの build スクリプトが NODE_OPTIONS で宣言する V8 ヒープ上限（MB）を返す。
// 限定ビルドは各メンバーの build を直接実行してルートの設定を経由しないため、この値を引き継いで
// ヒープ枯渇（packages/cli の tsc --build が既定の約 4GB を超える）を防ぐのに使われる。
// rootWithBuild は build スクリプトだけを持つルート package.json を一時ディレクトリに作るヘルパー。
describe('declaredBuildHeapMb', () => {
  const rootWithBuild = (build: string): string => {
    const root = mkdtempSync(join(tmpdir(), 'ws-'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'r', scripts: { build } }),
    );
    return root;
  };

  it("reads the heap the root's build script declares", () => {
    const root = rootWithBuild(
      'cross-env NODE_OPTIONS="--max-old-space-size=6144" node scripts/build.js',
    );
    expect(declaredBuildHeapMb(root)).toBe(6144);
    rmSync(root, { recursive: true, force: true });
  });

  it('reads it only from a NODE_OPTIONS assignment, which is what reaches the compilers', () => {
    for (const [build, mb] of [
      [
        "NODE_OPTIONS='--enable-source-maps --max-old-space-size=8192' tsc -b",
        8192,
      ],
      ['NODE_OPTIONS=--max-old-space-size=4096 tsc -b', 4096],
      // A child's argument, a usage string, a comment's worth of text, and a
      // flag that sizes only the build script's own process.
      // 子プロセスの引数、使い方の文字列、コメント内のテキスト、ビルドスクリプト自身のプロセスにだけ効くヒープ設定。
      ['node scripts/x.js --max-old-space-size=1024', undefined],
      ['echo "usage: build [--max-old-space-size=1024]" && tsc -b', undefined],
      ['node --max-old-space-size=2048 scripts/build.js', undefined],
    ] as const) {
      const root = rootWithBuild(build);
      expect(declaredBuildHeapMb(root)).toBe(mb);
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】複数の宣言があれば最大値を採ること、V8 が受け付ける `_` 区切りの綴りや `$NODE_OPTIONS` への追記形式も
  // 読めることを検証する。`as const` は配列をタプル（各要素の型が固定された読み取り専用配列）として推論させる指定。
  it('takes the largest of several declarations, in any spelling V8 accepts', () => {
    for (const [build, mb] of [
      [
        'NODE_OPTIONS=--max-old-space-size=1024 node a.js && NODE_OPTIONS=--max-old-space-size=8192 tsc -b',
        8192,
      ],
      ['NODE_OPTIONS=--max_old_space_size=3072 tsc -b', 3072],
      ['NODE_OPTIONS="$NODE_OPTIONS --max-old-space-size=6144" tsc -b', 6144],
    ] as const) {
      const root = rootWithBuild(build);
      expect(declaredBuildHeapMb(root)).toBe(mb);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('is undefined when the root build declares no heap, or there is no root build', () => {
    const root = rootWithBuild('tsc --build');
    expect(declaredBuildHeapMb(root)).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
    const empty = mkdtempSync(join(tmpdir(), 'ws-'));
    expect(declaredBuildHeapMb(empty)).toBeUndefined();
    rmSync(empty, { recursive: true, force: true });
  });
});

// 【補足】hasUnmodeledWorkspaceGlob(globs) は、この実装が扱える形（直接指定と末尾の `/*`）以外の glob が含まれるかを判定する。
// true なら build-test は限定ビルドを諦めて別の経路にフォールバックする。
describe('hasUnmodeledWorkspaceGlob', () => {
  it('is false for the shapes the walker models — literals and a trailing /*', () => {
    expect(hasUnmodeledWorkspaceGlob(GLOBS)).toBe(false);
    expect(hasUnmodeledWorkspaceGlob(['packages/*', 'apps/web'])).toBe(false);
    expect(hasUnmodeledWorkspaceGlob(['!packages/desktop'])).toBe(false);
  });

  it('is true for `**`, an inner `*`, or a `foo-*` prefix the walker cannot model', () => {
    // A diff inside these resolves to an empty affected set, which would read as a
    // confident "nothing to build" — so build-test must fall back instead.
    // これらの配下の差分からは影響対象が空と判定され、「ビルド不要」と断定してしまう。
    // そのため build-test は別の処理に切り替える必要がある。
    expect(hasUnmodeledWorkspaceGlob(['packages/**'])).toBe(true);
    expect(hasUnmodeledWorkspaceGlob(['packages/*/lib'])).toBe(true);
    expect(hasUnmodeledWorkspaceGlob(['packages/foo-*'])).toBe(true);
    expect(hasUnmodeledWorkspaceGlob(['packages/*', 'apps/**'])).toBe(true);
  });
});

// 【補足】affectedWorkspaces(changed, globs) は変更ファイル一覧から触れたワークスペースを重複なし・ソート済みで返す。
// ドキュメントだけの差分では空配列で、それは「省略」ではなく「ビルド不要」という完全な答えであることも検証する。
describe('affectedWorkspaces', () => {
  it('dedupes and sorts the workspaces a change set touches', () => {
    expect(
      affectedWorkspaces(
        [
          'packages/cli/src/a.ts',
          'packages/cli/src/b.ts',
          'packages/core/src/c.ts',
          'README.md',
        ],
        GLOBS,
      ),
    ).toEqual(['packages/cli', 'packages/core']);
  });

  it('is empty for a docs-only diff — which is a complete answer, not a skip', () => {
    expect(affectedWorkspaces(['README.md', 'docs/a.md'], GLOBS)).toEqual([]);
  });
});

// core <- bridge <- leaf ; core <- other ; templates (an island, until something
// turns out to need it)
// 依存関係は core ← bridge ← leaf と core ← other。
// templates は必要とするパッケージが判明するまではどこにもつながらない。
const PKGS: WorkspacePackage[] = [
  {
    dir: 'packages/core',
    name: '@x/core',
    scripts: ['build', 'test'],
    deps: [],
  },
  {
    dir: 'packages/bridge',
    name: '@x/bridge',
    scripts: ['build', 'test'],
    deps: ['@x/core'],
  },
  {
    dir: 'packages/leaf',
    name: '@x/leaf',
    scripts: ['build', 'test'],
    deps: ['@x/bridge'],
  },
  {
    dir: 'packages/other',
    name: '@x/other',
    scripts: ['build', 'test'],
    deps: ['@x/core'],
  },
  {
    dir: 'packages/templates',
    name: '@x/templates',
    scripts: ['build'],
    deps: [],
  },
];

// 【補足】dependencyClosure は依存先方向（自分が使うもの）だけの閉包を返し、利用側は含めないことを検証する。
// 対照として buildSetFor は利用側も含めることを確かめている。
describe('dependencyClosure', () => {
  it('takes what a package depends on, and none of its consumers', () => {
    expect(dependencyClosure(['packages/bridge'], PKGS)).toEqual([
      'packages/bridge',
      'packages/core',
    ]);
    // `buildSetFor` of the same package adds its consumer.
    // 同じパッケージに buildSetFor を適用すると、利用側も加わる。
    expect(buildSetFor(['packages/bridge'], PKGS)).toContain('packages/leaf');
  });
});

// 【補足】buildSetFor(affected, packages, alsoBuild?) はビルドすべきパッケージを依存順（トポロジカルソート）で返す。
// 対象 = 変更パッケージ + その利用側（逆依存閉包）+ それらの依存先。alsoBuild はコンパイラーが要求した追加の依存で、
// 「変更されたコード」としては扱わず先頭に置く。
describe('buildSetFor', () => {
  // 【補足】依存先（core → bridge）が、それを必要とするパッケージ（leaf）より前に並ぶことを検証する。
  it('orders dependencies before the package that needs them', () => {
    const set = buildSetFor(['packages/leaf'], PKGS);
    expect(set.indexOf('packages/core')).toBeLessThan(
      set.indexOf('packages/bridge'),
    );
    expect(set.indexOf('packages/bridge')).toBeLessThan(
      set.indexOf('packages/leaf'),
    );
  });

  it('does not build the siblings of a leaf change', () => {
    // The whole point: `other` cannot have been broken by a change to `leaf`.
    // このテストの要点は、leaf の変更では other は壊れないこと。
    expect(buildSetFor(['packages/leaf'], PKGS)).not.toContain(
      'packages/other',
    );
  });

  // 【補足】core を変更すると、それを（直接・間接に）使う bridge / leaf / other もビルド対象になることを検証する。
  it('builds the DEPENDENTS of a changed package — a break surfaces at their compile', () => {
    const set = buildSetFor(['packages/core'], PKGS);
    expect(set).toContain('packages/bridge');
    expect(set).toContain('packages/leaf');
    expect(set).toContain('packages/other');
  });

  it('treats `alsoBuild` as a dependency, NOT as changed code', () => {
    // The bug this guards: feeding a compiler-requested package back in as
    // `affected` makes its consumers "dependents of a changed package". On PR
    // #6866, widening with web-templates that way took the build set from 6
    // packages to 15 and built the CLI, which the PR does not touch.
    // コンパイラーが必要としたパッケージを affected として戻すと、その利用側まで「変更パッケージに依存するもの」と見なす不具合を防ぐ。
    // PR #6866 で web-templates をこの方法で加えると対象が 6 から 15 パッケージに増え、PR が触れていない CLI までビルドした。
    const asDependency = buildSetFor(['packages/leaf'], PKGS, [
      'packages/core',
    ]);
    expect(asDependency).not.toContain('packages/other');

    const asChangedCode = buildSetFor(['packages/leaf', 'packages/core'], PKGS);
    expect(asChangedCode).toContain('packages/other');
  });

  it('puts `alsoBuild` FIRST — no declared edge can order it', () => {
    // The compiler asked for `templates` precisely because nothing declares an
    // edge to it. The topological sort therefore has nothing to order it by and
    // falls back on the alphabet, which on PR #6866 placed it AFTER the package
    // that needed it: the retry rebuilt the same failure, and a widening that had
    // correctly diagnosed the gap could not close it.
    // コンパイラーが templates を要求したのは、そこへの依存関係が宣言されていなかったからである。
    // その場合、トポロジカルソートは順序を決める辺を持たずアルファベット順を使う。
    // PR #6866 では必要とする側より後になり、再ビルドで同じ失敗を繰り返した。
    // 欠けた依存を正しく検出しても、順序を直さなければ解消できない。
    const set = buildSetFor(['packages/leaf'], PKGS, ['packages/templates']);
    expect(set[0]).toBe('packages/templates');
    expect(set.indexOf('packages/templates')).toBeLessThan(
      set.indexOf('packages/leaf'),
    );
  });

  // 【補足】a ⇄ b の循環依存があっても無限ループせず、どちらも落とさずに返すことを検証する（順序は問わないので Set で比較）。
  it('terminates on a dependency cycle without dropping a package', () => {
    const cyclic: WorkspacePackage[] = [
      { dir: 'packages/a', name: '@x/a', scripts: ['build'], deps: ['@x/b'] },
      { dir: 'packages/b', name: '@x/b', scripts: ['build'], deps: ['@x/a'] },
    ];
    const set = buildSetFor(['packages/a'], cyclic);
    expect(new Set(set)).toEqual(new Set(['packages/a', 'packages/b']));
  });

  it('ignores an affected dir that is not a workspace', () => {
    expect(buildSetFor(['docs'], PKGS)).toEqual([]);
  });

  it('reads a dependency on a name the root shares with a member as one on the member', () => {
    // This repo's shape: the root and packages/cli are both
    // `@qwen-code/qwen-code`, and the IDE companion depends on that name.
    // このリポジトリではルートと packages/cli の名前がどちらも @qwen-code/qwen-code で、IDE 拡張がその名前に依存する。
    const root: WorkspacePackage = {
      dir: '.',
      name: '@x/cli',
      scripts: ['build'],
      deps: [],
    };
    const cli: WorkspacePackage = {
      dir: 'packages/cli',
      name: '@x/cli',
      scripts: ['build'],
      deps: [],
    };
    const ide: WorkspacePackage = {
      dir: 'packages/ide',
      name: '@x/ide',
      scripts: ['build'],
      deps: ['@x/cli'],
    };
    for (const graph of [
      [root, cli, ide],
      [cli, ide, root],
    ]) {
      expect(reverseDependencyClosure(['.'], graph)).toEqual(['.']);
      expect(reverseDependencyClosure(['packages/cli'], graph)).toEqual([
        'packages/cli',
        'packages/ide',
      ]);
    }
  });
});
