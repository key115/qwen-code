/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: scripts/ci-build-cache.mjs（CI 用のインクリメンタルビルド・キャッシュ）のテスト。
// 対象スクリプトは「各ワークスペース（pnpm workspace のパッケージ）のビルド入力をハッシュ化し、
// 前回 CI 実行時のハッシュと比べて変わったワークスペースだけを再ビルドする」仕組み。
// .github/workflows/ci.yml から key / build / pack / paths / host-assets の各モードで呼ばれる。
// テストは 2 部構成:
//   1. 前半 'ci-build-cache': 純粋関数（hashWorkspaces / changedWorkspaces / isTestFile /
//      isGlobalInput）を、架空のワークスペース一覧とファイル一覧で検証する単体テスト。
//   2. 後半 'ci-build-cache CLI': 一時ディレクトリに本物の git リポジトリを作り、npm/node/corepack を
//      シェルスクリプトのスタブ（shim）に差し替えて、スクリプトを実際の CLI として起動する結合テスト。
// AGENTS.md の規約により、ci.yml を変更したらこのテストも更新が必要になる場合がある。
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  changedWorkspaces,
  hashWorkspaces,
  isGlobalInput,
  isTestFile,
} from '../ci-build-cache.mjs';

// 【補足】単体テスト用の架空のワークスペース定義。deps は依存先ワークスペース名。
// 'vitest' のように一覧に無い名前は外部依存として無視される（hashWorkspaces 内の byName.has(dep) 判定）。
// 'nested' は 'channel' のディレクトリ配下にある入れ子ワークスペースで、ファイルの所属判定を検証するために置いている。
const workspaces = [
  { name: 'core', dir: 'packages/core', deps: ['vitest'] },
  { name: 'cli', dir: 'packages/cli', deps: ['core'] },
  { name: 'channel', dir: 'packages/channels/base', deps: [] },
  { name: 'nested', dir: 'packages/channels/base/nested', deps: [] },
];
const files = [
  { path: 'package.json', blob: 'a1' },
  { path: 'scripts/build_package.js', blob: 'a2' },
  { path: 'packages/core/src/index.ts', blob: 'b1' },
  { path: 'packages/cli/src/index.ts', blob: 'c1' },
  { path: 'packages/channels/base/src/index.ts', blob: 'd1' },
  { path: 'packages/channels/base/nested/src/index.ts', blob: 'e1' },
];
// 【補足】files は git が追跡するファイルとその blob ID（内容のハッシュ）の一覧を模したもの。
// hashAfter(path, blob): 指定ファイルの blob を差し替えた（無ければ追加した）状態でハッシュを計算する。
// changedBy(path): 「そのファイルを変更したら、どのワークスペースが再ビルド対象になるか」を返すヘルパー。
//   変更後のハッシュと元のハッシュ（前回保存分に相当）を changedWorkspaces で比較している。
const hashAfter = (path, blob) =>
  hashWorkspaces(
    workspaces,
    files.some((file) => file.path === path)
      ? files.map((file) => (file.path === path ? { path, blob } : file))
      : [...files, { path, blob }],
  );
const changedBy = (path, blob = 'changed') =>
  changedWorkspaces(hashAfter(path, blob), hashWorkspaces(workspaces, files));

describe('ci-build-cache', () => {
  // 【補足】core を変えると、core に依存する cli も再ビルド対象になること（依存ハッシュの伝播）。
  // 逆に cli だけ変えても core は再ビルドされないこと。依存方向が逆転するとビルド漏れや無駄な再ビルドになる。
  it('rebuilds a changed workspace and every workspace depending on it', () => {
    expect(changedBy('packages/core/src/index.ts')).toEqual(['core', 'cli']);
    expect(changedBy('packages/cli/src/index.ts')).toEqual(['cli']);
  });

  // 【補足】入れ子ワークスペースのファイルは、より深い（ディレクトリ名が長い）nested 側に属すること。
  // 親の channel 側に数えられると、nested の変更で channel まで再ビルドされてしまう。
  it('gives a nested workspace its own files', () => {
    expect(changedBy('packages/channels/base/nested/src/index.ts')).toEqual([
      'nested',
    ]);
    expect(changedBy('packages/channels/base/src/index.ts')).toEqual([
      'channel',
    ]);
  });

  // 【補足】ルート直下のファイルや scripts/ 配下のビルドスクリプトは全ワークスペース共通の入力（global input）。
  // これが変わったら全ワークスペースを再ビルドする必要がある。
  it('rebuilds everything when a shared build input changes', () => {
    expect(changedBy('package.json')).toEqual(workspaces.map((w) => w.name));
    expect(changedBy('scripts/build_package.js')).toEqual(
      workspaces.map((w) => w.name),
    );
  });

  // 【補足】テストファイル・スナップショット・scripts/tests・docs・.github などビルドが読まないパスの変更では
  // 何も再ビルドしないこと。これによりテストだけの PR でもキャッシュがそのまま効く。
  it('ignores tests and paths no build reads', () => {
    expect(changedBy('packages/core/src/index.test.ts')).toEqual([]);
    expect(changedBy('packages/cli/src/__snapshots__/a.snap')).toEqual([]);
    expect(changedBy('scripts/tests/build.test.js')).toEqual([]);
    expect(changedBy('docs/guide.md')).toEqual([]);
    expect(changedBy('.github/workflows/ci.yml')).toEqual([]);
  });

  // 【補足】前回のハッシュが無い（stored が null = キャッシュ未保存）なら全ワークスペースを再ビルドすること。
  it('rebuilds everything when nothing was stored', () => {
    expect(changedWorkspaces(hashWorkspaces(workspaces, files), null)).toEqual(
      workspaces.map((w) => w.name),
    );
  });

  // 【補足】isTestFile / isGlobalInput の判定境界を直接確認する。
  // 例: 'testing.ts' は名前に test を含むがテストファイルではない、'scripts/tests/' は scripts 配下でも共通入力ではない。
  it('classifies test files and shared build inputs', () => {
    expect(isTestFile('src/a.test.tsx')).toBe(true);
    expect(isTestFile('src/a.spec.mjs')).toBe(true);
    expect(isTestFile('src/__tests__/helper.ts')).toBe(true);
    expect(isTestFile('src/testing.ts')).toBe(false);
    expect(isGlobalInput('pnpm-lock.yaml')).toBe(true);
    expect(isGlobalInput('patches/ink+7.0.3.patch')).toBe(true);
    expect(isGlobalInput('scripts/copy_files.js')).toBe(true);
    expect(isGlobalInput('scripts/tests/a.test.js')).toBe(false);
    expect(isGlobalInput('docs/a.md')).toBe(false);
  });
});

// The three modes that run in CI call git, pnpm, npm and tar, so they are
// exercised as the real CLI against a fixture repository with those binaries
// stubbed. The pure-helper tests above never reach `main()`, so a broken
// `builtPaths()` filter — the one both `pack` and the `rm -rf` purge use —
// could take every shard down while the unit suite stayed green.
//
// 日本語
// CI で実際に使う 3 つのモード（key / build / pack）は git・pnpm・npm・tar を呼び出すので、
// それらのコマンドをスタブに差し替えたうえで、フィクスチャ（テスト用の使い捨て）リポジトリに対して
// 本物の CLI として実行して検証する。上の純粋関数テストは `main()` に到達しないため、
// `builtPaths()` のフィルター（`pack` と `rm -rf` による削除の両方が使う）が壊れても単体テストは
// 通ったまま、CI の全シャード（並列実行単位）が落ちる、ということが起こり得る。
const scriptPath = join(import.meta.dirname, '..', 'ci-build-cache.mjs');

// 【補足】結合テスト用のフィクスチャを作る。手順:
//   1. 一時ディレクトリに repo/ を作り、packages/a と packages/a-live の 2 ワークスペース（src と dist）を置く。
//      'a' と 'a-live' は前方一致する名前で、「a を削除したら a-live まで消える」バグを検出するため。
//   2. npm / node / corepack をシェルスクリプトの shim に置き換え、呼ばれた引数を $CALLS ファイルに記録する。
//      corepack の 'pnpm ls -r' 呼び出しには .workspaces.json の内容を返してワークスペース一覧を偽装する。
//   3. git init + git add して、スクリプトが git の index（ステージ）からファイル一覧を読めるようにする。
//   4. PATH の先頭に shim を置いた環境変数で、スクリプトを子プロセスとして起動する run() を返す。
// 戻り値の cleanup() で一時ディレクトリを削除する（各テストの finally で必ず呼ぶ）。
function makeFixture() {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'ci-build-cache-fixture-'));
  const repo = join(fixtureDir, 'repo');
  const shims = join(repo, '.shims');
  // Keep observations outside the tree that `pack` archives and `build` restores.
  // 呼び出し記録ファイルは、`pack` がアーカイブし `build` が復元するツリーの外に置く（復元で上書きされないように）。
  const calls = join(fixtureDir, '.calls');
  const workspacesJson = join(repo, '.workspaces.json');

  const workspaceNames = ['a', 'a-live'];
  for (const name of workspaceNames) {
    const workspace = join(repo, 'packages', name);
    mkdirSync(join(workspace, 'src'), { recursive: true });
    mkdirSync(join(workspace, 'dist'), { recursive: true });
    writeFileSync(
      join(workspace, 'package.json'),
      `{"name":"${name}","version":"1.0.0"}\n`,
    );
    writeFileSync(join(workspace, 'src/index.ts'), 'export {};\n');
    writeFileSync(join(workspace, 'dist/out.js'), `${name} built\n`);
  }
  mkdirSync(join(repo, 'node_modules/x'), { recursive: true });
  mkdirSync(shims, { recursive: true });
  // `.cache/` is deliberately not ignored — CI's cache directory is not
  // ignored either, and an ignored one lands in `builtPaths()` and gets
  // tarred into itself.
  // `.cache/` はあえて .gitignore に入れない。CI のキャッシュディレクトリも ignore されておらず、
  // もし ignore されていると `builtPaths()`（ignore 対象＝ビルド成果物とみなす）に含まれ、
  // 自分自身を tar に詰め込んでしまうため。
  writeFileSync(join(repo, '.gitignore'), 'dist/\nnode_modules/\n');
  writeFileSync(join(repo, 'package.json'), '{"name":"root","private":true}\n');
  writeFileSync(join(repo, 'node_modules/x/index.js'), 'dep\n');
  writeFileSync(
    workspacesJson,
    JSON.stringify(
      workspaceNames.map((name) => ({
        name,
        path: join(repo, 'packages', name),
      })),
    ),
  );

  const shim = (name, body) => {
    const path = join(shims, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  };
  shim('npm', 'printf \'npm %s\\n\' "$*" >> "$CALLS"');
  shim('node', 'printf \'node %s\\n\' "$*" >> "$CALLS"');
  shim(
    'corepack',
    'printf \'corepack %s\\n\' "$*" >> "$CALLS"\n' +
      'case "$*" in *"ls -r"*) cat "$WORKSPACES" ;; esac',
  );

  execFileSync('git', ['init', '-q', '.'], { cwd: repo });
  execFileSync('git', ['add', '-A'], { cwd: repo });

  // 【補足】CI_BUILD_CACHE_ROOT はスクリプトの作業対象ルートを差し替えるためのテスト用フック。
  // run(...argv) は呼び出し記録を空にしてから `node ci-build-cache.mjs <argv>` を同期実行し、
  // 標準出力と記録された外部コマンド呼び出しを返す（失敗時は execFileSync が例外を投げる）。
  const env = {
    ...process.env,
    CI_BUILD_CACHE_ROOT: repo,
    PATH: `${shims}:${process.env.PATH}`,
    CALLS: calls,
    WORKSPACES: workspacesJson,
  };
  const run = (...argv) => {
    writeFileSync(calls, '');
    const stdout = execFileSync(process.execPath, [scriptPath, ...argv], {
      cwd: repo,
      env,
      encoding: 'utf8',
    });
    return { stdout, calls: readFileSync(calls, 'utf8') };
  };
  return {
    repo,
    env,
    calls,
    run,
    cleanup: () => rmSync(fixtureDir, { recursive: true, force: true }),
  };
}

describe('ci-build-cache CLI', () => {
  // 【補足】pack モードが hashes.json と tree.tgz を作り、tree.tgz に dist は入るが node_modules は入らないこと。
  it('packs the built tree without node_modules', () => {
    const fixture = makeFixture();
    try {
      const cache = join(fixture.repo, '.cache');
      fixture.run('pack', cache);
      expect(existsSync(join(cache, 'hashes.json'))).toBe(true);
      const listed = execFileSync('tar', ['-tzf', join(cache, 'tree.tgz')], {
        encoding: 'utf8',
      })
        .split('\n')
        .filter(Boolean);
      expect(listed).toContain('packages/a/dist/');
      // The filter feeds both this archive and the `rm -rf` purge of a changed
      // workspace: if it stops matching, the cache entry carries every
      // node_modules tree and the incremental build deletes one it still needs.
      // このフィルターはこのアーカイブと、変更ワークスペースの `rm -rf` 削除の両方に使われる。
      // 一致しなくなると、キャッシュに node_modules 全体が入り、インクリメンタルビルドが
      // まだ必要な node_modules を消してしまう。
      expect(listed.some((path) => path.startsWith('node_modules'))).toBe(
        false,
      );
    } finally {
      fixture.cleanup();
    }
  });

  // 【補足】キャッシュヒット時: dist を消してから build を実行すると、キャッシュから dist が復元され、
  // ワークスペースの再ビルドは行われないが、preflight → generate → bundle は実行されることを確認する。
  it('restores a cache hit, rebuilds nothing, and still runs the build preflight', () => {
    const fixture = makeFixture();
    try {
      const cache = join(fixture.repo, '.cache');
      fixture.run('pack', cache);
      rmSync(join(fixture.repo, 'packages/a/dist'), {
        recursive: true,
        force: true,
      });

      const { calls } = fixture.run('build', cache);
      expect(calls).toContain('node scripts/build.js --preflight');
      expect(calls).toContain('npm run generate');
      expect(calls).toContain('npm run bundle');
      // The cached branch rebuilds only changed workspaces; `npm run build`
      // would rebuild every one of them.
      // キャッシュ利用時は変更のあったワークスペースだけを再ビルドする。`npm run build` が呼ばれると全部再ビルドしてしまう。
      expect(calls).not.toContain('npm run build');
      expect(calls).not.toMatch(/corepack pnpm -r .*run build/);
      // The preflight guards the ink patch packages/cli typechecks against,
      // and this branch never reaches scripts/build.js otherwise.
      // preflight は packages/cli の型チェックが前提とする ink のパッチを検査する。
      // キャッシュ利用の分岐では、これ以外に scripts/build.js を通らないため、generate より前に必ず呼ぶ必要がある。
      expect(calls.indexOf('node scripts/build.js --preflight')).toBeLessThan(
        calls.indexOf('npm run generate'),
      );
      expect(existsSync(join(fixture.repo, 'packages/a/dist/out.js'))).toBe(
        true,
      );
    } finally {
      fixture.cleanup();
    }
  });

  // 【補足】存在しないキャッシュディレクトリを渡すと、通常のフルビルド（npm run build）にフォールバックすること。
  it('builds everything when no cache was stored', () => {
    const fixture = makeFixture();
    try {
      const { calls } = fixture.run('build', join(fixture.repo, '.missing'));
      expect(calls).toContain('npm run build');
      expect(calls).toContain('npm run bundle');
    } finally {
      fixture.cleanup();
    }
  });

  // 【補足】packages/a だけ変更した場合、a だけを pnpm --filter で再ビルドし、a の dist は削除されるが、
  // 名前の前方が同じ a-live の dist は残ること（パスの前方一致による誤削除の回帰テスト）。
  it('purges the changed workspace and preserves its same-prefix sibling on a cache hit', () => {
    const fixture = makeFixture();
    try {
      const cache = join(fixture.repo, '.cache');
      fixture.run('pack', cache);
      writeFileSync(
        join(fixture.repo, 'packages/a/src/index.ts'),
        'export {}; // changed\n',
      );
      // The hash reads the index, so the edit counts only once staged.
      // ハッシュは git の index を読むので、変更は git add でステージして初めて反映される。
      execFileSync('git', ['add', '-A'], { cwd: fixture.repo });

      const { calls } = fixture.run('build', cache);
      expect(calls).toMatch(
        /corepack pnpm -r --filter \{\.\/packages\/a\} run build/,
      );
      expect(calls).not.toContain('npm run build');
      // `stale` purges the changed workspace before rebuilding it and leaves
      // the untouched one alone. Widening builtPaths(dirs) to builtPaths()
      // deletes every restored workspace's dist, and two shards then run
      // against a tree missing the outputs the cache restored.
      // `stale`（変更ありと判定されたワークスペース）は再ビルド前に削除され、変更の無いものは触らない。
      // builtPaths(dirs) を builtPaths()（引数なし＝全体）に広げてしまうと、復元した全ワークスペースの dist が消え、
      // 2 つのシャードがキャッシュ復元済みの成果物を欠いたツリーで動くことになる。
      expect(existsSync(join(fixture.repo, 'packages/a/dist/out.js'))).toBe(
        false,
      );
      expect(
        existsSync(join(fixture.repo, 'packages/a-live/dist/out.js')),
      ).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  // 【補足】本物の scripts/build.js をフィクスチャにコピーし、`--preflight` 付きで実行すると
  // 検査だけして終了し、npm/node/corepack を一切呼ばない（記録ファイルが空のまま）ことを確認する。
  // ink の frame-controller.d.ts を置いているのは、preflight の ink パッチ検査を通すため。
  it('runs the build preflight on demand and nothing else', () => {
    const fixture = makeFixture();
    try {
      mkdirSync(join(fixture.repo, 'scripts'), { recursive: true });
      copyFileSync(
        join(import.meta.dirname, '..', 'build.js'),
        join(fixture.repo, 'scripts', 'build.js'),
      );
      mkdirSync(join(fixture.repo, 'node_modules/ink/build'), {
        recursive: true,
      });
      writeFileSync(
        join(fixture.repo, 'node_modules/ink/build/frame-controller.d.ts'),
        'export {};\n',
      );
      writeFileSync(fixture.calls, '');

      // The cached branch of ci-build-cache.mjs depends on this exact
      // contract: exit 0 with no generate, workspace build or schema step.
      // Renaming the flag or dropping its early exit falls through to the
      // full build, which records those calls here.
      // ci-build-cache.mjs のキャッシュ利用分岐は、まさにこの契約（exit 0 で、generate・ワークスペースビルド・
      // スキーマ生成を一切しない）に依存している。フラグ名を変えたり早期 return を消したりすると
      // フルビルドに落ちて、その呼び出しがここに記録される。
      execFileSync(
        process.execPath,
        [join(fixture.repo, 'scripts', 'build.js'), '--preflight'],
        { cwd: fixture.repo, env: fixture.env, encoding: 'utf8' },
      );
      expect(readFileSync(fixture.calls, 'utf8')).toBe('');
    } finally {
      fixture.cleanup();
    }
  });

  // 【補足】key モードは 64 桁の 16 進（SHA-256）を出力し、同じツリーなら同じキー、変更すれば別のキーになること。
  // このキーが CI のキャッシュ（actions/cache 等）の保存・復元キーになる。
  it('prints one key per tracked tree', () => {
    const fixture = makeFixture();
    try {
      const first = fixture.run('key').stdout.trim();
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(fixture.run('key').stdout.trim()).toBe(first);
      // The key reads the index, so the fixture restages after the edit.
      // キーは git の index を読むので、編集後にフィクスチャを再ステージする。
      writeFileSync(
        join(fixture.repo, 'packages/a/src/index.ts'),
        'export {}; //x\n',
      );
      execFileSync('git', ['add', '-A'], { cwd: fixture.repo });
      expect(fixture.run('key').stdout.trim()).not.toBe(first);
    } finally {
      fixture.cleanup();
    }
  });

  it('keys a commit exactly as the worktree keyed it at that commit', () => {
    // A pull request restores the build its base saved: `key --at <base>`
    // has to reproduce the key the base's own run computed from its index.
    // プルリクエストは、ベースブランチ側が保存したビルドを復元して使う。そのため `key --at <base>` は、
    // ベース側の CI 実行が自身の index から計算したキーとまったく同じ値を再現できなければならない。
    // 【補足】手順: base をコミット → 作業ツリーのキーと --at base のキーが一致 → a-live を変更して head をコミット
    // → 作業ツリーのキーは変わるが --at base は元のまま、--at HEAD は作業ツリーと一致、を確認する。
    const fixture = makeFixture();
    const git = (...args) =>
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
        { cwd: fixture.repo, encoding: 'utf8' },
      ).trim();
    try {
      git('commit', '-qm', 'base');
      const base = git('rev-parse', 'HEAD');
      const baseKey = fixture.run('key').stdout.trim();
      expect(fixture.run('key', '--at', base).stdout.trim()).toBe(baseKey);

      writeFileSync(
        join(fixture.repo, 'packages/a-live/src/index.ts'),
        'export const b = 1;\n',
      );
      git('add', '-A');
      git('commit', '-qm', 'head');
      expect(fixture.run('key').stdout.trim()).not.toBe(baseKey);
      expect(fixture.run('key', '--at', base).stdout.trim()).toBe(baseKey);
      expect(fixture.run('key', '--at', 'HEAD').stdout.trim()).toBe(
        fixture.run('key').stdout.trim(),
      );
    } finally {
      fixture.cleanup();
    }
  });

  // 【補足】`key --at`（コミット指定なし）や `key HEAD`（--at なしの余分な引数）は不正としてエラー終了すること。
  // 黙って作業ツリーのキーを返すと、CI が誤ったキャッシュを復元してしまうため。
  it('rejects a key request without a commit after --at', () => {
    const fixture = makeFixture();
    try {
      expect(() => fixture.run('key', '--at')).toThrow();
      expect(() => fixture.run('key', 'HEAD')).toThrow();
    } finally {
      fixture.cleanup();
    }
  });

  // 【補足】host-assets モードは、別ホストでビルドされたバンドルのプラットフォーム依存アセットを再コピーする。
  // バンドル（ルートの dist/）が無いツリーでは何もせず、dist/ を勝手に作らないこと。
  it('leaves an unbundled tree alone when recopying host assets', () => {
    const fixture = makeFixture();
    try {
      fixture.run('host-assets');
      expect(existsSync(join(fixture.repo, 'dist'))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });
});
